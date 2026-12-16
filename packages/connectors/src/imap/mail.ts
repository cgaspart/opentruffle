import type { ContextItemDraft } from '@opentruffle/shared';
import MailComposer from 'nodemailer/lib/mail-composer';
import { z } from 'zod';
import {
  bareAddress,
  emailList,
  formatBytes,
  formatPeople,
  formatPerson,
  optionalEmailList,
  type Person,
  stripQuoted,
  truncate,
} from './kit.js';

// ---------------------------------------------------------------------------
// Provider-neutral email model shared by Gmail and IMAP: rendering for tool results and context
// items, priority heuristics and MIME composition (nodemailer's MailComposer, with file and URL
// access disabled so model-provided content can never pull local files into a message).
// ---------------------------------------------------------------------------

export interface MailAttachment {
  filename: string;
  mimeType: string;
  size: number;
  /** Provider attachment id / IMAP part. */
  id?: string | undefined;
}

export interface MailMessage {
  /** Provider id: Gmail message id, or `<folder>:<uid>` for IMAP. */
  id: string;
  threadId?: string | undefined;
  /** RFC 5322 Message-ID, with angle brackets. */
  messageId?: string | undefined;
  inReplyTo?: string | undefined;
  references?: string | undefined;
  from?: Person | undefined;
  replyTo?: Person[] | undefined;
  to: Person[];
  cc: Person[];
  bcc?: Person[] | undefined;
  subject: string;
  /** Unix ms. */
  date: number;
  /** Plain-text body (the HTML part rendered to text when there is no text part). */
  text: string;
  snippet?: string | undefined;
  /** Gmail label names, or IMAP folder plus keywords. */
  labels: string[];
  folder?: string | undefined;
  unread: boolean;
  flagged: boolean;
  attachments: MailAttachment[];
  /** Newsletter / bulk mail markers (List-Unsubscribe, Precedence: bulk). */
  bulk: boolean;
  importance?: 'high' | 'low' | undefined;
}

export const MAX_CONTEXT_BODY = 4000;
export const MAX_READ_BODY = 20_000;

const dateText = (ms: number) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : 'unknown');

/** One line per message for search results. */
export function messageLine(m: MailMessage): string {
  const flags = [m.unread ? 'unread' : '', m.flagged ? 'starred' : '', m.attachments.length ? 'attachments' : '']
    .filter(Boolean)
    .join(', ');
  const preview = m.snippet ?? (m.text ? truncate(m.text.replace(/\s+/g, ' '), 160) : '');
  return `- [${m.id}] ${dateText(m.date)} — ${m.from ? formatPerson(m.from) : '(unknown sender)'} — "${m.subject || '(no subject)'}"${flags ? ` (${flags})` : ''}${preview ? `\n  ${preview}` : ''}`;
}

function headerBlock(m: MailMessage): string[] {
  const lines = [`Subject: ${m.subject || '(no subject)'}`];
  if (m.from) lines.push(`From: ${formatPerson(m.from)}`);
  if (m.replyTo?.length) lines.push(`Reply-To: ${formatPeople(m.replyTo)}`);
  if (m.to.length) lines.push(`To: ${formatPeople(m.to)}`);
  if (m.cc.length) lines.push(`Cc: ${formatPeople(m.cc)}`);
  lines.push(`Date: ${dateText(m.date)}`);
  if (m.labels.length) lines.push(`${m.folder ? 'Folder/flags' : 'Labels'}: ${m.labels.join(', ')}`);
  if (m.attachments.length) {
    lines.push(
      `Attachments: ${m.attachments.map((a) => `${a.filename} (${a.mimeType}, ${formatBytes(a.size)})`).join('; ')}`,
    );
  }
  return lines;
}

/** The full message for `read_message`. */
export function messageText(m: MailMessage, maxBody = MAX_READ_BODY): string {
  return [
    `Message ${m.id}${m.threadId ? ` (thread ${m.threadId})` : ''}`,
    ...headerBlock(m),
    '',
    truncate(m.text, maxBody),
  ].join('\n');
}

/** Structured message for tool `data` (body included, size-capped). */
export function messageData(m: MailMessage, maxBody = MAX_READ_BODY) {
  return {
    id: m.id,
    ...(m.threadId ? { thread_id: m.threadId } : {}),
    ...(m.messageId ? { message_id: m.messageId } : {}),
    subject: m.subject,
    from: m.from ?? null,
    to: m.to,
    cc: m.cc,
    date: dateText(m.date),
    labels: m.labels,
    unread: m.unread,
    flagged: m.flagged,
    attachments: m.attachments,
    body: truncate(m.text, maxBody),
  };
}

/** Summary data for search results (no body). */
export const messageSummaryData = (m: MailMessage) => ({
  id: m.id,
  ...(m.threadId ? { thread_id: m.threadId } : {}),
  subject: m.subject,
  from: m.from ?? null,
  date: dateText(m.date),
  unread: m.unread,
  flagged: m.flagged,
  ...(m.snippet ? { snippet: m.snippet } : {}),
  has_attachments: m.attachments.length > 0,
});

/** Context priority: important/flagged mail first, newsletters and automated bulk mail last. */
export function mailPriority(m: MailMessage, o: { self?: readonly string[] } = {}): ContextItemDraft['priority'] {
  const fromSelf = m.from && o.self?.some((s) => s.toLowerCase() === m.from!.address.toLowerCase());
  if (fromSelf) return 'low';
  if (m.importance === 'high' || m.flagged) return 'high';
  if (m.bulk || m.importance === 'low') return 'low';
  const promo = m.labels.some((l) => /^CATEGORY_(PROMOTIONS|SOCIAL|FORUMS)$/.test(l));
  if (promo) return 'low';
  if (m.labels.includes('IMPORTANT')) return 'high';
  return 'normal';
}

/** A context item for a newly received message (§4.8 ingest). */
export function mailContext(
  m: MailMessage,
  o: { appId: string; source: string; externalId: string; uris: string[]; self?: readonly string[] },
): ContextItemDraft {
  const body = truncate(stripQuoted(m.text), MAX_CONTEXT_BODY);
  return {
    app_id: o.appId,
    external_id: o.externalId,
    content: [`Email received (${o.source})`, ...headerBlock(m), '', body || m.snippet || '(empty body)'].join('\n'),
    uris: o.uris,
    priority: mailPriority(m, o.self ? { self: o.self } : {}),
    ...(Number.isFinite(m.date) && m.date > 0 ? { occurred_at: Math.round(m.date) } : {}),
  };
}

// --- composing ------------------------------------------------------------------------------

export const ComposeArgs = z.object({
  to: emailList,
  cc: optionalEmailList,
  bcc: optionalEmailList,
  subject: z.string().max(998).default(''),
  body: z.string().describe('Plain-text body'),
  html: z.string().optional().describe('Optional HTML alternative of the body'),
});
export type ComposeArgs = z.output<typeof ComposeArgs>;

export interface ComposeAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface ComposeInput {
  from?: string | undefined;
  to: string[];
  cc?: string[] | undefined;
  bcc?: string[] | undefined;
  subject: string;
  text: string;
  html?: string | undefined;
  attachments?: ComposeAttachment[] | undefined;
  inReplyTo?: string | undefined;
  references?: string[] | undefined;
  messageId?: string | undefined;
  date?: Date | undefined;
  /** Keep Bcc in the raw message (needed when the provider sends from the raw MIME, like Gmail). */
  keepBcc?: boolean;
}

/** Build an RFC 5322 message. */
export async function composeMime(c: ComposeInput): Promise<Buffer> {
  const composer = new MailComposer({
    ...(c.from ? { from: c.from } : {}),
    to: c.to,
    ...(c.cc?.length ? { cc: c.cc } : {}),
    ...(c.bcc?.length ? { bcc: c.bcc } : {}),
    subject: c.subject,
    text: c.text,
    ...(c.html ? { html: c.html } : {}),
    ...(c.attachments?.length
      ? {
          attachments: c.attachments.map((a) => ({
            filename: a.filename,
            content: a.content,
            contentType: a.contentType,
            contentDisposition: 'attachment' as const,
          })),
        }
      : {}),
    ...(c.inReplyTo ? { inReplyTo: c.inReplyTo } : {}),
    ...(c.references?.length ? { references: c.references } : {}),
    ...(c.messageId ? { messageId: c.messageId } : {}),
    date: c.date ?? new Date(),
    newline: 'windows',
    disableFileAccess: true,
    disableUrlAccess: true,
    xMailer: false,
  });
  const node = composer.compile();
  if (c.keepBcc) node.keepBcc = true;
  return node.build();
}

/** `Re: subject`, without stacking prefixes. */
export function replySubject(s: string): string {
  return /^\s*(re|aw|sv|antw)\s*:/i.test(s) ? s : `Re: ${s}`;
}

/** References for a reply: the parent's references plus its Message-ID. */
export function replyReferences(parent: Pick<MailMessage, 'messageId' | 'references'>): string[] {
  // Nothing after the last `>` is a reference; leaving it out keeps the scan linear on `<<<<…`.
  const raw = parent.references ?? '';
  const refs: string[] = [...(raw.slice(0, raw.lastIndexOf('>') + 1).match(/<[^>]+>/g) ?? [])];
  if (parent.messageId && !refs.includes(parent.messageId)) refs.push(parent.messageId);
  return refs.slice(-20);
}

/** Who a reply goes to: Reply-To, else the sender; with `all`, plus the other recipients minus ourselves. */
export function replyRecipients(
  parent: MailMessage,
  self: readonly string[],
  all: boolean,
): { to: string[]; cc: string[] } {
  const mine = new Set(self.map((s) => s.toLowerCase()));
  const fromSelf = parent.from && mine.has(parent.from.address.toLowerCase());
  // Replying to our own message continues the conversation with its recipients.
  const primary = fromSelf ? parent.to : parent.replyTo?.length ? parent.replyTo : parent.from ? [parent.from] : [];
  const to = dedupe(primary.map(formatPerson), mine);
  if (!all) return { to, cc: [] };
  const taken = new Set([...to.map(bareAddress), ...mine]);
  const cc = dedupe(
    [...(fromSelf ? [] : parent.to), ...parent.cc].map(formatPerson).filter((p) => !taken.has(bareAddress(p))),
    mine,
  );
  return { to, cc };
}

function dedupe(list: string[], exclude: Set<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of list) {
    const k = bareAddress(p);
    if (seen.has(k) || exclude.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

/** Quote the parent below a reply body (plain text). */
export function quoteParent(body: string, parent: MailMessage): string {
  const who = parent.from ? formatPerson(parent.from) : 'someone';
  const when = Number.isFinite(parent.date) ? new Date(parent.date).toUTCString() : '';
  const quoted = truncate(parent.text, 10_000)
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
  return `${body.trimEnd()}\n\nOn ${when}, ${who} wrote:\n${quoted}\n`;
}
