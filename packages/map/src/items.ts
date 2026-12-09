/**
 * Map items (§4.11 Items): documents and attachments (with captions), context items grouped by
 * conversation (an email thread, a Slack thread), memories, entities (people, projects), calendar
 * events, saved images (uploads, and pictures apps saved alongside a message: `attachment:<sha256>`
 * uris), videos (found by their keyframe captions and transcript), mood boards, and conversations
 * (side/card/meeting threads and Main's compaction summaries). Each item's embedding is the mean
 * of its chunk vectors (`chunks` + `chunks_vec`, written by memory's indexer); items whose chunks
 * are not embedded yet fall back to embedding their title and preview directly.
 *
 * Rich items have their own `MapItemType`: a `table` is a table-shaped document whose preview is
 * a small Markdown table (`tables.ts`); a `moodboard` item (`mb:<board id>`) has the board id as
 * its `item_id` (`GET /map/moodboards/:id` has its images); a `video`'s thumbnail is a keyframe.
 * Items backed by an attachment carry its `mime` (read from `attachments` by the repo).
 *
 * Item ids are derived from the source (`att:<sha256>`, `mem:<id>`, `ctx:<hash>` ...) so an item
 * keeps its id, coordinates and cluster across rebuilds.
 */
import { createHash } from 'node:crypto';
import type { ChunkOwnerType, EmbedEngine, Logger, MapItemType, SqlDb } from '@opentruffle/shared';
import { errorMessage, truncate } from './context.js';
import { attachmentRefs } from './refs.js';
import { tablePreview } from './tables.js';
import { blobToVec, isFiniteVec, MAP_DIM, meanUnit } from './vec.js';

export interface ItemOwner {
  type: ChunkOwnerType;
  id: string;
}

/** One item as collected from the source tables, before projection. */
export interface ItemSource {
  id: string;
  item_type: MapItemType;
  item_id: string;
  title: string;
  /**
   * What the cluster labeller reads for this item when it differs from `title`: the source's own
   * first line, connector framing included (`[Slack · Team · #atlas] …`), which says where the
   * item comes from. The title shown on the map drops that framing.
   */
  labelTitle?: string;
  preview: string | null;
  thumb_id: string | null;
  occurred_at: number | null;
  /** Chunk owners behind the item (search mapping, project filing). */
  owners: ItemOwner[];
  /** Embedded chunk ids, most recent first (capped). */
  chunkIds: number[];
  /** Text embedded directly when no chunk vector exists. */
  fallbackText: string | null;
  /** Signature of the item's sources; the stored embedding is reused while it is unchanged. */
  sig: string;
}

/** A context item row, as seen by the conversation grouping. */
export interface ContextRow {
  id: string;
  app_id: string;
  connection_id: string | null;
  external_id: string | null;
  content: string;
  uris: string[];
  occurred_at: number | null;
  ingested_at: number;
}

/** How a context item is placed on the map: grouped into a conversation, or a calendar event. */
export interface ConversationKey {
  kind: 'context_thread' | 'calendar_event';
  /** Items with the same key form one map item. */
  key: string;
  /**
   * Set when the key is a heuristic (a mail subject) rather than a real thread id. Rows sharing
   * such a key only join one conversation when the sender already took part in it and the gaps
   * stay short (see `SubjectGrouping`); otherwise they start a new one.
   */
  heuristic?: { from: string | null; participants: readonly string[] };
}

/** What the grouping knows about the whole corpus (mail thread roots referenced by replies). */
export interface ConversationKeyContext {
  /** Message-IDs (without angle brackets) that some message's References/In-Reply-To point at. */
  threadRoots: ReadonlySet<string>;
}

export type ConversationKeyFn = (row: ContextRow, ctx?: ConversationKeyContext) => ConversationKey;

/** Limits for heuristic (subject) conversations. */
export interface SubjectGrouping {
  /** A message more than this long after the conversation's latest one starts a new one. */
  maxGapMs: number;
  /** A conversation spans at most this long. */
  maxSpanMs: number;
  /** Messages per conversation at most. */
  maxMembers: number;
}

export const DEFAULT_SUBJECT_GROUPING: SubjectGrouping = {
  maxGapMs: 30 * 86_400_000,
  maxSpanMs: 90 * 86_400_000,
  maxMembers: 50,
};

const CALENDAR_APP = /calendar|caldav|ical|gcal/i;
const CALENDAR_URI = /^webcal:|\.ics(?:[?#]|$)|calendar\.google\.com\/calendar\/(?:event|r\/eventedit)/i;
const MAIL_APP = /mail|imap|smtp|outlook|exchange/i;
const THREAD_PARAM = /[?&#](?:thread_ts|thread_id|threadid|thread|conversation_id|conversationid)=([^&#]+)/i;
const THREAD_PATH = /\/(?:threads?|conversations?)\/([^/?#]+)/i;
const HEADER_LINE = /^(?:from|to|cc|bcc|date|sent|reply-to|subject|message-id|in-reply-to|references)\s*:/i;
const EMAIL = /[^\s<>()"',;:@]+@[^\s<>()"',;:@]+\.[^\s<>()"',;:@]+/g;
const MSG_ID = /<([^<>\s]+)>/g;
/** Subjects that say nothing about the conversation: never grouped by. */
const PLACEHOLDER_SUBJECTS = new Set(['', '(no subject)', 'no subject', '(none)', 'none', '(empty)', 'untitled', '-']);

/** Mail subject without reply/forward prefixes, normalised for grouping. */
export function normalizeSubject(s: string): string {
  let t = s.trim();
  for (;;) {
    const next = t.replace(/^(?:(?:re|fw|fwd|aw|wg|sv|antw|tr)(?:\[\d+\])?\s*:\s*)/i, '').trim();
    if (next === t) break;
    t = next;
  }
  return t.toLowerCase().replace(/\s+/g, ' ');
}

export function subjectOf(content: string): string | null {
  const m = /^subject[ \t]*:[ \t]*(.*)$/im.exec(headBlock(content));
  return m?.[1]?.trim() || null;
}

/** The header block of a message (everything before the first blank line). */
function headBlock(content: string): string {
  const i = content.search(/\n\s*\n/);
  return i < 0 ? content : content.slice(0, i);
}

/** Value of a header line in the message's header block. */
export function headerOf(content: string, name: string): string | null {
  const m = new RegExp(`^${name}[ \\t]*:[ \\t]*(.*)$`, 'im').exec(headBlock(content));
  return m?.[1]?.trim() || null;
}

const addresses = (v: string | null): string[] => (v ? (v.match(EMAIL) ?? []).map((a) => a.toLowerCase()) : []);
const messageIds = (v: string | null): string[] => (v ? [...v.matchAll(MSG_ID)].map((m) => m[1]!) : []);

/** Sender and all participants (From, To, Cc, Reply-To) of a mail message. */
export function mailParticipants(content: string): { from: string | null; participants: string[] } {
  const from = addresses(headerOf(content, 'from'))[0] ?? null;
  const all = new Set<string>(from ? [from] : []);
  for (const h of ['to', 'cc', 'reply-to']) for (const a of addresses(headerOf(content, h))) all.add(a);
  return { from, participants: [...all].sort() };
}

/** The thread root a reply points at: the first References id, else its In-Reply-To. */
export function threadRootOf(content: string): string | null {
  return messageIds(headerOf(content, 'references'))[0] ?? messageIds(headerOf(content, 'in-reply-to'))[0] ?? null;
}

/** A message's own Message-ID (IMAP external ids `msgid:<...>`, `mid:` URIs, or the header). */
export function ownMessageId(row: ContextRow): string | null {
  const ext = row.external_id?.startsWith('msgid:') ? messageIds(row.external_id.slice(6))[0] : undefined;
  if (ext) return ext;
  for (const u of row.uris) {
    if (/^mid:/i.test(u)) {
      const id = decodeSafe(u.slice(4)).replace(/^<|>$/g, '');
      if (id) return id;
    }
  }
  return messageIds(headerOf(row.content, 'message-id'))[0] ?? null;
}

/**
 * Default conversation grouping: calendar apps and calendar URIs are events; thread URIs
 * (`thread_ts=`, `/threads/<id>`) group chat and forum messages. Mail groups by a real thread id
 * when there is one (a Thread-Id header, or the root Message-ID from References/In-Reply-To),
 * otherwise heuristically by normalised subject (split by sender and time, see
 * `SubjectGrouping`); placeholder subjects and anything else are their own conversation.
 */
export const defaultConversationKey: ConversationKeyFn = (row, kctx) => {
  const scope = `${row.app_id}|${row.connection_id ?? ''}`;
  if (CALENDAR_APP.test(row.app_id) || row.uris.some((u) => CALENDAR_URI.test(u))) {
    return { kind: 'calendar_event', key: `${scope}|e:${row.external_id ?? row.id}` };
  }
  for (const u of row.uris) {
    const m = THREAD_PARAM.exec(u) ?? THREAD_PATH.exec(u);
    if (m?.[1]) return { kind: 'context_thread', key: `${scope}|t:${decodeSafe(m[1])}` };
  }
  if (MAIL_APP.test(row.app_id)) {
    const threadId = headerOf(row.content, 'thread-id') ?? headerOf(row.content, 'x-gm-thrid');
    if (threadId) return { kind: 'context_thread', key: `${scope}|t:${threadId}` };
    const root = threadRootOf(row.content);
    if (root) return { kind: 'context_thread', key: `${scope}|m:${root}` };
    const own = ownMessageId(row);
    if (own && kctx?.threadRoots.has(own)) return { kind: 'context_thread', key: `${scope}|m:${own}` };
    const subj = subjectOf(row.content);
    const norm = subj ? normalizeSubject(subj) : '';
    if (!PLACEHOLDER_SUBJECTS.has(norm)) {
      return { kind: 'context_thread', key: `${scope}|s:${norm}`, heuristic: mailParticipants(row.content) };
    }
  }
  return { kind: 'context_thread', key: `${scope}|i:${row.external_id ?? row.id}` };
};

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const shortHash = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 20);

/** Id-safe suffix: ids travel in comma lists (`GET /map/items?ids=`) and slash-joined paths. */
const safeId = (s: string): string => (/^[A-Za-z0-9._:-]{1,120}$/.test(s) ? s : shortHash(s));

/** The map item id of a memory (`collectItems` builds the same one). */
export const memoryItemId = (memoryId: string): string => `mem:${safeId(memoryId)}`;
/** The map item id of an entity (`collectItems` builds the same one). */
export const entityItemId = (entityId: string): string => `ent:${safeId(entityId)}`;

/** First meaningful line of a text (skips mail headers and markdown markers). */
export function firstLine(text: string): string | null {
  for (const raw of text.split('\n')) {
    const line = raw
      .replace(/^#+\s*/, '')
      .replace(/^\*\*(.+?)\*\*:?/, '$1')
      .trim();
    if (!line || HEADER_LINE.test(line)) continue;
    return line;
  }
  return null;
}

/** The source tag a Slack message starts with: `[Slack · team · #channel] `. */
const SLACK_TAG = /^\[Slack(?: · [^\]]*)?\]\s*/;
/** The thread note between a Slack reply's author and its text: ` (reply in thread "…" by X)`. */
const SLACK_REPLY_NOTE = / \(reply in thread "[\s\S]*?" by [^():]*\)(?=:)/;
/** A calendar connector's heading: `Calendar event: `, `Upcoming calendar event (Work): `... */
const CALENDAR_HEADING =
  /^(?:(?:upcoming|new)\s+)?calendar event(?:\s+(?:updated|cancelled))?(?:\s*\([^)]*\))?\s*:\s*/i;

/**
 * A context item's first line without the connector's framing, so titles say what the item is
 * about: `[Slack · Team · #atlas] Priya Raman (reply in thread "…" by Leo): Looks good` becomes
 * `Priya Raman: Looks good`, and `Calendar event: 1:1 with Priya` (or the CalDAV connector's
 * `Upcoming calendar event (Work): "1:1 with Priya"`) becomes `1:1 with Priya`. The full text
 * is still what gets embedded and searched.
 */
export function sourceLine(line: string): string {
  let t = line.trim();
  if (SLACK_TAG.test(t)) t = t.replace(SLACK_TAG, '').replace(SLACK_REPLY_NOTE, '');
  else if (CALENDAR_HEADING.test(t)) {
    t = t.replace(CALENDAR_HEADING, '');
    const quoted = /^"(.*)"$/.exec(t.trim());
    if (quoted?.[1]?.trim()) t = quoted[1];
  }
  return t.trim() || line.trim();
}

/**
 * Preview text of a context item: the body without mail headers or the connector framing, and
 * without a first line that only repeats the title (a calendar event's name above its details).
 */
export function previewText(content: string, title: string): string {
  const lines = bodyText(content).split('\n');
  const i = lines.findIndex((l) => l.trim() !== '');
  if (i < 0) return '';
  const lead = sourceLine(lines[i]!);
  const norm = (v: string) => v.replace(/\s+/g, ' ').trim().toLowerCase();
  if (norm(lead) === norm(title)) lines.splice(i, 1);
  else lines[i] = lead;
  return lines.join('\n').trim();
}

/** Strip RFC-style mail headers only from the leading header block, keeping body lines intact. */
export function bodyText(text: string): string {
  const i = text.search(/\n\s*\n/);
  const head = i < 0 ? text : text.slice(0, i);
  const rest = i < 0 ? '' : text.slice(i);
  const keptHead = head.split('\n').filter((l) => !HEADER_LINE.test(l.trim()));
  if (keptHead.length === 0) return rest.replace(/^\n\s*\n/, '');
  return `${keptHead.join('\n')}${rest}`;
}

function parseJsonArray(s: string | null): string[] {
  if (!s) return [];
  try {
    const v: unknown = JSON.parse(s);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Characters of a document read to build its table preview. */
const TABLE_SCAN_CHARS = 8000;
const TABLE_MIMES = /^(text\/(csv|tab-separated-values|tsv|comma-separated-values)|application\/csv)\b/i;

/** Cheap pre-check on the first 600 characters: worth reading more to build a table preview? */
function maybeTable(mime: string, filename: string | null, head: string): boolean {
  if (TABLE_MIMES.test(mime) || /\.(csv|tsv)$/i.test(filename ?? '')) return true;
  return /\|[^\n]*\|/.test(head) || /\t[^\n]*\n[^\n]*\t/.test(head);
}

function tableOf(
  stmt: { get(id: string): { text: string } | undefined } | null,
  a: { id: string; mime: string; filename: string | null },
): string | null {
  const raw = stmt?.get(a.id)?.text;
  if (!raw) return null;
  // A prefix of a longer text: drop the (possibly cut) last line.
  const text = raw.length >= TABLE_SCAN_CHARS ? raw.slice(0, Math.max(0, raw.lastIndexOf('\n'))) : raw;
  try {
    return tablePreview(text, a.mime, a.filename);
  } catch {
    return null;
  }
}

/** The message that saved a picture (the newest one naming it): what the picture is about. */
interface SavedImageContext {
  text: string;
  contextItemId: string;
}

/**
 * Image attachments named by context items (`attachment:<sha256>` uris), with the text of the
 * newest message that names each. `mimes` is every attachment's mime by id.
 */
function savedImageContext(db: SqlDb, mimes: ReadonlyMap<string, string>): Map<string, SavedImageContext> {
  const out = new Map<string, SavedImageContext>();
  for (const r of db
    .prepare<{ id: string; content: string; uris: string | null }>(
      `SELECT id, substr(content, 1, 2000) AS content, uris FROM context_items
       WHERE triage <> 'noise' AND uris LIKE '%attachment%'
       ORDER BY COALESCE(occurred_at, ingested_at) DESC, id`,
    )
    .iterate()) {
    for (const sha of attachmentRefs(parseJsonArray(r.uris))) {
      if (out.has(sha) || !mimes.get(sha)?.startsWith('image/')) continue;
      const text = bodyText(r.content).trim();
      if (text) out.set(sha, { text, contextItemId: r.id });
    }
  }
  return out;
}

function tableExists(db: SqlDb, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name);
}

/** Embedded chunk ids per owner, most recent first (capped per owner): key `${owner_type}:${owner_id}`. */
function chunkIndex(db: SqlDb, types: readonly ChunkOwnerType[], cap: number): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const stmt = db.prepare<{ id: number; owner_type: string; owner_id: string }>(
    'SELECT id, owner_type, owner_id FROM chunks WHERE owner_type = ? AND embedded = 1 ORDER BY id DESC',
  );
  for (const t of types) {
    for (const r of stmt.iterate(t)) {
      const k = `${r.owner_type}:${r.owner_id}`;
      const list = out.get(k);
      if (list) {
        if (list.length < cap) list.push(r.id);
      } else {
        out.set(k, [r.id]);
      }
    }
  }
  return out;
}

function signature(parts: readonly unknown[]): string {
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex');
}

export interface CollectOptions {
  conversationKey?: ConversationKeyFn;
  maxChunksPerItem?: number;
  subjectGrouping?: SubjectGrouping;
}

interface Segment {
  key: string;
  start: number;
  last: number;
  count: number;
  participants: Set<string>;
}

/** Collect every map item from the source tables, ordered by id. */
export function collectItems(db: SqlDb, o: CollectOptions = {}): ItemSource[] {
  const cap = o.maxChunksPerItem ?? 64;
  const convKey = o.conversationKey ?? defaultConversationKey;
  const chunks = chunkIndex(db, ['document', 'attachment', 'caption', 'context_item', 'memory', 'entity'], cap);
  const chunksOf = (owners: readonly ItemOwner[]): number[] => {
    const ids: number[] = [];
    for (const ow of owners) ids.push(...(chunks.get(`${ow.type}:${ow.id}`) ?? []));
    return ids.sort((a, b) => b - a).slice(0, cap);
  };
  const out: ItemSource[] = [];
  const push = (it: Omit<ItemSource, 'chunkIds' | 'sig'> & { chunkIds?: number[] }) => {
    const chunkIds = it.chunkIds ?? chunksOf(it.owners);
    if (chunkIds.length === 0 && !it.fallbackText?.trim()) return;
    out.push({
      ...it,
      chunkIds,
      sig: signature([it.item_type, it.title, chunkIds, chunkIds.length ? null : it.fallbackText]),
    });
  };

  // --- attachments: documents, images, videos, other files ----------------------------------
  const thumbs = new Set(
    db
      .prepare<{ thumb_id: string }>('SELECT DISTINCT thumb_id FROM attachments WHERE thumb_id IS NOT NULL')
      .all()
      .map((r) => r.thumb_id),
  );
  const attachments = db
    .prepare<{
      id: string;
      mime: string;
      filename: string | null;
      caption: string | null;
      thumb_id: string | null;
      created_at: number;
    }>('SELECT id, mime, filename, caption, thumb_id, created_at FROM attachments')
    .all();
  const attachmentMime = new Map(attachments.map((a) => [a.id, a.mime]));
  const docText = tableExists(db, 'attachment_text')
    ? db.prepare<{ text: string }>('SELECT substr(text, 1, 600) AS text FROM attachment_text WHERE attachment_id = ?')
    : null;
  const longText = tableExists(db, 'attachment_text')
    ? db.prepare<{ text: string }>(
        `SELECT substr(text, 1, ${TABLE_SCAN_CHARS}) AS text FROM attachment_text WHERE attachment_id = ?`,
      )
    : null;
  // Pictures apps saved with a message: the message text describes them (and finds them).
  const savedFrom = savedImageContext(db, attachmentMime);
  for (const a of attachments) {
    if (thumbs.has(a.id)) continue;
    const owners: ItemOwner[] = [
      { type: 'document', id: a.id },
      { type: 'attachment', id: a.id },
      { type: 'caption', id: a.id },
    ].filter((ow) => chunks.has(`${ow.type}:${ow.id}`)) as ItemOwner[];
    const isImage = a.mime.startsWith('image/');
    const isVideo = a.mime.startsWith('video/');
    const isDoc = !isImage && !isVideo && (chunks.has(`document:${a.id}`) || !!docText?.get(a.id));
    const text = isDoc ? (docText?.get(a.id)?.text ?? null) : null;
    const table = isDoc && text && maybeTable(a.mime, a.filename, text) ? tableOf(longText, a) : null;
    const context = isImage ? (savedFrom.get(a.id) ?? null) : null;
    const title =
      a.filename?.trim() ||
      (a.caption ? truncate(a.caption.split(/[.\n]/)[0] ?? a.caption, 80) : null) ||
      (text ? firstLine(text) : null) ||
      (context ? firstLine(context.text) : null) ||
      (isImage ? 'Image' : isVideo ? 'Video' : 'Attachment');
    const preview = table ?? a.caption ?? text ?? context?.text ?? null;
    push({
      id: `att:${safeId(a.id)}`,
      item_type: isImage ? 'image' : isVideo ? 'video' : table ? 'table' : isDoc ? 'document' : 'attachment',
      item_id: a.id,
      title: truncate(title, 120),
      preview: preview === null ? null : table ? table : truncate(preview, 280),
      thumb_id: a.thumb_id ?? (isImage ? a.id : null),
      occurred_at: a.created_at,
      owners: owners.length
        ? owners
        : [{ type: isImage || isVideo ? 'caption' : isDoc ? 'document' : 'attachment', id: a.id }],
      // Without a caption, text or a message around it there is nothing meaningful to embed yet
      // (captioning is queued).
      fallbackText:
        a.caption || text || context
          ? [a.filename, a.caption, text, context ? truncate(context.text, 1200) : null].filter(Boolean).join('\n')
          : null,
    });
  }

  // --- context items: conversations and calendar events -------------------------------------
  const groups = new Map<string, { kind: ConversationKey['kind']; rows: ContextRow[] }>();
  const ctxRows = db.prepare<{
    id: string;
    app_id: string;
    connection_id: string | null;
    external_id: string | null;
    content: string;
    uris: string | null;
    occurred_at: number | null;
    ingested_at: number;
  }>(
    `SELECT id, app_id, connection_id, external_id, substr(content, 1, 2000) AS content, uris, occurred_at, ingested_at
     FROM context_items WHERE triage <> 'noise' ORDER BY COALESCE(occurred_at, ingested_at), id`,
  );
  const rows: ContextRow[] = [];
  const threadRoots = new Set<string>();
  for (const r of ctxRows.iterate()) {
    const row: ContextRow = { ...r, uris: parseJsonArray(r.uris) };
    rows.push(row);
    const root = threadRootOf(row.content);
    if (root) threadRoots.add(root);
  }
  const sg = o.subjectGrouping ?? DEFAULT_SUBJECT_GROUPING;
  const segments = new Map<string, Segment[]>();
  const add = (kind: ConversationKey['kind'], key: string, row: ContextRow) => {
    const g = groups.get(`${kind}|${key}`);
    if (g) g.rows.push(row);
    else groups.set(`${kind}|${key}`, { kind, rows: [row] });
  };
  for (const row of rows) {
    const k = convKey(row, { threadRoots });
    if (!k.heuristic) {
      add(k.kind, k.key, row);
      continue;
    }
    // Heuristic key: join the latest open conversation the sender takes part in, else start one.
    const t = row.occurred_at ?? row.ingested_at;
    const { from, participants } = k.heuristic;
    const list = segments.get(`${k.kind}|${k.key}`) ?? [];
    let seg: Segment | undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i]!;
      if (t - s.last > sg.maxGapMs || t - s.start > sg.maxSpanMs || s.count >= sg.maxMembers) continue;
      if (from ? s.participants.has(from) : s.participants.size === 0) {
        seg = s;
        break;
      }
    }
    if (!seg) {
      seg = { key: `${k.key}|@${row.id}`, start: t, last: t, count: 0, participants: new Set() };
      list.push(seg);
      segments.set(`${k.kind}|${k.key}`, list);
    }
    seg.last = Math.max(seg.last, t);
    seg.count++;
    for (const p of participants) seg.participants.add(p);
    add(k.kind, seg.key, row);
  }
  for (const [gk, g] of groups) {
    const first = g.rows[0]!;
    const last = g.rows[g.rows.length - 1]!;
    const key = gk.slice(g.kind.length + 1);
    const subject = subjectOf(first.content);
    const head = firstLine(first.content);
    const title = subject ?? (head ? sourceLine(head) : null) ?? first.app_id;
    const rawTitle = subject ?? head ?? first.app_id;
    const owners: ItemOwner[] = g.rows.map((r) => ({ type: 'context_item', id: r.id }));
    const latestBody = truncate(previewText(last.content, title), 280);
    // A picture saved with the conversation (newest first) is its thumbnail.
    let thumb: string | null = null;
    for (let i = g.rows.length - 1; i >= 0 && !thumb; i--) {
      thumb = attachmentRefs(g.rows[i]!.uris).find((sha) => attachmentMime.get(sha)?.startsWith('image/')) ?? null;
    }
    push({
      id: `${g.kind === 'calendar_event' ? 'cal' : 'ctx'}:${shortHash(key)}`,
      item_type: g.kind,
      item_id: key,
      title: truncate(title, 120),
      ...(rawTitle !== title ? { labelTitle: truncate(rawTitle, 120) } : {}),
      preview: latestBody || null,
      thumb_id: thumb,
      occurred_at: g.kind === 'calendar_event' ? (last.occurred_at ?? last.ingested_at) : maxTime(g.rows),
      owners,
      fallbackText: [subject, ...g.rows.slice(-8).map((r) => truncate(bodyText(r.content), 600))]
        .filter(Boolean)
        .join('\n'),
    });
  }

  // --- memories (current versions only) ------------------------------------------------------
  for (const m of db
    .prepare<{ id: string; text: string; created_at: number }>(
      'SELECT id, text, created_at FROM memories WHERE retired_at IS NULL AND superseded_by IS NULL',
    )
    .iterate()) {
    push({
      id: memoryItemId(m.id),
      item_type: 'memory',
      item_id: m.id,
      title: truncate(m.text, 80),
      // A short memory is all title: repeating it as the preview says nothing new.
      preview: truncate(m.text, 80) === truncate(m.text, 280) ? null : truncate(m.text, 280),
      thumb_id: null,
      occurred_at: m.created_at,
      owners: [{ type: 'memory', id: m.id }],
      fallbackText: m.text,
    });
  }

  // --- entities: people, projects, others ----------------------------------------------------
  for (const e of db
    .prepare<{
      id: string;
      kind: string;
      name: string;
      summary: string | null;
      avatar_attachment_id: string | null;
      updated_at: number;
    }>('SELECT id, kind, name, summary, avatar_attachment_id, updated_at FROM entities')
    .iterate()) {
    push({
      id: entityItemId(e.id),
      item_type: e.kind === 'person' ? 'person' : e.kind === 'project' ? 'project' : 'entity',
      item_id: e.id,
      title: truncate(e.name, 120),
      preview: e.summary ? truncate(e.summary, 280) : null,
      thumb_id: e.avatar_attachment_id,
      occurred_at: e.updated_at,
      owners: [{ type: 'entity', id: e.id }],
      fallbackText: [e.name, e.summary].filter(Boolean).join('\n'),
    });
  }

  // --- conversations: side/card/meeting threads ----------------------------------------------
  const threadChunks = new Map<number, { chunks: number[]; nodes: Set<number> }>();
  for (const r of db
    .prepare<{ chunk_id: number; node_id: number; thread_id: number }>(
      `SELECT c.id AS chunk_id, n.id AS node_id, n.thread_id AS thread_id
       FROM chunks c JOIN nodes n ON n.id = CAST(c.owner_id AS INTEGER)
       WHERE c.owner_type = 'node' AND c.embedded = 1
         AND n.thread_id IN (SELECT id FROM threads WHERE kind IN ('side','card','meeting') AND hidden = 0)
       ORDER BY c.id DESC`,
    )
    .iterate()) {
    const t = threadChunks.get(r.thread_id) ?? { chunks: [], nodes: new Set<number>() };
    if (t.chunks.length < cap) {
      t.chunks.push(r.chunk_id);
      t.nodes.add(r.node_id);
    }
    threadChunks.set(r.thread_id, t);
  }
  const firstUser = db.prepare<{ content: string }>(
    "SELECT content FROM nodes WHERE thread_id = ? AND role = 'user' AND kind = 'message' ORDER BY id LIMIT 1",
  );
  for (const t of db
    .prepare<{ id: number; kind: string; title: string | null; created_at: number; updated_at: number }>(
      "SELECT id, kind, title, created_at, updated_at FROM threads WHERE kind IN ('side','card','meeting') AND hidden = 0",
    )
    .iterate()) {
    const tc = threadChunks.get(t.id);
    const opener = firstUser.get(t.id)?.content ?? null;
    if (!tc && !opener) continue;
    const title = t.title?.trim() || (opener ? firstLine(opener) : null) || `Conversation ${t.id}`;
    push({
      id: `thr:${t.id}`,
      item_type: 'conversation',
      item_id: String(t.id),
      title: truncate(title, 120),
      preview: opener ? truncate(opener, 280) : null,
      thumb_id: null,
      occurred_at: t.updated_at,
      owners: tc ? [...tc.nodes].sort((a, b) => b - a).map((id) => ({ type: 'node', id: String(id) })) : [],
      chunkIds: tc?.chunks ?? [],
      fallbackText: [t.title, opener].filter(Boolean).join('\n'),
    });
  }

  // --- conversations: Main's level-1 compaction summaries ------------------------------------
  const summaryChunks = new Map<string, number[]>();
  for (const r of db
    .prepare<{ id: number; owner_id: string }>(
      `SELECT c.id, c.owner_id FROM chunks c JOIN nodes n ON n.id = CAST(c.owner_id AS INTEGER)
       WHERE c.owner_type = 'node' AND c.embedded = 1 AND n.thread_id = 0 AND n.kind = 'summary'
       ORDER BY c.id DESC`,
    )
    .iterate()) {
    const list = summaryChunks.get(r.owner_id) ?? [];
    if (list.length < cap) list.push(r.id);
    summaryChunks.set(r.owner_id, list);
  }
  const nodeTime = db.prepare<{ created_at: number }>('SELECT created_at FROM nodes WHERE id = ?');
  for (const s of db
    .prepare<{ id: number; content: string; data: string | null; covers_to: number | null; created_at: number }>(
      "SELECT id, substr(content, 1, 4000) AS content, data, covers_to, created_at FROM nodes WHERE thread_id = 0 AND kind = 'summary'",
    )
    .iterate()) {
    if (summaryLevel(s.data) > 1) continue;
    const topics = /topics?\s*[:;-]\s*(.+)/i.exec(s.content)?.[1];
    const title = topics?.trim() || firstLine(s.content) || `Conversation ${s.id}`;
    const end = s.covers_to ? (nodeTime.get(s.covers_to)?.created_at ?? s.created_at) : s.created_at;
    push({
      id: `sum:${s.id}`,
      item_type: 'conversation',
      item_id: String(s.id),
      title: truncate(title, 120),
      preview: truncate(bodyText(s.content), 280),
      thumb_id: null,
      occurred_at: end,
      owners: [{ type: 'node', id: String(s.id) }],
      chunkIds: summaryChunks.get(String(s.id)) ?? [],
      fallbackText: s.content,
    });
  }

  // --- mood boards: collages of saved images -------------------------------------------------
  if (tableExists(db, 'map_moodboards')) {
    const captionOf = new Map(attachments.map((a) => [a.id, a.caption]));
    for (const b of db
      .prepare<{
        id: string;
        title: string;
        query: string | null;
        attachment_ids: string;
        updated_at: number;
      }>('SELECT id, title, query, attachment_ids, updated_at FROM map_moodboards')
      .iterate()) {
      const images = parseJsonArray(b.attachment_ids).filter((id) => attachmentMime.get(id)?.startsWith('image/'));
      if (images.length === 0) continue;
      const owners: ItemOwner[] = images.map((id) => ({
        type: chunks.has(`caption:${id}`) ? 'caption' : 'attachment',
        id,
      }));
      push({
        id: `mb:${safeId(b.id)}`,
        item_type: 'moodboard',
        item_id: b.id,
        title: truncate(b.title, 120),
        preview: moodboardPreview(images.length, b.query),
        thumb_id: images[0]!,
        occurred_at: b.updated_at,
        owners,
        fallbackText: [b.title, b.query, ...images.map((id) => captionOf.get(id)).filter((c): c is string => !!c)]
          .filter(Boolean)
          .map((t) => truncate(t as string, 400))
          .join('\n'),
      });
    }
  }

  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Preview line of a mood board item. */
export function moodboardPreview(images: number, query: string | null): string {
  const head = `Mood board · ${images} image${images === 1 ? '' : 's'}`;
  return query?.trim() ? `${head} · ${truncate(query, 200)}` : head;
}

/** Map item id of a mood board. */
export const moodboardItemId = (boardId: string): string => `mb:${safeId(boardId)}`;

/** Whether a Map item id is a mood board (a whole collage of images, never filed as one item). */
export const isMoodboardItemId = (id: string): boolean => id.startsWith('mb:');

function summaryLevel(data: string | null): number {
  if (!data) return 1;
  try {
    const v = JSON.parse(data) as { level?: unknown };
    return typeof v.level === 'number' ? v.level : 1;
  } catch {
    return 1;
  }
}

function maxTime(rows: readonly ContextRow[]): number {
  let t = 0;
  for (const r of rows) t = Math.max(t, r.occurred_at ?? r.ingested_at);
  return t;
}

/** A stored embedding from the previous build. */
export interface StoredVector {
  sig: string | null;
  embedding: Float32Array | null;
}

/**
 * Resolve each item's vector: the stored one while the signature is unchanged, else the mean of
 * its chunk vectors, else an embedding of its fallback text (batched). Items that end up without
 * a vector are left out of the map until their chunks are embedded.
 */
export async function resolveVectors(
  db: SqlDb,
  embed: EmbedEngine,
  log: Logger,
  items: readonly ItemSource[],
  stored: ReadonlyMap<string, StoredVector>,
  o: { batchSize?: number; signal?: AbortSignal } = {},
): Promise<Map<string, Float32Array>> {
  const out = new Map<string, Float32Array>();
  const vecStmt = db.prepare<{ embedding: Uint8Array }>('SELECT embedding FROM chunks_vec WHERE rowid = ?');
  const pending: ItemSource[] = [];
  for (const it of items) {
    const s = stored.get(it.id);
    if (s?.embedding && s.sig === it.sig && s.embedding.length === MAP_DIM && isFiniteVec(s.embedding, 0, MAP_DIM)) {
      const unit = meanUnit([s.embedding], MAP_DIM);
      if (unit) {
        out.set(it.id, unit);
        continue;
      }
    }
    if (it.chunkIds.length) {
      const vecs: Float32Array[] = [];
      for (const cid of it.chunkIds) {
        const v = blobToVec(vecStmt.get(cid)?.embedding);
        if (v && v.length === MAP_DIM) vecs.push(v);
      }
      const mean = meanUnit(vecs, MAP_DIM);
      if (mean) {
        out.set(it.id, mean);
        continue;
      }
    }
    if (it.fallbackText?.trim()) pending.push(it);
  }
  const batch = o.batchSize ?? 64;
  for (let i = 0; i < pending.length; i += batch) {
    if (o.signal?.aborted) break;
    const slice = pending.slice(i, i + batch);
    try {
      const vecs = await embed.embed(
        slice.map((it) => truncate(it.fallbackText ?? it.title, 4000)),
        'doc',
      );
      slice.forEach((it, j) => {
        const v = vecs[j];
        if (!v || v.length !== MAP_DIM) return;
        const unit = meanUnit([v], MAP_DIM);
        if (unit) out.set(it.id, unit);
      });
    } catch (err) {
      log.warn('map: embedding item text failed; items stay off the map until their chunks are embedded', {
        items: slice.length,
        err: errorMessage(err),
      });
    }
  }
  return out;
}
