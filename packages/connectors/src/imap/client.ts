import type { Logger } from '@opentruffle/shared';
import {
  type FetchMessageObject,
  ImapFlow,
  type ImapFlowOptions,
  type MessageStructureObject,
  type SearchObject,
} from 'imapflow';
import PostalMime from 'postal-mime';
import { type Endpoint, isGmailHost, type MailAccountConfig } from './config.js';
import { AuthError, ConnectorError, errorMessage, htmlToText, type Person, UserInputError } from './kit.js';
import type { MailAttachment, MailMessage } from './mail.js';

// ---------------------------------------------------------------------------
// IMAP access through imapflow 2.12.2: a short-lived session per tool call, a long-lived one for
// the background cycle (IDLE). Messages are converted into the provider-neutral MailMessage.
// ---------------------------------------------------------------------------

/** Bytes of a message's source fetched for its body (attachments are listed from BODYSTRUCTURE). */
export const MAX_SOURCE_BYTES = 512 * 1024;

export interface FolderInfo {
  path: string;
  name: string;
  specialUse?: string | undefined;
  messages?: number | undefined;
  unseen?: number | undefined;
}

export interface FolderStatus {
  uidValidity: string;
  uidNext: number;
  messages: number;
}

export type SpecialUse = '\\Sent' | '\\Drafts' | '\\Trash' | '\\Archive' | '\\Junk' | '\\All';

/** What the tools and the background cycle need from an IMAP connection. */
export interface ImapSession {
  readonly gmail: boolean;
  folders(withCounts?: boolean): Promise<FolderInfo[]>;
  specialFolder(use: SpecialUse): Promise<string | undefined>;
  status(folder: string): Promise<FolderStatus>;
  /** UIDs matching the query, ascending. */
  search(folder: string, q: SearchObject): Promise<number[]>;
  /** Messages by UID (ascending). `body` fetches and parses the source. */
  fetch(folder: string, uids: number[] | string, o: { body: boolean }): Promise<MailMessage[]>;
  append(folder: string, raw: Buffer, flags: string[]): Promise<number | undefined>;
  move(folder: string, uids: number[], dest: string): Promise<void>;
  setFlags(folder: string, uids: number[], add: string[], remove: string[]): Promise<void>;
  /** One body part (BODYSTRUCTURE part id) of a message, decoded, at most `maxBytes`. */
  download?(folder: string, uid: number, part: string, maxBytes: number): Promise<Buffer>;
  /**
   * Select `folder` and wait (IDLE) until new mail arrives, `maxMs` passes or `signal` aborts.
   * With `sinceUid` (the highest UID the caller has ingested), mail that arrived before the wait
   * started (UIDNEXT beyond it) resolves `'exists'` at once.
   * Resolves `'exists'`, `'timeout'` or `'aborted'`; rejects when the connection drops.
   */
  waitForMail(
    folder: string,
    maxMs: number,
    signal: AbortSignal,
    sinceUid?: number,
  ): Promise<'exists' | 'timeout' | 'aborted'>;
  close(): Promise<void>;
}

export interface ImapConnectOptions {
  log?: Logger;
  /** Socket/greeting timeouts (ms). */
  timeoutMs?: number;
}

const msgId = (folder: string, uid: number) => `${folder}:${uid}`;

/** `INBOX:42` → `{folder: 'INBOX', uid: 42}`. */
export function parseMessageId(id: string): { folder: string; uid: number } | undefined {
  const i = id.lastIndexOf(':');
  if (i <= 0) return undefined;
  const uid = Number(id.slice(i + 1));
  return Number.isInteger(uid) && uid > 0 ? { folder: id.slice(0, i), uid } : undefined;
}

function tlsOptions(e: Endpoint, rejectUnauthorized: boolean) {
  return { rejectUnauthorized, servername: e.host, minVersion: 'TLSv1.2' as const };
}

/** imapflow options for an account (exported for tests). */
export function imapOptions(c: MailAccountConfig, o: ImapConnectOptions = {}): ImapFlowOptions {
  const e = c.imap;
  return {
    host: e.host,
    port: e.port,
    secure: e.security === 'tls',
    // `starttls` upgrades when offered; `none` is plain text for servers on your own network.
    ...(e.security === 'none' ? { doSTARTTLS: false } : e.security === 'starttls' ? { doSTARTTLS: true } : {}),
    auth: { user: c.username, pass: c.password },
    tls: tlsOptions(e, c.rejectUnauthorized),
    logger: false,
    clientInfo: { name: 'opentruffle', version: '1.0.0' },
    connectionTimeout: o.timeoutMs ?? 30_000,
    greetingTimeout: o.timeoutMs ?? 30_000,
    socketTimeout: 5 * 60_000,
    // IDLE is restarted every 4 minutes (servers drop idle connections after ~29).
    maxIdleTime: 4 * 60_000,
    disableAutoIdle: false,
  };
}

/** Map imapflow/network errors onto connector errors. */
export function imapError(err: unknown, what: string): Error {
  if (err instanceof ConnectorError) return err;
  const e = err as { authenticationFailed?: boolean; responseText?: string; code?: string; message?: string };
  if (e?.authenticationFailed) {
    return new AuthError(`${what}: the IMAP server rejected the login${e.responseText ? ` (${e.responseText})` : ''}`);
  }
  if (
    e?.code === 'ENOTFOUND' ||
    e?.code === 'ECONNREFUSED' ||
    e?.code === 'ETIMEDOUT' ||
    e?.code === 'CONNECT_TIMEOUT' ||
    e?.code === 'GREETING_TIMEOUT'
  ) {
    return new ConnectorError(`${what}: cannot reach the IMAP server (${e.code})`, { retryable: true, code: e.code });
  }
  if (
    e?.code === 'NotFound' ||
    /nonexistent|doesn't exist|does not exist|not found|unknown mailbox/i.test(e?.responseText ?? '')
  ) {
    return new ConnectorError(`${what}: folder not found`, { status: 404, code: 'not_found' });
  }
  return new ConnectorError(`${what}: ${e?.responseText ?? errorMessage(err)}`);
}

export async function openImap(c: MailAccountConfig, o: ImapConnectOptions = {}): Promise<ImapSession> {
  const client = new ImapFlow(imapOptions(c, o));
  // imapflow emits 'error' for socket failures; without a listener Node would crash the process.
  client.on('error', (err: unknown) => o.log?.debug('imap connection error', { err: errorMessage(err) }));
  try {
    await client.connect();
  } catch (err) {
    client.close();
    throw imapError(err, `connecting to ${c.imap.host}`);
  }
  return new FlowSession(client, isGmailHost(c.imap.host) || client.capabilities.has('X-GM-EXT-1'), o.log);
}

class FlowSession implements ImapSession {
  private listCache: FolderInfo[] | undefined;

  constructor(
    private readonly client: ImapFlow,
    readonly gmail: boolean,
    private readonly log?: Logger,
  ) {}

  private async withFolder<T>(folder: string, what: string, fn: () => Promise<T>): Promise<T> {
    let lock: { release(): void } | undefined;
    try {
      lock = await this.client.getMailboxLock(folder);
      return await fn();
    } catch (err) {
      throw imapError(err, what);
    } finally {
      lock?.release();
    }
  }

  async folders(withCounts = false): Promise<FolderInfo[]> {
    if (this.listCache && !withCounts) return this.listCache;
    try {
      const list = await this.client.list(withCounts ? { statusQuery: { messages: true, unseen: true } } : {});
      const out = list
        .filter((f) => !f.flags.has('\\Noselect') && !f.flags.has('\\NonExistent'))
        .map((f) => ({
          path: f.path,
          name: f.name,
          ...(f.specialUse ? { specialUse: f.specialUse } : {}),
          ...(f.status?.messages !== undefined ? { messages: f.status.messages } : {}),
          ...(f.status?.unseen !== undefined ? { unseen: f.status.unseen } : {}),
        }));
      this.listCache = out;
      return out;
    } catch (err) {
      throw imapError(err, 'listing folders');
    }
  }

  async specialFolder(use: SpecialUse): Promise<string | undefined> {
    const folders = await this.folders();
    const hit = folders.find((f) => f.specialUse === use);
    if (hit) return hit.path;
    const names: Record<SpecialUse, RegExp> = {
      '\\Sent': /^(sent|sent items|sent messages|gesendet|gesendete objekte|envoyés)$/i,
      '\\Drafts': /^(drafts|draft|entwürfe|brouillons)$/i,
      '\\Trash': /^(trash|deleted|deleted items|deleted messages|papierkorb|corbeille|bin)$/i,
      '\\Archive': /^(archive|archives|archiv|all mail)$/i,
      '\\Junk': /^(junk|spam|junk e-mail|bulk mail)$/i,
      '\\All': /^all mail$/i,
    };
    return folders.find((f) => names[use].test(f.name))?.path;
  }

  async status(folder: string): Promise<FolderStatus> {
    try {
      const s = await this.client.status(folder, { uidNext: true, uidValidity: true, messages: true });
      if (!s) throw new ConnectorError(`no status for ${folder}`);
      return { uidValidity: String(s.uidValidity ?? 0n), uidNext: s.uidNext ?? 1, messages: s.messages ?? 0 };
    } catch (err) {
      throw imapError(err, `reading ${folder}`);
    }
  }

  async search(folder: string, q: SearchObject): Promise<number[]> {
    return this.withFolder(folder, `searching ${folder}`, async () => {
      const r = await this.client.search(q, { uid: true });
      return (r || []).sort((a, b) => a - b);
    });
  }

  async fetch(folder: string, uids: number[] | string, o: { body: boolean }): Promise<MailMessage[]> {
    if (Array.isArray(uids) && !uids.length) return [];
    return this.withFolder(folder, `reading ${folder}`, async () => {
      const raw: FetchMessageObject[] = [];
      const range = Array.isArray(uids) ? uids.join(',') : uids;
      for await (const m of this.client.fetch(
        range,
        {
          uid: true,
          flags: true,
          envelope: true,
          bodyStructure: true,
          internalDate: true,
          size: true,
          ...(this.gmail ? { threadId: true, labels: true } : {}),
          headers: [
            'list-unsubscribe',
            'precedence',
            'importance',
            'x-priority',
            'references',
            'reply-to',
            'auto-submitted',
          ],
          ...(o.body ? { source: { maxLength: MAX_SOURCE_BYTES } } : {}),
        },
        { uid: true },
      )) {
        raw.push(m);
      }
      raw.sort((a, b) => a.uid - b.uid);
      const out: MailMessage[] = [];
      for (const m of raw) out.push(await toMailMessage(folder, m, this.log));
      return out;
    });
  }

  async download(folder: string, uid: number, part: string, maxBytes: number): Promise<Buffer> {
    return this.withFolder(folder, `downloading from ${folder}`, async () => {
      const { content } = await this.client.download(String(uid), part, { uid: true });
      if (!content) throw new ConnectorError(`part ${part} of message ${uid} is empty`, { status: 404 });
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of content as AsyncIterable<Buffer>) {
        total += chunk.length;
        if (total > maxBytes) {
          content.destroy();
          throw new UserInputError(`the attachment is larger than ${maxBytes} bytes`);
        }
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    });
  }

  async append(folder: string, raw: Buffer, flags: string[]): Promise<number | undefined> {
    try {
      const r = await this.client.append(folder, raw, flags, new Date());
      this.listCache = undefined;
      return r ? r.uid : undefined;
    } catch (err) {
      throw imapError(err, `saving to ${folder}`);
    }
  }

  async move(folder: string, uids: number[], dest: string): Promise<void> {
    await this.withFolder(folder, `moving from ${folder}`, async () => {
      const r = await this.client.messageMove(uids, dest, { uid: true });
      if (r === false) throw new ConnectorError(`could not move messages to ${dest}`);
    });
  }

  async setFlags(folder: string, uids: number[], add: string[], remove: string[]): Promise<void> {
    await this.withFolder(folder, `updating ${folder}`, async () => {
      if (add.length) await this.client.messageFlagsAdd(uids, add, { uid: true });
      if (remove.length) await this.client.messageFlagsRemove(uids, remove, { uid: true });
    });
  }

  async waitForMail(
    folder: string,
    maxMs: number,
    signal: AbortSignal,
    sinceUid?: number,
  ): Promise<'exists' | 'timeout' | 'aborted'> {
    if (signal.aborted) return 'aborted';
    try {
      if (!this.client.mailbox || this.client.mailbox.path !== folder)
        await this.client.mailboxOpen(folder, { readOnly: true });
    } catch (err) {
      throw imapError(err, `opening ${folder}`);
    }
    const before = this.client.mailbox ? this.client.mailbox.exists : 0;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.client.off('exists', onExists);
        this.client.off('close', onClose);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onExists = (d: { path?: string; count?: number; prevCount?: number }) => {
        if (d.path === folder && (d.count ?? 0) > (d.prevCount ?? before)) finish(() => resolve('exists'));
      };
      const onClose = () => finish(() => reject(new ConnectorError('the IMAP connection closed', { retryable: true })));
      const onAbort = () => finish(() => resolve('aborted'));
      const timer = setTimeout(() => finish(() => resolve('timeout')), maxMs);
      this.client.on('exists', onExists);
      this.client.on('close', onClose);
      signal.addEventListener('abort', onAbort, { once: true });
      const idle = () => {
        if (done) return;
        // imapflow enters IDLE on its own once the connection is quiet; nudge it now.
        this.client
          .idle({ whenFree: true })
          .catch((err: unknown) => this.log?.debug('idle ended', { err: errorMessage(err) }));
      };
      if (sinceUid === undefined) {
        idle();
        return;
      }
      // Mail that arrived after the caller's last search but before the listener was attached
      // raised its EXISTS with nobody listening: ask the server (with the listener in place now).
      this.client
        .status(folder, { uidNext: true })
        .then((st) => {
          if (st && typeof st.uidNext === 'number' && st.uidNext - 1 > sinceUid) finish(() => resolve('exists'));
          else idle();
        })
        .catch((err: unknown) => {
          this.log?.debug('status before idle failed', { err: errorMessage(err) });
          idle();
        });
    });
  }

  async close(): Promise<void> {
    try {
      if (this.client.usable) await this.client.logout();
    } catch {
      // ignore
    } finally {
      this.client.close();
    }
  }
}

// --- conversion -------------------------------------------------------------------------------

const people = (list: { name?: string | undefined; address?: string | undefined }[] | undefined): Person[] =>
  (list ?? [])
    .filter((a) => a.address)
    .map((a) => (a.name?.trim() ? { name: a.name.trim(), address: a.address! } : { address: a.address! }));

function attachmentsOf(node: MessageStructureObject | undefined, out: MailAttachment[] = []): MailAttachment[] {
  if (!node) return out;
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  const isAttachment =
    node.disposition === 'attachment' ||
    (!!filename && node.disposition !== 'inline') ||
    (node.disposition === 'inline' && !!filename && !node.type.startsWith('text/'));
  if (!node.childNodes?.length && isAttachment) {
    out.push({
      filename: filename ?? 'attachment',
      mimeType: node.type,
      size: node.size ?? 0,
      ...(node.part ? { id: node.part } : {}),
    });
  }
  for (const c of node.childNodes ?? []) attachmentsOf(c, out);
  return out;
}

function headerMap(buf: Buffer | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!buf) return map;
  const unfolded = buf.toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) map.set(line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim());
  }
  return map;
}

export async function toMailMessage(folder: string, m: FetchMessageObject, log?: Logger): Promise<MailMessage> {
  const env = m.envelope ?? {};
  const flags = m.flags ?? new Set<string>();
  const h = headerMap(m.headers);
  let text = '';
  let replyTo: Person[] | undefined;
  let references = h.get('references');
  if (m.source) {
    try {
      const parsed = await PostalMime.parse(m.source, { attachmentEncoding: 'arraybuffer', maxNestingDepth: 50 });
      text = parsed.text?.trim()
        ? parsed.text.replace(/\r\n/g, '\n').trim()
        : parsed.html
          ? htmlToText(parsed.html)
          : '';
      references ??= parsed.references;
      if (parsed.replyTo?.length) {
        replyTo = parsed.replyTo
          .flatMap((a) => (a.group ? a.group : [a]))
          .filter((a) => a.address)
          .map((a) => (a.name ? { name: a.name, address: a.address! } : { address: a.address! }));
      }
    } catch (err) {
      log?.debug('could not parse message body', { folder, uid: m.uid, err: errorMessage(err) });
    }
  }
  const importance = h.get('importance')?.toLowerCase();
  const xPriority = h.get('x-priority');
  const date = m.internalDate
    ? new Date(m.internalDate).getTime()
    : env.date
      ? new Date(env.date).getTime()
      : Number.NaN;
  const labels = [
    folder,
    ...[...flags].filter((f) => f !== '\\Seen' && f !== '\\Recent'),
    ...(m.labels ? [...m.labels] : []),
  ];
  const from = people(env.from)[0];
  const replyToEnv = people(env.replyTo);
  return {
    id: msgId(folder, m.uid),
    ...(m.threadId ? { threadId: m.threadId } : {}),
    ...(env.messageId ? { messageId: env.messageId } : {}),
    ...(env.inReplyTo ? { inReplyTo: env.inReplyTo } : {}),
    ...(references ? { references } : {}),
    ...(from ? { from } : {}),
    ...(replyTo?.length
      ? { replyTo }
      : replyToEnv.length && !(replyToEnv.length === 1 && from && replyToEnv[0]!.address === from.address)
        ? { replyTo: replyToEnv }
        : {}),
    to: people(env.to),
    cc: people(env.cc),
    subject: env.subject ?? '',
    date,
    text,
    labels: [...new Set(labels)],
    folder,
    unread: !flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    attachments: attachmentsOf(m.bodyStructure),
    bulk:
      !!h.get('list-unsubscribe') ||
      /^(bulk|list|junk)$/i.test(h.get('precedence') ?? '') ||
      /^auto-(generated|replied)/i.test(h.get('auto-submitted') ?? ''),
    ...(importance === 'high' || xPriority?.startsWith('1') || xPriority?.startsWith('2')
      ? { importance: 'high' as const }
      : importance === 'low' || xPriority?.startsWith('5')
        ? { importance: 'low' as const }
        : {}),
  };
}
