import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, ScheduleSpec, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import {
  assertOutboundMimeSize,
  DOWNLOAD_ATTACHMENT_DESCRIPTION,
  downloadAttachmentArgs,
  formatOutboundAttachments,
  outboundAttachmentsArg,
  pickAttachment,
  resolveOutboundAttachments,
  storeEmailAttachment,
} from '../imap/attachments.js';
import {
  ConnectorError,
  defineTool,
  guardCycle,
  optionalEmailList,
  parseCursor,
  result,
  stripQuoted,
  UserInputError,
} from '../imap/kit.js';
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
} from '../imap/mail.js';
import { GoogleClient, type GoogleClientOptions } from './api.js';
import { searchContacts } from './contacts.js';
import { Gmail, type GmailMessageResource, gmailWebUrl, parseGmailMessage } from './gmail.js';
import { GMAIL_SCOPES, googleInstallSteps } from './oauth.js';

export const GMAIL_APP_ID = 'dev.opentruffle.gmail';

export interface GmailAppOptions extends GoogleClientOptions {
  /** Background schedule (default every 5 minutes). */
  schedule?: ScheduleSpec;
  /** First cycle: how far back to read the inbox (default 3 days). */
  backfillDays?: number;
  /** First cycle: at most this many messages (default 50). */
  backfillMax?: number;
  /** Messages ingested per cycle at most (default 100); the rest follow next cycle. */
  maxPerCycle?: number;
  now?: () => number;
}

export const GmailCursor = z.object({
  v: z.literal(1),
  history_id: z.string(),
  synced_at: z.number(),
  email: z.string().optional(),
});
export type GmailCursor = z.infer<typeof GmailCursor>;

const SKIP_LABELS = new Set(['DRAFT', 'SPAM', 'TRASH']);

const sourceLabel = (conn: ConnectionCtx) => `Gmail · ${conn.label}`;

async function toMessages(gmail: Gmail, raw: GmailMessageResource[], signal?: AbortSignal): Promise<MailMessage[]> {
  const out: MailMessage[] = [];
  for (const m of raw) out.push(parseGmailMessage(m, await gmail.labelNames(m.labelIds, signal)));
  return out;
}

// --- tools ----------------------------------------------------------------------------------

const SendArgs = z.object({
  to: optionalEmailList.describe('Recipients; may be omitted when replying (defaults to the sender)'),
  cc: optionalEmailList,
  bcc: optionalEmailList,
  subject: z.string().max(998).optional().describe('Defaults to "Re: <original subject>" when replying'),
  body: z.string().min(1).describe('Plain-text body'),
  html: z.string().optional().describe('Optional HTML alternative of the body'),
  attachments: outboundAttachmentsArg,
  reply_to_message_id: z.string().optional().describe('Gmail message id to reply to (keeps the thread)'),
  reply_all: z.boolean().default(false).describe('When replying, also address the original recipients'),
  quote_original: z.boolean().default(false).describe('Append the original message as a quote'),
});
type SendArgs = z.output<typeof SendArgs>;

async function composeFor(conn: ConnectionCtx, gmail: Gmail, a: SendArgs, signal: AbortSignal) {
  const resolved = resolveOutboundAttachments(conn, a.attachments);
  let parent: MailMessage | undefined;
  if (a.reply_to_message_id) {
    const [raw] = await toMessages(gmail, [await gmail.getMessage(a.reply_to_message_id, 'full', signal)], signal);
    parent = raw;
  }
  let to = a.to ?? [];
  let cc = a.cc ?? [];
  if (parent && !to.length) {
    const self = [(await gmail.profile(signal)).emailAddress];
    const r = replyRecipients(parent, self, a.reply_all);
    to = r.to;
    if (!cc.length) cc = r.cc;
  }
  if (!to.length && !cc.length && !a.bcc?.length)
    throw new UserInputError('at least one recipient (to, cc or bcc) is required');
  const subject = a.subject ?? (parent ? replySubject(parent.subject) : '');
  const text = parent && a.quote_original ? quoteParent(a.body, parent) : a.body;
  const raw = await composeMime({
    to,
    cc,
    ...(a.bcc ? { bcc: a.bcc } : {}),
    subject,
    text,
    ...(a.html ? { html: a.html } : {}),
    ...(resolved.attachments.length ? { attachments: resolved.attachments } : {}),
    ...(parent?.messageId ? { inReplyTo: parent.messageId, references: replyReferences(parent) } : {}),
    keepBcc: true,
  });
  assertOutboundMimeSize(raw);
  return { raw, threadId: parent?.threadId, to, cc, subject, attachments: resolved.summary };
}

function gmailTools(conn: ConnectionCtx, o: GmailAppOptions): Tool[] {
  const gmail = new Gmail(new GoogleClient(conn, o));
  const accountHint = async () => (await conn.secret('account_email')) ?? undefined;
  return [
    defineTool(conn, {
      name: 'search',
      description:
        'Search this Gmail account with Gmail search syntax (from:, to:, subject:, has:attachment, newer_than:7d, before:2026/12/01, label:, is:unread, in:anywhere …). Returns message ids, senders, subjects and snippets.',
      args: z.object({
        query: z.string().default('').describe('Gmail search query; empty lists the newest messages'),
        max_results: z.number().int().min(1).max(50).default(10),
        page_token: z.string().optional(),
        include_spam_trash: z.boolean().default(false),
      }),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const list = await gmail.listMessages(
          {
            q: a.query,
            maxResults: a.max_results,
            ...(a.page_token ? { pageToken: a.page_token } : {}),
            includeSpamTrash: a.include_spam_trash,
          },
          ctx.signal,
        );
        const ids = (list.messages ?? []).map((m) => m.id);
        if (!ids.length) return result(`No messages match "${a.query}".`, { messages: [] });
        ctx.progress(`Reading ${ids.length} messages`);
        const msgs = await toMessages(gmail, await gmail.getMessages(ids, 'metadata', ctx.signal), ctx.signal);
        const more = list.nextPageToken ? `\nMore results: pass page_token "${list.nextPageToken}".` : '';
        return result(`${msgs.length} message(s):\n${msgs.map(messageLine).join('\n')}${more}`, {
          messages: msgs.map(messageSummaryData),
          ...(list.nextPageToken ? { next_page_token: list.nextPageToken } : {}),
        });
      },
    }),
    defineTool(conn, {
      name: 'read_message',
      description: 'Read one Gmail message (headers, plain-text body, attachment names) by its id.',
      args: z.object({ id: z.string().min(1) }),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const [m] = await toMessages(gmail, [await gmail.getMessage(a.id, 'full', ctx.signal)], ctx.signal);
        const email = await accountHint();
        return {
          content: messageText(m!),
          data: messageData(m!),
          citations: [
            {
              owner_type: 'email',
              owner_id: m!.id,
              uri: gmailWebUrl(email, m!.id),
              title: m!.subject || '(no subject)',
              app_id: conn.appId,
              ...(Number.isFinite(m!.date) ? { occurred_at: Math.round(m!.date) } : {}),
            },
          ],
        };
      },
    }),
    defineTool(conn, {
      name: 'download_attachment',
      description: DOWNLOAD_ATTACHMENT_DESCRIPTION,
      args: downloadAttachmentArgs(z.string().min(1).describe('Gmail message id')),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const [m] = await toMessages(gmail, [await gmail.getMessage(a.id, 'full', ctx.signal)], ctx.signal);
        const { att } = pickAttachment(m!, a);
        if (!att.id) throw new UserInputError(`${att.filename} has no downloadable body`);
        return storeEmailAttachment(conn, m!, att, await gmail.attachment(m!.id, att.id, ctx.signal));
      },
    }),
    defineTool(conn, {
      name: 'read_thread',
      description: 'Read a whole Gmail conversation by thread id (quoted text removed from each message).',
      args: z.object({ thread_id: z.string().min(1), max_messages: z.number().int().min(1).max(50).default(20) }),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const t = await gmail.getThread(a.thread_id, ctx.signal);
        const all = await toMessages(gmail, t.messages ?? [], ctx.signal);
        const msgs = all.slice(-a.max_messages);
        const skipped = all.length - msgs.length;
        const parts = msgs.map((m) => messageText({ ...m, text: stripQuoted(m.text) }, 6000));
        return result(
          `Thread ${a.thread_id}: ${all.length} message(s)${skipped ? ` (oldest ${skipped} omitted)` : ''}\n\n${parts.join('\n\n---\n\n')}`,
          { thread_id: a.thread_id, messages: msgs.map((m) => messageData({ ...m, text: stripQuoted(m.text) }, 6000)) },
        );
      },
    }),
    defineTool(conn, {
      name: 'send_email',
      description:
        'Send an email from this Gmail account. To reply, pass reply_to_message_id (recipients and subject default to the original). Optionally attach files via attachments (pass attachment_ids from user uploads, download_attachment, workspace_attach, attachment_create, or ot.attach_file).',
      args: SendArgs,
      annotations: { readOnlyHint: false, destructiveHint: true },
      async run(a, ctx) {
        const c = await composeFor(conn, gmail, a, ctx.signal);
        const sent = await gmail.send(c.raw, c.threadId, ctx.signal);
        const attText = formatOutboundAttachments(c.attachments);
        return result(
          `Sent "${c.subject}" to ${[...c.to, ...c.cc].join(', ') || '(bcc only)'}${attText} (message ${sent.id}).`,
          {
            id: sent.id,
            thread_id: sent.threadId,
            to: c.to,
            cc: c.cc,
            subject: c.subject,
            attachments: c.attachments,
            attachment_count: c.attachments.length,
          },
        );
      },
    }),
    defineTool(conn, {
      name: 'create_draft',
      description:
        'Save an email as a Gmail draft (same arguments as send_email, including optional attachments via attachment_ids from user uploads, download_attachment, workspace_attach, attachment_create, or ot.attach_file) for the user to review and send.',
      args: SendArgs,
      annotations: { readOnlyHint: false, destructiveHint: false },
      async run(a, ctx) {
        const c = await composeFor(conn, gmail, a, ctx.signal);
        const d = await gmail.createDraft(c.raw, c.threadId, ctx.signal);
        const attText = formatOutboundAttachments(c.attachments);
        return result(`Draft "${c.subject}" saved${attText} (draft ${d.id}).`, {
          draft_id: d.id,
          message_id: d.message.id,
          thread_id: d.message.threadId,
          attachments: c.attachments,
          attachment_count: c.attachments.length,
        });
      },
    }),
    defineTool(conn, {
      name: 'modify_messages',
      description:
        'Archive, mark read/unread, star/unstar or add/remove labels on Gmail messages. Labels are given by name.',
      args: z.object({
        ids: z.union([z.string(), z.array(z.string()).min(1).max(1000)]).transform((v) => (Array.isArray(v) ? v : [v])),
        archive: z.boolean().optional().describe('true removes INBOX, false moves back to the inbox'),
        read: z.boolean().optional(),
        starred: z.boolean().optional(),
        add_labels: z.array(z.string()).default([]),
        remove_labels: z.array(z.string()).default([]),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false },
      async run(a, ctx) {
        const add = await gmail.resolveLabels(a.add_labels, ctx.signal);
        const remove = await gmail.resolveLabels(a.remove_labels, ctx.signal);
        const flag = (on: boolean | undefined, label: string, invert = false) => {
          if (on === undefined) return;
          (on !== invert ? add : remove).push(label);
        };
        flag(a.archive, 'INBOX', true);
        flag(a.read, 'UNREAD', true);
        flag(a.starred, 'STARRED');
        if (!add.length && !remove.length) throw new UserInputError('nothing to change');
        await gmail.batchModify(a.ids, [...new Set(add)], [...new Set(remove)], ctx.signal);
        return result(`Updated ${a.ids.length} message(s).`, { ids: a.ids, added: add, removed: remove });
      },
    }),
    defineTool(conn, {
      name: 'trash_message',
      description: 'Move a Gmail message to the trash (recoverable for 30 days).',
      args: z.object({ id: z.string().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: true },
      async run(a, ctx) {
        await gmail.trash(a.id, ctx.signal);
        return result(`Moved message ${a.id} to the trash.`, { id: a.id });
      },
    }),
    defineTool(conn, {
      name: 'list_labels',
      description: 'List the Gmail labels of this account.',
      args: z.object({}),
      annotations: { readOnlyHint: true },
      async run(_a, ctx) {
        const labels = await gmail.labels(ctx.signal);
        const user = labels.filter((l) => l.type !== 'system').map((l) => l.name);
        const system = labels.filter((l) => l.type === 'system').map((l) => l.name);
        return result(`User labels: ${user.join(', ') || '(none)'}\nSystem labels: ${system.join(', ')}`, { labels });
      },
    }),
    defineTool(conn, {
      name: 'find_contact',
      description: "Look up people in this Google account's contacts (and people you have emailed) by name or address.",
      args: z.object({ query: z.string().min(1), max_results: z.number().int().min(1).max(30).default(10) }),
      annotations: { readOnlyHint: true },
      async run(a, ctx) {
        const people = await searchContacts(gmail.client, a.query, a.max_results, ctx.signal);
        if (!people.length) return result(`No contacts match "${a.query}".`, { contacts: [] });
        const lines = people.map(
          (p) =>
            `- ${p.name ?? '(no name)'}: ${p.emails.join(', ') || '(no email)'}${p.phones.length ? `; ${p.phones.join(', ')}` : ''}${p.organization ? ` — ${p.organization}` : ''}`,
        );
        return result(lines.join('\n'), { contacts: people });
      },
    }),
  ];
}

// --- background cycle -------------------------------------------------------------------------

async function gmailCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: GmailAppOptions,
): Promise<CycleResult> {
  const progress = { items: 0 };
  const now = o.now ?? Date.now;
  return guardCycle(conn, progress, signal, async () => {
    const gmail = new Gmail(new GoogleClient(conn, o));
    const prev = parseCursor(conn.cursor.get(), GmailCursor);
    const profile = await gmail.profile(signal, true);
    const email = profile.emailAddress;
    const max = o.maxPerCycle ?? 100;
    let ids: string[] = [];
    let nextHistory = profile.historyId;

    if (!prev) {
      const days = o.backfillDays ?? 3;
      ids = await listIds(gmail, `in:inbox newer_than:${days}d`, o.backfillMax ?? 50, signal);
      ids.reverse(); // oldest first
    } else {
      try {
        const r = await historyIds(gmail, prev.history_id, max, signal);
        ids = r.ids;
        nextHistory = r.historyId;
      } catch (err) {
        if (!(err instanceof ConnectorError && err.status === 404)) throw err;
        // The history id expired (Gmail keeps about a week): fall back to a time window.
        conn.log.info('gmail history expired; listing recent inbox messages instead');
        const since = Math.floor((prev.synced_at - 3600_000) / 1000);
        ids = await listIds(gmail, `in:inbox after:${since}`, max, signal);
        ids.reverse();
      }
    }

    const raw = await gmail.getMessages(ids, 'full', signal);
    const msgs = await toMessages(gmail, raw, signal);
    for (const [i, m] of msgs.entries()) {
      if (signal.aborted) return { items: progress.items };
      if ((raw[i]!.labelIds ?? []).some((l) => SKIP_LABELS.has(l))) continue;
      await sink.submit(
        mailContext(m, {
          appId: conn.appId,
          source: sourceLabel(conn),
          externalId: `gmail:${m.id}`,
          uris: [gmailWebUrl(email, m.id)],
          self: [email],
        }),
      );
      progress.items++;
    }
    const cursor: GmailCursor = { v: 1, history_id: nextHistory, synced_at: now(), email };
    return { items: progress.items, cursor: JSON.stringify(cursor) };
  });
}

const MAX_GMAIL_PAGES = 50;

async function listIds(gmail: Gmail, q: string, max: number, signal: AbortSignal): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_GMAIL_PAGES; page++) {
    const r = await gmail.listMessages(
      { q, maxResults: Math.min(100, max - ids.length), ...(pageToken ? { pageToken } : {}) },
      signal,
    );
    for (const m of r.messages ?? []) ids.push(m.id);
    pageToken = r.nextPageToken;
    if (!pageToken || ids.length >= max) break;
  }
  return ids.slice(0, max);
}

/** New inbox messages since `start`; stops after `max`, resuming from the last record processed. */
async function historyIds(gmail: Gmail, start: string, max: number, signal: AbortSignal) {
  const ids: string[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  let historyId = start;
  for (let page = 0; page < MAX_GMAIL_PAGES; page++) {
    const r = await gmail.history(start, pageToken, signal);
    for (const rec of r.history ?? []) {
      for (const a of rec.messagesAdded ?? []) {
        const id = a.message.id;
        if (seen.has(id) || (a.message.labelIds ?? []).some((l) => SKIP_LABELS.has(l) || l === 'SENT')) continue;
        seen.add(id);
        ids.push(id);
      }
      historyId = rec.id;
      if (ids.length >= max) return { ids, historyId };
    }
    pageToken = r.nextPageToken;
    if (!pageToken) {
      historyId = r.historyId;
      break;
    }
  }
  return { ids, historyId };
}

// --- the app ------------------------------------------------------------------------------------

export function createGmailApp(o: GmailAppOptions = {}): BuiltinApp {
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: GMAIL_APP_ID,
      name: 'Gmail',
      version: '1.0.0',
      description: 'Search, read, send and organise Gmail; new inbox mail feeds the Home feed.',
      phosphor_icon: 'EnvelopeSimple',
      connections: 'multi',
      permissions_default: 'read_only',
      categories: ['email', 'google'],
      homepage: 'https://mail.google.com',
      network: { egress: ['gmail.googleapis.com', 'people.googleapis.com', 'oauth2.googleapis.com'] },
      requires_internet: true,
    },
    foreground: (conn) => gmailTools(conn, o),
    background: {
      defaultSchedule: o.schedule ?? { kind: 'interval', every: '5m' },
      cycle: (conn, sink, signal) => gmailCycle(conn, sink, signal, o),
    },
    installSteps: googleInstallSteps({
      scopes: GMAIL_SCOPES,
      welcome:
        "Gmail is connected. I'll keep an eye on new mail in your inbox and can search, read, draft and (with your approval) send email.",
    }),
  };
}

export const gmailApp: BuiltinApp = createGmailApp();
