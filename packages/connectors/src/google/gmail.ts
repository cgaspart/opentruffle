import { randomBytes } from 'node:crypto';
import { addressParser } from 'postal-mime';
import { MAX_EMAIL_ATTACHMENT_BYTES } from '../imap/attachments.js';
import { ConnectorError, htmlToText, mapLimit, type Person, UserInputError } from '../imap/kit.js';
import type { MailAttachment, MailMessage } from '../imap/mail.js';
import { base64UrlDecode, base64UrlEncode, GOOGLE_HOSTS, type GoogleClient } from './api.js';

/** Raw MIME size above which Gmail sends/drafts switch from JSON `{ raw }` to `uploadType=multipart`. */
export const GMAIL_SIMPLE_SEND_MAX_BYTES = 3 * 1024 * 1024;
const GMAIL_UPLOAD_TIMEOUT_MS = 120_000;

/** Build an RFC 2387 `multipart/related` upload body (JSON metadata part + `message/rfc822` part). */
function buildMultipartRelated(metadata: unknown, rawMime: Buffer): { body: Buffer; contentType: string } {
  let boundary = `ot_gmail_${randomBytes(16).toString('hex')}`;
  while (rawMime.includes(boundary)) {
    boundary = `ot_gmail_${randomBytes(16).toString('hex')}`;
  }
  const metaJson = JSON.stringify(metadata);
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaJson}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    body: Buffer.concat([head, rawMime, tail]),
    contentType: `multipart/related; boundary=${boundary}`,
  };
}

// ---------------------------------------------------------------------------
// Gmail REST API (v1) calls and conversion of Gmail message resources into MailMessage.
// ---------------------------------------------------------------------------

export interface GmailHeader {
  name: string;
  value: string;
}

export interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { attachmentId?: string; size?: number; data?: string };
  parts?: GmailPart[];
}

export interface GmailMessageResource {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  sizeEstimate?: number;
  payload?: GmailPart;
}

export interface GmailLabel {
  id: string;
  name: string;
  type?: 'system' | 'user';
  messagesUnread?: number;
}

export interface GmailHistoryRecord {
  id: string;
  messagesAdded?: { message: { id: string; threadId?: string; labelIds?: string[] } }[];
}

export interface GmailProfile {
  emailAddress: string;
  historyId: string;
  messagesTotal?: number;
}

const SYSTEM_LABEL_NAMES: Record<string, string> = {
  INBOX: 'INBOX',
  UNREAD: 'UNREAD',
  STARRED: 'STARRED',
  IMPORTANT: 'IMPORTANT',
  SENT: 'SENT',
  DRAFT: 'DRAFT',
  SPAM: 'SPAM',
  TRASH: 'TRASH',
};

export const METADATA_HEADERS = ['From', 'To', 'Cc', 'Subject', 'Date', 'Message-ID', 'List-Unsubscribe', 'Precedence'];

export class Gmail {
  private labelCache: GmailLabel[] | undefined;
  private profileCache: GmailProfile | undefined;

  constructor(readonly client: GoogleClient) {}

  private url(path: string): string {
    return `${GOOGLE_HOSTS.gmail}/${path}`;
  }

  private uploadUrl(path: string): string {
    return `${GOOGLE_HOSTS.gmailUpload}/${path}`;
  }

  async profile(signal?: AbortSignal, fresh = false): Promise<GmailProfile> {
    if (!this.profileCache || fresh)
      this.profileCache = await this.client.get<GmailProfile>(this.url('profile'), undefined, signal);
    return this.profileCache;
  }

  async labels(signal?: AbortSignal): Promise<GmailLabel[]> {
    if (!this.labelCache) {
      const r = await this.client.get<{ labels?: GmailLabel[] }>(this.url('labels'), undefined, signal);
      this.labelCache = r.labels ?? [];
    }
    return this.labelCache;
  }

  /** Label id → display name (system labels keep their id). */
  async labelNames(ids: readonly string[] | undefined, signal?: AbortSignal): Promise<string[]> {
    if (!ids?.length) return [];
    const needsLookup = ids.some((id) => !SYSTEM_LABEL_NAMES[id] && !id.startsWith('CATEGORY_'));
    const byId = needsLookup ? new Map((await this.labels(signal)).map((l) => [l.id, l.name])) : new Map();
    return ids.map((id) => byId.get(id) ?? id);
  }

  /** Resolve label names (case-insensitive) or ids to ids. */
  async resolveLabels(names: readonly string[], signal?: AbortSignal): Promise<string[]> {
    if (!names.length) return [];
    const labels = await this.labels(signal);
    return names.map((n) => {
      const hit =
        labels.find((l) => l.id === n) ??
        labels.find((l) => l.name.toLowerCase() === n.toLowerCase()) ??
        (SYSTEM_LABEL_NAMES[n.toUpperCase()] ? { id: n.toUpperCase() } : undefined);
      if (!hit) {
        const user = labels.filter((l) => l.type !== 'system').map((l) => l.name);
        throw new UserInputError(`unknown Gmail label "${n}"${user.length ? `; labels: ${user.join(', ')}` : ''}`);
      }
      return hit.id;
    });
  }

  listMessages(
    o: { q?: string; maxResults?: number; pageToken?: string; labelIds?: string[]; includeSpamTrash?: boolean },
    signal?: AbortSignal,
  ) {
    return this.client.get<{
      messages?: { id: string; threadId: string }[];
      nextPageToken?: string;
      resultSizeEstimate?: number;
    }>(
      this.url('messages'),
      {
        q: o.q,
        maxResults: o.maxResults,
        pageToken: o.pageToken,
        labelIds: o.labelIds,
        includeSpamTrash: o.includeSpamTrash,
      },
      signal,
    );
  }

  getMessage(id: string, format: 'full' | 'metadata', signal?: AbortSignal): Promise<GmailMessageResource> {
    return this.client.get<GmailMessageResource>(
      this.url(`messages/${encodeURIComponent(id)}`),
      { format, ...(format === 'metadata' ? { metadataHeaders: METADATA_HEADERS } : {}) },
      signal,
    );
  }

  /**
   * Fetch messages, skipping those deleted in the meantime (404). A message whose full form is
   * over the response size limit comes back as headers and snippet, so that one huge mail cannot
   * fail every batch it is part of.
   */
  async getMessages(ids: readonly string[], format: 'full' | 'metadata', signal?: AbortSignal) {
    const got = await mapLimit(ids, 5, async (id) => {
      try {
        return await this.getMessage(id, format, signal);
      } catch (err) {
        if (err instanceof ConnectorError && err.status === 404) return undefined;
        if (err instanceof ConnectorError && err.code === 'too_large' && format === 'full') {
          return await this.getMessage(id, 'metadata', signal);
        }
        throw err;
      }
    });
    return got.filter((m): m is GmailMessageResource => !!m);
  }

  getThread(id: string, signal?: AbortSignal) {
    return this.client.get<{ id: string; messages?: GmailMessageResource[] }>(
      this.url(`threads/${encodeURIComponent(id)}`),
      { format: 'full' },
      signal,
    );
  }

  send(raw: Buffer, threadId: string | undefined, signal?: AbortSignal) {
    if (raw.byteLength > GMAIL_SIMPLE_SEND_MAX_BYTES) {
      const { body, contentType } = buildMultipartRelated(threadId ? { threadId } : {}, raw);
      return this.client.request<{ id: string; threadId: string; labelIds?: string[] }>(
        'POST',
        this.uploadUrl('messages/send'),
        {
          query: { uploadType: 'multipart' },
          rawBody: body,
          contentType,
          timeoutMs: GMAIL_UPLOAD_TIMEOUT_MS,
          signal,
        },
      );
    }
    return this.client.request<{ id: string; threadId: string; labelIds?: string[] }>(
      'POST',
      this.url('messages/send'),
      {
        body: { raw: base64UrlEncode(raw), ...(threadId ? { threadId } : {}) },
        signal,
      },
    );
  }

  createDraft(raw: Buffer, threadId: string | undefined, signal?: AbortSignal) {
    if (raw.byteLength > GMAIL_SIMPLE_SEND_MAX_BYTES) {
      const { body, contentType } = buildMultipartRelated(threadId ? { message: { threadId } } : { message: {} }, raw);
      return this.client.request<{ id: string; message: { id: string; threadId: string } }>(
        'POST',
        this.uploadUrl('drafts'),
        {
          query: { uploadType: 'multipart' },
          rawBody: body,
          contentType,
          timeoutMs: GMAIL_UPLOAD_TIMEOUT_MS,
          signal,
        },
      );
    }
    return this.client.request<{ id: string; message: { id: string; threadId: string } }>('POST', this.url('drafts'), {
      body: { message: { raw: base64UrlEncode(raw), ...(threadId ? { threadId } : {}) } },
      signal,
    });
  }

  batchModify(ids: string[], add: string[], remove: string[], signal?: AbortSignal) {
    return this.client.request<void>('POST', this.url('messages/batchModify'), {
      body: { ids, addLabelIds: add, removeLabelIds: remove },
      signal,
      idempotent: true,
    });
  }

  /** `users.messages.attachments.get`: one attachment's bytes (attachment ids change between reads). */
  async attachment(messageId: string, attachmentId: string, signal?: AbortSignal): Promise<Buffer> {
    const r = await this.client.request<{ size?: number; data?: string }>(
      'GET',
      this.url(`messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`),
      {
        signal,
        // Base64url expands binary bytes by ~4/3 plus JSON envelope overhead.
        maxBytes: Math.ceil(MAX_EMAIL_ATTACHMENT_BYTES * 1.4) + 64 * 1024,
      },
    );
    return base64UrlDecode(r.data ?? '');
  }

  trash(id: string, signal?: AbortSignal) {
    return this.client.request<GmailMessageResource>('POST', this.url(`messages/${encodeURIComponent(id)}/trash`), {
      signal,
      idempotent: true,
    });
  }

  history(startHistoryId: string, pageToken: string | undefined, signal?: AbortSignal) {
    return this.client.get<{ history?: GmailHistoryRecord[]; nextPageToken?: string; historyId: string }>(
      this.url('history'),
      { startHistoryId, historyTypes: 'messageAdded', labelId: 'INBOX', maxResults: 500, pageToken },
      signal,
    );
  }
}

// --- parsing --------------------------------------------------------------------------------

export function header(headers: GmailHeader[] | undefined, name: string): string | undefined {
  const n = name.toLowerCase();
  return headers?.find((h) => h.name.toLowerCase() === n)?.value;
}

/** Parse an address header into people (groups flattened). */
export function parsePeople(value: string | undefined): Person[] {
  if (!value) return [];
  const out: Person[] = [];
  for (const a of addressParser(value)) {
    if (a.group) for (const g of a.group) out.push(person(g.name, g.address));
    else if (a.address) out.push(person(a.name, a.address));
  }
  return out.filter((p) => p.address);
}

const person = (name: string | undefined, address: string): Person =>
  name?.trim() ? { name: name.trim(), address: address.trim() } : { address: address.trim() };

interface Bodies {
  text: string[];
  html: string[];
  attachments: MailAttachment[];
}

function walk(part: GmailPart, out: Bodies): void {
  const type = (part.mimeType ?? '').toLowerCase();
  const disposition = header(part.headers, 'Content-Disposition')?.toLowerCase() ?? '';
  if (part.filename || disposition.startsWith('attachment')) {
    if (part.filename) {
      out.attachments.push({
        filename: part.filename,
        mimeType: part.mimeType ?? 'application/octet-stream',
        size: part.body?.size ?? 0,
        ...(part.body?.attachmentId ? { id: part.body.attachmentId } : {}),
      });
    }
    return;
  }
  if (part.parts?.length) {
    for (const p of part.parts) walk(p, out);
    return;
  }
  const data = part.body?.data;
  if (!data) return;
  if (type === 'text/plain') out.text.push(base64UrlDecode(data).toString('utf8'));
  else if (type === 'text/html') out.html.push(base64UrlDecode(data).toString('utf8'));
}

export function parseGmailMessage(m: GmailMessageResource, labelNames: string[]): MailMessage {
  const h = m.payload?.headers;
  const bodies: Bodies = { text: [], html: [], attachments: [] };
  if (m.payload) walk(m.payload, bodies);
  const text = bodies.text.length
    ? bodies.text.join('\n\n').replace(/\r\n/g, '\n').trim()
    : bodies.html.length
      ? htmlToText(bodies.html.join('\n'))
      : '';
  const labels = m.labelIds ?? [];
  const dateHeader = header(h, 'Date');
  const date = m.internalDate ? Number(m.internalDate) : dateHeader ? Date.parse(dateHeader) : Number.NaN;
  const importance = header(h, 'Importance')?.toLowerCase();
  const xPriority = header(h, 'X-Priority');
  const from = parsePeople(header(h, 'From'))[0];
  const replyTo = parsePeople(header(h, 'Reply-To'));
  return {
    id: m.id,
    ...(m.threadId ? { threadId: m.threadId } : {}),
    ...(header(h, 'Message-ID') ? { messageId: header(h, 'Message-ID')!.trim() } : {}),
    ...(header(h, 'In-Reply-To') ? { inReplyTo: header(h, 'In-Reply-To')!.trim() } : {}),
    ...(header(h, 'References') ? { references: header(h, 'References')!.trim() } : {}),
    ...(from ? { from } : {}),
    ...(replyTo.length ? { replyTo } : {}),
    to: parsePeople(header(h, 'To')),
    cc: parsePeople(header(h, 'Cc')),
    subject: header(h, 'Subject') ?? '',
    date,
    text,
    ...(m.snippet ? { snippet: decodeSnippet(m.snippet) } : {}),
    labels: labelNames,
    unread: labels.includes('UNREAD'),
    flagged: labels.includes('STARRED'),
    attachments: bodies.attachments,
    bulk: !!header(h, 'List-Unsubscribe') || /^(bulk|list|junk)$/i.test(header(h, 'Precedence') ?? ''),
    ...(importance === 'high' || xPriority?.startsWith('1') || xPriority?.startsWith('2')
      ? { importance: 'high' as const }
      : importance === 'low' || xPriority?.startsWith('5')
        ? { importance: 'low' as const }
        : {}),
  };
}

/** Gmail snippets are HTML-escaped. */
const decodeSnippet = (s: string) =>
  s
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

export const gmailWebUrl = (email: string | undefined, id: string): string =>
  `https://mail.google.com/mail/${email ? `?authuser=${encodeURIComponent(email)}` : 'u/0/'}#all/${id}`;
