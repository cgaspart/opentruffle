import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, ScheduleSpec, Tool } from '@opentruffle/shared';
import type { SearchObject } from 'imapflow';
import { z } from 'zod';
import {
  assertOutboundMimeSize,
  DOWNLOAD_ATTACHMENT_DESCRIPTION,
  downloadAttachmentArgs,
  formatOutboundAttachments,
  MAX_EMAIL_ATTACHMENT_BYTES,
  outboundAttachmentsArg,
  pickAttachment,
  resolveOutboundAttachments,
  storeEmailAttachment,
} from './attachments.js';
import { type ImapSession, openImap, parseMessageId } from './client.js';
import { fromHeader, loadMailConfig, MAIL_INSTALL_STEPS, type MailAccountConfig } from './config.js';
import {
  abortError,
  bareAddress,
  ConnectorError,
  defineTool,
  guardCycle,
  optionalEmailList,
  parseCursor,
  result,
  UserInputError,
  type WithRetryOptions,
  withRetry,
} from './kit.js';
import {
  composeMime,
  type MailMessage,
  mailContext,
  messageData,
  messageLine,
  messageSummaryData,
  messageText,
  quoteParent,
  replyRecipients,
  replyReferences,
  replySubject,
} from './mail.js';
import { createSmtpSender, type SmtpSender } from './smtp.js';

export const IMAP_APP_ID = 'dev.opentruffle.imap';

export interface ImapAppOptions {
  /** Open an IMAP session (tests inject fakes). */
  connect?: (cfg: MailAccountConfig, conn: ConnectionCtx, signal?: AbortSignal) => Promise<ImapSession>;
  /** SMTP sender factory (tests inject fakes). */
  smtp?: (cfg: MailAccountConfig) => SmtpSender;
  /**
   * Keep a connection open and IDLE for new mail (default true): the background cycle is a
   * supervised long-running process (`{kind: always}`). With `false` it polls on `schedule`.
   */
  idle?: boolean;
  /** Polling schedule when `idle` is false (default every 5 minutes). */
  schedule?: ScheduleSpec;
  /** Longest IDLE before re-checking every watched folder (default 10 min). */
  idleCheckMs?: number;
  /** First cycle: how far back to read (default 3 days). */
  backfillDays?: number;
  /** First cycle: at most this many messages per folder (default 50). */
  backfillMax?: number;
  /** Messages ingested per folder per pass at most (default 100). */
  maxPerCycle?: number;
  /** Retries on transient/throttled IMAP connection failures (default 3). */
  retries?: number;
  /** First retry backoff delay in ms (default 1000). */
  retryBaseMs?: number;
  /** Cap on retry backoff delay in ms (default 15_000). */
  retryMaxMs?: number;
  /** Symmetric jitter fraction for retry delays (default 0.25). */
  retryJitter?: number;
  /** Injectable sleep for retry backoff tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Injectable PRNG for retry jitter tests. */
  random?: () => number;
  /** Maximum concurrent foreground IMAP sessions per connection (default 1). */
  maxConcurrentSessions?: number;
  now?: () => number;
}

export const ImapCursor = z.object({
  v: z.literal(1),
  synced_at: z.number(),
  /** folder → UIDVALIDITY and the highest UID ingested */
  folders: z.record(z.string(), z.object({ uv: z.string(), last: z.number().int().nonnegative() })),
});
export type ImapCursor = z.infer<typeof ImapCursor>;

const source = (conn: ConnectionCtx, cfg: MailAccountConfig) => `Email · ${conn.label} (${cfg.email})`;

/** RFC 5092 IMAP URL of a message. */
export function imapUrl(cfg: MailAccountConfig, folder: string, uidValidity: string, uid: number): string {
  const user = encodeURIComponent(cfg.username);
  const path = folder.split('/').map(encodeURIComponent).join('/');
  return `imap://${user}@${cfg.imap.host}${cfg.imap.port === 993 || cfg.imap.port === 143 ? '' : `:${cfg.imap.port}`}/${path};UIDVALIDITY=${uidValidity}/;UID=${uid}`;
}

/** RFC 2392 `mid:` URL of a Message-ID. */
export const midUrl = (messageId: string) => `mid:${encodeURIComponent(messageId.replace(/^<|>$/g, ''))}`;

interface SemaphoreSlot {
  active: number;
  queue: {
    resolve: () => void;
    reject: (err: unknown) => void;
    cleanup: () => void;
  }[];
}

interface SessionLimiter {
  run<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T>;
}

/** Per-connection concurrency limiter for foreground IMAP sessions (aborts cleanly while queued). */
function createSessionLimiter(maxConcurrent: number): SessionLimiter {
  const limit = Number.isFinite(maxConcurrent) ? Math.max(1, Math.floor(maxConcurrent)) : 1;
  const slots = new Map<string, SemaphoreSlot>();

  const release = (key: string) => {
    const slot = slots.get(key);
    if (!slot) return;
    const next = slot.queue.shift();
    if (next) {
      next.cleanup();
      next.resolve();
      return;
    }
    slot.active--;
    if (slot.active <= 0 && slot.queue.length === 0) slots.delete(key);
  };

  const acquire = (key: string, signal?: AbortSignal): Promise<() => void> => {
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
    let slot = slots.get(key);
    if (!slot) {
      slot = { active: 0, queue: [] };
      slots.set(key, slot);
    }
    let released = false;
    const releaseOnce = () => {
      if (released) return;
      released = true;
      release(key);
    };
    if (slot.active < limit) {
      slot.active++;
      return Promise.resolve(releaseOnce);
    }
    return new Promise<() => void>((resolve, reject) => {
      const onAbort = () => {
        const idx = slot.queue.indexOf(waiter);
        if (idx !== -1) slot.queue.splice(idx, 1);
        if (slot.active <= 0 && slot.queue.length === 0) slots.delete(key);
        reject(signal?.reason ?? abortError());
      };
      const waiter = {
        resolve: () => resolve(releaseOnce),
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      };
      slot.queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  return {
    async run<T>(key: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
      const done = await acquire(key, signal);
      try {
        return await fn();
      } finally {
        done();
      }
    },
  };
}

function retryOptions(o: ImapAppOptions, signal?: AbortSignal): WithRetryOptions {
  return {
    retries: o.retries ?? 3,
    baseMs: o.retryBaseMs ?? 1000,
    maxMs: o.retryMaxMs ?? 15_000,
    jitter: o.retryJitter ?? 0.25,
    signal,
    ...(o.sleep ? { sleep: o.sleep } : {}),
    ...(o.random ? { random: o.random } : {}),
  };
}

function connectWithRetry(
  cfg: MailAccountConfig,
  conn: ConnectionCtx,
  o: ImapAppOptions,
  signal?: AbortSignal,
): Promise<ImapSession> {
  const open = o.connect ?? ((c, cn, sig) => openImap(c, { log: cn.log, signal: sig }));
  return withRetry(() => open(cfg, conn, signal), retryOptions(o, signal));
}

async function withSession<T>(
  conn: ConnectionCtx,
  o: ImapAppOptions,
  limiter: SessionLimiter,
  signal: AbortSignal | undefined,
  fn: (s: ImapSession, cfg: MailAccountConfig) => Promise<T>,
) {
  return limiter.run(conn.connectionId, signal, async () => {
    const cfg = await loadMailConfig(conn);
    const s = await connectWithRetry(cfg, conn, o, signal);
    try {
      return await fn(s, cfg);
    } finally {
      await s.close();
    }
  });
}

const idArg = z.string().min(1).describe('Message id as returned by search, e.g. "INBOX:4211"');
const idsArg = z.union([idArg, z.array(idArg).min(1).max(500)]).transform((v) => (Array.isArray(v) ? v : [v]));

function byFolder(ids: string[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const id of ids) {
    const p = parseMessageId(id);
    if (!p) throw new UserInputError(`"${id}" is not a message id (expected "<folder>:<uid>")`);
    out.set(p.folder, [...(out.get(p.folder) ?? []), p.uid]);
  }
  return out;
}

async function readOne(s: ImapSession, id: string): Promise<MailMessage> {
  const p = parseMessageId(id);
  if (!p) throw new UserInputError(`"${id}" is not a message id (expected "<folder>:<uid>")`);
  const [m] = await s.fetch(p.folder, [p.uid], { body: true });
  if (!m) throw new ConnectorError(`message ${id} not found (moved or deleted?)`, { status: 404 });
  return m;
}

const SendArgs = z.object({
  to: optionalEmailList.describe('Recipients; may be omitted when replying (defaults to the sender)'),
  cc: optionalEmailList,
  bcc: optionalEmailList,
  subject: z.string().max(998).optional().describe('Defaults to "Re: <original subject>" when replying'),
  body: z.string().min(1).describe('Plain-text body'),
  html: z.string().optional().describe('Optional HTML alternative of the body'),
  attachments: outboundAttachmentsArg,
  reply_to_id: idArg.optional().describe('Message id to reply to (sets In-Reply-To/References)'),
  reply_all: z.boolean().default(false),
  quote_original: z.boolean().default(false),
});
type SendArgs = z.output<typeof SendArgs>;

async function compose(conn: ConnectionCtx, s: ImapSession, cfg: MailAccountConfig, a: SendArgs) {
  const resolved = resolveOutboundAttachments(conn, a.attachments);
  const parent = a.reply_to_id ? await readOne(s, a.reply_to_id) : undefined;
  let to = a.to ?? [];
  let cc = a.cc ?? [];
  if (parent && !to.length) {
    const r = replyRecipients(parent, [cfg.email], a.reply_all);
    to = r.to;
    if (!cc.length) cc = r.cc;
  }
  const bcc = a.bcc ?? [];
  if (!to.length && !cc.length && !bcc.length)
    throw new UserInputError('at least one recipient (to, cc or bcc) is required');
  const subject = a.subject ?? (parent ? replySubject(parent.subject) : '');
  const domain = cfg.email.split('@')[1] ?? 'localhost';
  const raw = await composeMime({
    from: fromHeader(cfg),
    to,
    cc,
    subject,
    text: parent && a.quote_original ? quoteParent(a.body, parent) : a.body,
    ...(a.html ? { html: a.html } : {}),
    ...(resolved.attachments.length ? { attachments: resolved.attachments } : {}),
    ...(parent?.messageId ? { inReplyTo: parent.messageId, references: replyReferences(parent) } : {}),
    messageId: `<${crypto.randomUUID()}@${domain}>`,
  });
  assertOutboundMimeSize(raw);
  return { raw, to, cc, bcc, subject, parent, attachments: resolved.summary };
}

function imapTools(conn: ConnectionCtx, o: ImapAppOptions, limiter: SessionLimiter): Tool[] {
  const session = <T>(signal: AbortSignal | undefined, fn: (s: ImapSession, cfg: MailAccountConfig) => Promise<T>) =>
    withSession(conn, o, limiter, signal, fn);
  return [
    defineTool(conn, {
      name: 'list_folders',
      description: 'List the mail folders with message and unread counts.',
      args: z.object({}),
      annotations: { readOnlyHint: true },
      run: (_a, ctx) =>
        session(ctx.signal, async (s) => {
          const folders = await s.folders(true);
          const lines = folders.map(
            (f) =>
              `- ${f.path}${f.specialUse ? ` (${f.specialUse.slice(1).toLowerCase()})` : ''}${f.messages !== undefined ? `: ${f.messages} messages${f.unseen ? `, ${f.unseen} unread` : ''}` : ''}`,
          );
          return result(lines.join('\n') || 'No folders.', { folders });
        }),
    }),
    defineTool(conn, {
      name: 'search',
      description:
        'Search a mail folder (default INBOX), newest first. `query` matches anywhere in the message (Gmail search syntax on Gmail accounts); the other filters narrow it down.',
      args: z.object({
        folder: z.string().default('INBOX'),
        query: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        subject: z.string().optional(),
        since: z.string().optional().describe('Date, e.g. 2026-12-01'),
        before: z.string().optional().describe('Date, e.g. 2026-12-08'),
        unread_only: z.boolean().default(false),
        flagged_only: z.boolean().default(false),
        max_results: z.number().int().min(1).max(50).default(15),
      }),
      annotations: { readOnlyHint: true },
      run: (a, ctx) =>
        session(ctx.signal, async (s) => {
          const q: SearchObject = {};
          if (a.query) {
            if (s.gmail) q.gmraw = a.query;
            else q.text = a.query;
          }
          if (a.from) q.from = a.from;
          if (a.to) q.to = a.to;
          if (a.subject) q.subject = a.subject;
          for (const [k, v] of [
            ['since', a.since],
            ['before', a.before],
          ] as const) {
            if (!v) continue;
            const d = new Date(v);
            if (Number.isNaN(d.getTime())) throw new UserInputError(`${k} is not a date: ${v}`);
            q[k] = d;
          }
          if (a.unread_only) q.seen = false;
          if (a.flagged_only) q.flagged = true;
          if (!Object.keys(q).length) q.all = true;
          const uids = await s.search(a.folder, q);
          const pick = uids.slice(-a.max_results);
          ctx.progress(`Reading ${pick.length} of ${uids.length} messages`);
          const msgs = (await s.fetch(a.folder, pick, { body: false })).reverse();
          if (!msgs.length) return result(`No messages in ${a.folder} match.`, { messages: [], total: 0 });
          return result(
            `${uids.length} match(es) in ${a.folder}${uids.length > msgs.length ? `, newest ${msgs.length} shown` : ''}:\n${msgs.map(messageLine).join('\n')}`,
            { total: uids.length, messages: msgs.map(messageSummaryData) },
          );
        }),
    }),
    defineTool(conn, {
      name: 'read_message',
      description: 'Read one message (headers, plain-text body, attachment names) without marking it read.',
      args: z.object({ id: idArg }),
      annotations: { readOnlyHint: true },
      run: (a, ctx) =>
        session(ctx.signal, async (s) => {
          const m = await readOne(s, a.id);
          return result(messageText(m), messageData(m));
        }),
    }),
    defineTool(conn, {
      name: 'download_attachment',
      description: DOWNLOAD_ATTACHMENT_DESCRIPTION,
      args: downloadAttachmentArgs(idArg),
      annotations: { readOnlyHint: true },
      run: (a, ctx) =>
        session(ctx.signal, async (s) => {
          const m = await readOne(s, a.id);
          const { att } = pickAttachment(m, a);
          const p = parseMessageId(m.id)!;
          if (!att.id || !s.download) throw new UserInputError(`${att.filename} cannot be downloaded from this server`);
          return storeEmailAttachment(
            conn,
            m,
            att,
            await s.download(p.folder, p.uid, att.id, MAX_EMAIL_ATTACHMENT_BYTES),
          );
        }),
    }),
    defineTool(conn, {
      name: 'send_email',
      description:
        'Send an email over SMTP from this account (a copy is saved to Sent). To reply, pass reply_to_id; recipients and subject default to the original. Optionally attach files via attachments (pass attachment_ids from user uploads, download_attachment, workspace_attach, attachment_create, or ot.attach_file).',
      args: SendArgs,
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (a, ctx) =>
        session(ctx.signal, async (s, cfg) => {
          const c = await compose(conn, s, cfg, a);
          ctx.progress('Sending');
          const sender = (o.smtp ?? createSmtpSender)(cfg);
          const recipients = [...c.to, ...c.cc, ...c.bcc].map(bareAddress);
          const info = await sender.send(c.raw, { from: cfg.email, to: recipients });
          let saved = '';
          // The mail is out: nothing below may fail the tool, or the model would send it again.
          // Gmail files submitted mail in Sent on its own.
          if (!s.gmail) {
            try {
              const sent = await s.specialFolder('\\Sent');
              if (sent) {
                await s.append(sent, c.raw, ['\\Seen']);
                saved = ` A copy was saved to ${sent}.`;
              }
            } catch (err) {
              conn.log.warn('could not save sent copy', { err: String(err) });
            }
          }
          if (c.parent) {
            const p = parseMessageId(a.reply_to_id!);
            if (p) await s.setFlags(p.folder, [p.uid], ['\\Answered'], []).catch(() => undefined);
          }
          const attText = formatOutboundAttachments(c.attachments);
          return result(`Sent "${c.subject}" to ${[...c.to, ...c.cc].join(', ') || '(bcc only)'}${attText}.${saved}`, {
            to: c.to,
            cc: c.cc,
            subject: c.subject,
            accepted: info.accepted,
            attachments: c.attachments,
            attachment_count: c.attachments.length,
          });
        }),
    }),
    defineTool(conn, {
      name: 'save_draft',
      description:
        'Save an email to the Drafts folder (same arguments as send_email, including optional attachments via attachment_ids from user uploads, download_attachment, workspace_attach, attachment_create, or ot.attach_file) for the user to review.',
      args: SendArgs,
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (a, ctx) =>
        session(ctx.signal, async (s, cfg) => {
          const c = await compose(conn, s, cfg, a);
          const drafts = await s.specialFolder('\\Drafts');
          if (!drafts) throw new ConnectorError('this mailbox has no Drafts folder');
          const uid = await s.append(drafts, c.raw, ['\\Draft', '\\Seen']);
          const attText = formatOutboundAttachments(c.attachments);
          return result(`Draft "${c.subject}" saved to ${drafts}${attText}.`, {
            folder: drafts,
            ...(uid ? { id: `${drafts}:${uid}` } : {}),
            attachments: c.attachments,
            attachment_count: c.attachments.length,
          });
        }),
    }),
    defineTool(conn, {
      name: 'move_messages',
      description: 'Move messages to another folder. Use to_folder "archive" for the archive folder.',
      args: z.object({ ids: idsArg, to_folder: z.string().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (a, ctx) =>
        session(ctx.signal, async (s) => {
          let dest = a.to_folder;
          if (/^archive$/i.test(dest)) {
            dest = (await s.specialFolder(s.gmail ? '\\All' : '\\Archive')) ?? dest;
          } else {
            const folders = await s.folders();
            dest =
              folders.find((f) => f.path === dest)?.path ??
              folders.find((f) => f.path.toLowerCase() === dest.toLowerCase())?.path ??
              dest;
          }
          let n = 0;
          for (const [folder, uids] of byFolder(a.ids)) {
            if (folder === dest) continue;
            await s.move(folder, uids, dest);
            n += uids.length;
          }
          return result(`Moved ${n} message(s) to ${dest}.`, { moved: n, to_folder: dest });
        }),
    }),
    defineTool(conn, {
      name: 'mark_messages',
      description: 'Mark messages read/unread and/or flagged/unflagged.',
      args: z.object({ ids: idsArg, read: z.boolean().optional(), flagged: z.boolean().optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      run: (a, ctx) =>
        session(ctx.signal, async (s) => {
          if (a.read === undefined && a.flagged === undefined) throw new UserInputError('nothing to change');
          const add: string[] = [];
          const remove: string[] = [];
          if (a.read !== undefined) (a.read ? add : remove).push('\\Seen');
          if (a.flagged !== undefined) (a.flagged ? add : remove).push('\\Flagged');
          for (const [folder, uids] of byFolder(a.ids)) await s.setFlags(folder, uids, add, remove);
          return result(`Updated ${a.ids.length} message(s).`, { ids: a.ids, added: add, removed: remove });
        }),
    }),
    defineTool(conn, {
      name: 'trash_messages',
      description: 'Move messages to the Trash folder.',
      args: z.object({ ids: idsArg }),
      annotations: { readOnlyHint: false, destructiveHint: true },
      run: (a, ctx) =>
        session(ctx.signal, async (s) => {
          const trash = await s.specialFolder('\\Trash');
          if (!trash) throw new ConnectorError('this mailbox has no Trash folder');
          let n = 0;
          for (const [folder, uids] of byFolder(a.ids)) {
            if (folder === trash) continue;
            await s.move(folder, uids, trash);
            n += uids.length;
          }
          return result(`Moved ${n} message(s) to ${trash}.`, { moved: n, to_folder: trash });
        }),
    }),
  ];
}

// --- background cycle ---------------------------------------------------------------------------

async function imapCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: ImapAppOptions,
): Promise<CycleResult> {
  const progress = { items: 0 };
  const now = o.now ?? Date.now;
  const idle = o.idle ?? true;
  let state: ImapCursor = parseCursor(conn.cursor.get(), ImapCursor) ?? { v: 1, synced_at: 0, folders: {} };
  return guardCycle(conn, progress, signal, async () => {
    const cfg = await loadMailConfig(conn);
    const s = await connectWithRetry(cfg, conn, o, signal);
    try {
      const catchUp = async () => {
        const next: ImapCursor = { v: 1, synced_at: now(), folders: { ...state.folders } };
        for (const folder of cfg.folders) {
          if (signal.aborted) return;
          const r = await catchUpFolder(conn, sink, signal, o, s, cfg, folder, state);
          progress.items += r.items;
          if (r.folder) next.folders[folder] = r.folder;
          if (signal.aborted) return;
        }
        state = next;
        conn.cursor.set(JSON.stringify(state));
      };
      await catchUp();
      if (idle) {
        const watch = cfg.folders[0] ?? 'INBOX';
        while (!signal.aborted) {
          const r = await s.waitForMail(watch, o.idleCheckMs ?? 10 * 60_000, signal, state.folders[watch]?.last);
          if (r === 'aborted') break;
          await catchUp();
        }
      }
      return { items: progress.items, cursor: JSON.stringify(state) };
    } finally {
      await s.close();
    }
  });
}

async function catchUpFolder(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: ImapAppOptions,
  s: ImapSession,
  cfg: MailAccountConfig,
  folder: string,
  state: ImapCursor,
): Promise<{ items: number; folder?: { uv: string; last: number } }> {
  const now = (o.now ?? Date.now)();
  const max = o.maxPerCycle ?? 100;
  let st: Awaited<ReturnType<ImapSession['status']>>;
  try {
    st = await s.status(folder);
  } catch (err) {
    if (err instanceof ConnectorError && err.code === 'not_found') {
      conn.log.warn('watched folder does not exist', { folder });
      return { items: 0 };
    }
    throw err;
  }
  const prev = state.folders[folder];
  let uids: number[];
  let complete = true;
  if (!prev || prev.uv !== st.uidValidity) {
    // First run (or the folder was recreated): read a recent window.
    const since = prev ? state.synced_at - 3600_000 : now - (o.backfillDays ?? 3) * 86_400_000;
    uids = (await s.search(folder, { since: new Date(since) })).filter((u) => Number.isInteger(u) && u > 0);
    uids = uids.slice(-(prev ? max : (o.backfillMax ?? 50)));
  } else {
    if (st.uidNext > 0 && st.uidNext - 1 <= prev.last) return { items: 0, folder: prev };
    uids = (await s.search(folder, { uid: `${prev.last + 1}:*` })).filter((u) => Number.isInteger(u) && u > prev.last);
    if (uids.length > max) {
      uids = uids.slice(0, max);
      complete = false;
    }
  }
  let items = 0;
  let last = prev && prev.uv === st.uidValidity ? prev.last : 0;
  for (let i = 0; i < uids.length; i += 20) {
    if (signal.aborted) return { items, folder: { uv: st.uidValidity, last } };
    const batch = uids.slice(i, i + 20);
    for (const m of await s.fetch(folder, batch, { body: true })) {
      if (signal.aborted) return { items, folder: { uv: st.uidValidity, last } };
      const parsedId = parseMessageId(m.id);
      if (!parsedId) continue;
      const { uid } = parsedId;
      if (!m.labels.includes('\\Draft')) {
        await sink.submit(
          mailContext(m, {
            appId: conn.appId,
            source: source(conn, cfg),
            externalId: m.messageId ? `msgid:${m.messageId}` : `imap:${folder}:${st.uidValidity}:${uid}`,
            uris: [imapUrl(cfg, folder, st.uidValidity, uid), ...(m.messageId ? [midUrl(m.messageId)] : [])],
            self: [cfg.email],
          }),
        );
        items++;
      }
      last = Math.max(last, uid);
    }
  }
  if (complete && st.uidNext > 0) last = Math.max(last, st.uidNext - 1);
  return { items, folder: { uv: st.uidValidity, last } };
}

// --- the app ----------------------------------------------------------------------------------------

export function createImapApp(o: ImapAppOptions = {}): BuiltinApp {
  const idle = o.idle ?? true;
  const limiter = createSessionLimiter(o.maxConcurrentSessions ?? 1);
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: IMAP_APP_ID,
      name: 'Email (IMAP/SMTP)',
      version: '1.0.0',
      description:
        'Any mailbox over IMAP and SMTP with an app password (Gmail, iCloud, Fastmail, Yahoo, your own server): search, read, file and send; new mail feeds the Home feed.',
      phosphor_icon: 'Envelope',
      connections: 'multi',
      permissions_default: 'read_only',
      categories: ['email'],
      requires_internet: true,
    },
    foreground: (conn) => imapTools(conn, o, limiter),
    background: {
      defaultSchedule: idle
        ? { kind: 'always', restart_backoff: '30s' }
        : (o.schedule ?? { kind: 'interval', every: '5m' }),
      cycle: (conn, sink, signal) => imapCycle(conn, sink, signal, o),
    },
    installSteps: MAIL_INSTALL_STEPS,
  };
}

export const imapApp: BuiltinApp = createImapApp();
