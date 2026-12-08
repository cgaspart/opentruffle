import type { ConnectionCtx, ContextItemDraft, ContextPriority, ContextSink, CycleResult } from '@opentruffle/shared';
import { SlackAuthError, type SlackAuthTest, type SlackConversation, type SlackMessage } from './client.js';
import {
  conversationName,
  isDirect,
  messageAuthor,
  messageBody,
  msToTs,
  permalink,
  SKIP_SUBTYPES,
  truncate,
  tsCompare,
  tsMax,
  tsToMs,
} from './format.js';
import { type SlackRuntimeOptions, SlackWorkspace } from './workspace.js';

export interface SlackCycleOptions extends SlackRuntimeOptions {
  /** Wall clock (Unix ms); injectable for tests. */
  now?: () => number;
  /** How far back a conversation seen for the first time is read (default 2 days). */
  backfillDays?: number;
  /** Web API call budget per cycle; conversations not reached are read next cycle (default 150). */
  maxCallsPerCycle?: number;
  /** `conversations.history` pages (200 messages each) per conversation per cycle (default 3). */
  maxPagesPerConversation?: number;
  /** Threads the user took part in are re-checked for new replies for this long (default 7 days). */
  threadTtlDays?: number;
  maxTrackedThreads?: number;
}

const DAY_MS = 86_400_000;
/** DMs with a message in this window are read every cycle (others rotate with channels). */
const HOT_DM_MS = 14 * DAY_MS;
const MAX_ITEM_CHARS = 4000;

/** Persisted per-connection cursor (JSON in `connections.cursor`). */
export interface SlackCursorState {
  v: 1;
  team?: string;
  user?: string;
  /** Newest ts read per conversation. */
  conv: Record<string, string>;
  /** `<channel>:<thread_ts>` → newest reply ts read, and when the thread last saw activity (ms). */
  threads: Record<string, { latest: string; touched: number }>;
  /** Unix ms of the newest message seen per conversation (decides which DMs are read every cycle). */
  last: Record<string, number>;
  /** Rotation offset over channels and dormant DMs so a tight call budget still reaches all of them. */
  rr: number;
}

export function parseSlackCursor(raw: string | undefined): SlackCursorState {
  const fresh: SlackCursorState = { v: 1, conv: {}, threads: {}, last: {}, rr: 0 };
  if (!raw) return fresh;
  try {
    const v = JSON.parse(raw) as Partial<SlackCursorState>;
    if (v?.v !== 1 || typeof v.conv !== 'object' || v.conv === null) return fresh;
    return {
      v: 1,
      ...(typeof v.team === 'string' ? { team: v.team } : {}),
      ...(typeof v.user === 'string' ? { user: v.user } : {}),
      conv: { ...v.conv },
      threads: typeof v.threads === 'object' && v.threads !== null ? { ...v.threads } : {},
      last: typeof v.last === 'object' && v.last !== null ? { ...v.last } : {},
      rr: Number.isInteger(v.rr) && (v.rr ?? 0) >= 0 ? (v.rr as number) : 0,
    };
  } catch {
    return fresh;
  }
}

/** Optional `channels` setting: comma/space separated channel names or ids. Empty → every channel. */
export function parseChannelFilter(raw: string | undefined): Set<string> | null {
  const parts = (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean);
  return parts.length ? new Set(parts) : null;
}

const mentions = (m: SlackMessage, user: string) =>
  (m.text ?? '').includes(`<@${user}>`) || (m.text ?? '').includes(`<@${user}|`);
const broadcasts = (m: SlackMessage) => /<!(here|channel|everyone)(\|[^>]*)?>/.test(m.text ?? '');

export function slackPriority(
  conv: SlackConversation,
  m: SlackMessage,
  me: string,
  o: { inMyThread?: boolean } = {},
): ContextPriority {
  if (m.user === me) return 'low';
  if (conv.is_im || mentions(m, me)) return 'high';
  if (conv.is_mpim || o.inMyThread || broadcasts(m)) return 'normal';
  return 'low';
}

const involves = (m: SlackMessage, me: string) =>
  m.user === me || mentions(m, me) || Boolean(m.reply_users?.includes(me));

/** One background cycle: new messages (and thread replies) since the cursor → context items. */
export async function slackCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: SlackCycleOptions = {},
): Promise<CycleResult> {
  const now = (o.now ?? Date.now)();
  const state = parseSlackCursor(conn.cursor.get());
  const budget = o.maxCallsPerCycle ?? 150;
  const maxPages = o.maxPagesPerConversation ?? 3;
  const backfill = msToTs(now - (o.backfillDays ?? 2) * DAY_MS);
  const ttl = (o.threadTtlDays ?? 7) * DAY_MS;
  let items = 0;

  const save = () => conn.cursor.set(JSON.stringify(state));

  try {
    const ws = await SlackWorkspace.open(conn, o);
    const auth = await ws.auth(signal);
    if ((state.team && state.team !== auth.team_id) || (state.user && state.user !== auth.user_id)) {
      conn.log.info('slack token now belongs to a different user or workspace; restarting from a fresh cursor');
      state.conv = {};
      state.threads = {};
      state.last = {};
      state.rr = 0;
    }
    state.team = auth.team_id;
    state.user = auth.user_id;
    const me = auth.user_id;

    const filter = parseChannelFilter(await conn.secret('channels'));
    const all = await ws.conversations(signal);
    const direct = all.filter(isDirect);
    let channels = all.filter((c) => !isDirect(c) && c.is_member !== false && !c.is_archived);
    if (filter)
      channels = channels.filter((c) => filter.has(c.id.toLowerCase()) || filter.has((c.name ?? '').toLowerCase()));
    // DMs with recent traffic are read every cycle; dormant DMs and channels share a rotation
    // so a large workspace stays inside the call budget.
    const hot = direct.filter((c) => now - (state.last[c.id] ?? 0) < HOT_DM_MS);
    const rotating = [...direct.filter((c) => !hot.includes(c)), ...channels];
    const start = rotating.length ? state.rr % rotating.length : 0;
    const ordered = [...hot, ...rotating.slice(start), ...rotating.slice(0, start)];
    const seenThreads = new Set<string>();
    let rotated = 0;
    let deferred = 0;

    const submit = async (
      conv: SlackConversation,
      m: SlackMessage,
      parent?: SlackMessage,
      inMyThread = false,
    ): Promise<void> => {
      const item = toContextItem(conn, auth, conv, m, ws, me, parent, inMyThread);
      if (!item) return;
      await sink.submit(item);
      items++;
    };

    const ingestReplies = async (
      conv: SlackConversation,
      parent: SlackMessage,
      since: string,
    ): Promise<{ newest: string; involved: boolean }> => {
      const res = await ws.client.call<{ messages: SlackMessage[] }>(
        'conversations.replies',
        { channel: conv.id, ts: parent.ts, oldest: since, limit: 200 },
        signal,
      );
      const replies = (res.messages ?? [])
        .filter((m) => m.ts !== parent.ts && tsCompare(m.ts, since) > 0)
        .filter((m) => !m.subtype || !SKIP_SUBTYPES.has(m.subtype))
        .sort((a, b) => tsCompare(a.ts, b.ts));
      await ws.dir.prime(replies, signal);
      const involved = involves(parent, me) || replies.some((r) => involves(r, me));
      for (const r of replies) await submit(conv, r, parent, involved);
      let newest = since;
      for (const m of res.messages ?? []) newest = tsMax(newest, m.ts);
      return { newest, involved };
    };

    for (let i = 0; i < ordered.length; i++) {
      const conv = ordered[i]!;
      if (signal.aborted) break;
      if (ws.client.calls >= budget) {
        deferred = ordered.length - i;
        break;
      }
      const oldest = state.conv[conv.id] ?? backfill;
      let history: SlackMessage[];
      try {
        history = await readHistory(ws, conv, oldest, maxPages, signal, conn);
      } catch (err) {
        if (err instanceof SlackAuthError || signal.aborted) throw err;
        conn.log.warn('slack: skipping conversation', { channel: conv.id, error: String(err) });
        if (i >= hot.length) rotated++;
        continue;
      }
      let newest = oldest;
      for (const m of history) newest = tsMax(newest, m.ts);
      const visible = history.filter((m) => !m.subtype || !SKIP_SUBTYPES.has(m.subtype));
      if (visible.length && conv.is_im && conv.user) await ws.dir.user(conv.user, signal);
      await ws.dir.prime(visible, signal);
      const parents = new Set(visible.filter((m) => m.reply_count).map((m) => m.ts));
      for (const m of visible) {
        // Broadcast thread replies whose parent is in range are ingested with their thread below.
        if (m.thread_ts && m.thread_ts !== m.ts && parents.has(m.thread_ts)) continue;
        await submit(conv, m);
      }
      // Threads whose parent is in range and that have replies newer than what we read.
      let complete = true;
      for (const parent of visible) {
        if (!parent.reply_count || !parent.latest_reply) continue;
        const key = `${conv.id}:${parent.ts}`;
        seenThreads.add(key);
        const since = state.threads[key]?.latest ?? oldest;
        if (tsCompare(parent.latest_reply, since) <= 0) continue;
        if (ws.client.calls >= budget) {
          complete = false;
          break;
        }
        const latest = await ingestReplies(conv, parent, since);
        const mine = involves(parent, me) || latest.involved || Boolean(state.threads[key]);
        if (mine) state.threads[key] = { latest: tsMax(since, latest.newest), touched: now };
      }
      if (!complete) {
        // Out of budget mid-conversation: keep its cursor so the next cycle re-reads it
        // (context items are deduplicated by external_id).
        deferred = ordered.length - i;
        save();
        break;
      }
      state.conv[conv.id] = newest;
      if (history.length) state.last[conv.id] = Math.max(state.last[conv.id] ?? 0, tsToMs(newest));
      if (i >= hot.length) rotated++;
      save();
    }
    if (rotating.length) state.rr = (start + rotated) % rotating.length;

    // Threads the user took part in whose parent is older than the history window.
    const tracked = Object.entries(state.threads).sort((a, b) => b[1].touched - a[1].touched);
    for (const [key, t] of tracked) {
      if (now - t.touched > ttl) {
        delete state.threads[key];
        continue;
      }
      if (seenThreads.has(key) || signal.aborted || ws.client.calls >= budget) continue;
      const [channelId, threadTs] = key.split(':') as [string, string];
      const conv = all.find((c) => c.id === channelId);
      if (!conv) {
        delete state.threads[key];
        continue;
      }
      try {
        const res = await ws.client.call<{ messages: SlackMessage[] }>(
          'conversations.replies',
          { channel: channelId, ts: threadTs, oldest: t.latest, limit: 200 },
          signal,
        );
        const msgs = res.messages ?? [];
        const parent = msgs.find((m) => m.ts === threadTs);
        const fresh = msgs
          .filter((m) => m.ts !== threadTs && tsCompare(m.ts, t.latest) > 0)
          .filter((m) => !m.subtype || !SKIP_SUBTYPES.has(m.subtype))
          .sort((a, b) => tsCompare(a.ts, b.ts));
        if (fresh.length && conv.is_im && conv.user) await ws.dir.user(conv.user, signal);
        await ws.dir.prime(parent ? [parent, ...fresh] : fresh, signal);
        for (const m of fresh) await submit(conv, m, parent, true);
        let newest = t.latest;
        for (const m of msgs) newest = tsMax(newest, m.ts);
        state.threads[key] = { latest: newest, touched: fresh.length ? now : t.touched };
      } catch (err) {
        if (err instanceof SlackAuthError || signal.aborted) throw err;
        conn.log.debug('slack: dropping tracked thread', { thread: key, error: String(err) });
        delete state.threads[key];
      }
    }
    const extra = Object.entries(state.threads).sort((a, b) => b[1].touched - a[1].touched);
    for (const [key] of extra.slice(o.maxTrackedThreads ?? 50)) delete state.threads[key];

    if (deferred) conn.log.info('slack: call budget reached; continuing next cycle', { deferred });
    if (signal.aborted) return { items, error: 'cycle aborted', cursor: JSON.stringify(state) };
    return { items, cursor: JSON.stringify(state) };
  } catch (err) {
    const cursor = state.team ? JSON.stringify(state) : undefined;
    if (err instanceof SlackAuthError) {
      return {
        items,
        auth_failure: true,
        error: `Slack rejected the token (${err.code})`,
        ...(cursor ? { cursor } : {}),
      };
    }
    if (signal.aborted) return { items, error: 'cycle aborted', ...(cursor ? { cursor } : {}) };
    conn.log.warn('slack cycle failed', { error: String(err) });
    return { items, error: (err as Error).message ?? String(err), ...(cursor ? { cursor } : {}) };
  }
}

async function readHistory(
  ws: SlackWorkspace,
  conv: SlackConversation,
  oldest: string,
  maxPages: number,
  signal: AbortSignal,
  conn: ConnectionCtx,
): Promise<SlackMessage[]> {
  const out: SlackMessage[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await ws.client.call<{ messages: SlackMessage[]; has_more?: boolean }>(
      'conversations.history',
      { channel: conv.id, oldest, inclusive: false, limit: 200, cursor },
      signal,
    );
    out.push(...(res.messages ?? []).filter((m) => tsCompare(m.ts, oldest) > 0));
    cursor = res.response_metadata?.next_cursor || undefined;
    if (!res.has_more || !cursor) return out.sort((a, b) => tsCompare(a.ts, b.ts));
  }
  conn.log.info('slack: busy conversation; older unread messages were skipped', { channel: conv.id });
  return out.sort((a, b) => tsCompare(a.ts, b.ts));
}

function toContextItem(
  conn: ConnectionCtx,
  auth: SlackAuthTest,
  conv: SlackConversation,
  m: SlackMessage,
  ws: SlackWorkspace,
  me: string,
  parent: SlackMessage | undefined,
  inMyThread: boolean,
): ContextItemDraft | null {
  const body = messageBody(m, ws.dir).trim();
  if (!body) return null;
  const where = conversationName(conv, ws.dir);
  const thread = parent
    ? ` (reply in thread "${truncate(messageBody(parent, ws.dir).replace(/\s+/g, ' '), 80)}" by ${messageAuthor(parent, ws.dir)})`
    : '';
  return {
    app_id: conn.appId,
    connection_id: conn.connectionId,
    external_id: `${auth.team_id}:${conv.id}:${m.ts}`,
    content: `[Slack · ${auth.team} · ${where}] ${messageAuthor(m, ws.dir)}${thread}: ${truncate(body, MAX_ITEM_CHARS)}`,
    uris: [permalink(auth, conv.id, m.ts, m.thread_ts ?? parent?.ts)],
    priority: slackPriority(conv, m, me, { inMyThread }),
    occurred_at: tsToMs(m.ts),
  };
}
