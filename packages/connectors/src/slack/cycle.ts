import type { ConnectionCtx, ContextItemDraft, ContextPriority, ContextSink, CycleResult } from '@opentruffle/shared';
import {
  SlackApiError,
  SlackAuthError,
  type SlackAuthTest,
  type SlackConversation,
  type SlackMessage,
} from './client.js';
import {
  conversationName,
  isDirect,
  messageAuthor,
  messageBody,
  msToTs,
  permalink,
  SKIP_SUBTYPES,
  type SlackUserCache,
  sharedSlackUserCache,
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
  /** Threads the user takes part in are re-checked for new replies for this long (default 7 days). */
  threadTtlDays?: number;
  /** Other threads (channel threads the user is not in) are followed for this long (default 2 days). */
  otherThreadTtlDays?: number;
  /** Threads remembered at most (the user's own threads are kept first; default 200). */
  maxTrackedThreads?: number;
  /** `conversations.replies` calls one conversation may use while its history is read (default 10). */
  maxThreadFetchesPerConversation?: number;
  /** Tracked threads re-checked per cycle at most (default 40). */
  maxThreadChecksPerCycle?: number;
  /** User directory kept across cycles (default: a process-wide cache). */
  userCache?: SlackUserCache;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** DMs with a message in this window are read every cycle (others rotate with channels). */
const HOT_DM_MS = 14 * DAY_MS;
const MAX_ITEM_CHARS = 4000;
/** Search hits this much older than the newest hit already handled are looked at again (indexing lag). */
const SEARCH_GRACE_MS = 15 * 60_000;
const SEARCH_COUNT = 50;

/** Per-thread progress: newest reply ts read, last activity (ms), last check (ms), user involvement. */
export interface SlackThreadState {
  latest: string;
  touched: number;
  checked?: number;
  mine: boolean;
}

/** Persisted per-connection cursor (JSON in `connections.cursor`). */
export interface SlackCursorState {
  v: 1;
  team?: string;
  user?: string;
  /** Newest ts read per conversation. */
  conv: Record<string, string>;
  /** Followed threads by `<channel>:<thread_ts>`. */
  threads: Record<string, SlackThreadState>;
  /** Unix ms of the newest message seen per conversation (decides which DMs are read every cycle). */
  last: Record<string, number>;
  /** Rotation offset over channels and dormant DMs so a tight call budget still reaches all of them. */
  rr: number;
  /** Newest search hit (mentions / the user's thread replies) already handled. */
  search?: string;
}

const TS_RE = /^\d+\.\d+$/;

function parseThreads(raw: unknown): Record<string, SlackThreadState> {
  const out: Record<string, SlackThreadState> = {};
  if (typeof raw !== 'object' || raw === null) return out;
  for (const [key, t] of Object.entries(raw as Record<string, Partial<SlackThreadState>>)) {
    if (!t || typeof t.latest !== 'string' || !TS_RE.test(t.latest) || typeof t.touched !== 'number') continue;
    out[key] = {
      latest: t.latest,
      touched: t.touched,
      ...(typeof t.checked === 'number' ? { checked: t.checked } : {}),
      // Entries written before `mine` existed were only ever the user's own threads.
      mine: t.mine !== false,
    };
  }
  return out;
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
      threads: parseThreads(v.threads),
      last: typeof v.last === 'object' && v.last !== null ? { ...v.last } : {},
      rr: Number.isInteger(v.rr) && (v.rr ?? 0) >= 0 ? (v.rr as number) : 0,
      ...(typeof v.search === 'string' && TS_RE.test(v.search) ? { search: v.search } : {}),
    };
  } catch {
    return fresh;
  }
}

/**
 * Follow a thread from now on (used by the send tool after posting, so replies to what the user
 * sent are picked up). Merges with the stored cursor; a running cycle merges it again on save.
 */
export function rememberSlackThread(conn: ConnectionCtx, channelId: string, threadTs: string, sentTs: string): void {
  const state = parseSlackCursor(conn.cursor.get());
  const key = `${channelId}:${threadTs}`;
  const prev = state.threads[key];
  state.threads[key] = {
    latest: prev?.latest ?? sentTs,
    touched: Math.max(prev?.touched ?? 0, tsToMs(sentTs)),
    mine: true,
  };
  conn.cursor.set(JSON.stringify(state));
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

const visibleMsg = (m: SlackMessage) => !m.subtype || !SKIP_SUBTYPES.has(m.subtype);

/** The ts just before `ts` (Slack ts are microsecond fixed-point decimals). */
export function tsBefore(ts: string): string {
  const [s = '0', f = '0'] = ts.split('.');
  const micros = BigInt(s) * 1_000_000n + BigInt(f.padEnd(6, '0').slice(0, 6)) - 1n;
  const frac = (micros % 1_000_000n).toString().padStart(6, '0');
  return `${micros / 1_000_000n}.${frac}`;
}

/**
 * How often a followed thread is re-checked, by how long ago it last saw activity: the user's
 * threads every cycle for a day and then every 15 minutes; other threads back off sooner.
 */
function checkInterval(t: SlackThreadState, now: number): number {
  const age = now - t.touched;
  if (t.mine) return age < DAY_MS ? 0 : 15 * 60_000;
  if (age < 6 * HOUR_MS) return 0;
  return age < DAY_MS ? 15 * 60_000 : HOUR_MS;
}

type SearchMatch = SlackMessage & { channel?: { id?: string }; permalink?: string };

/** Thread ts of a search match (search results carry it in the permalink, not always as a field). */
function matchThreadTs(m: SearchMatch): string | undefined {
  if (m.thread_ts) return m.thread_ts;
  if (!m.permalink) return undefined;
  try {
    const t = new URL(m.permalink).searchParams.get('thread_ts');
    return t && TS_RE.test(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

const isFatal = (err: unknown, signal: AbortSignal) => err instanceof SlackAuthError || signal.aborted;

/**
 * One background cycle: new messages since the cursor, replies in followed threads, and mentions
 * of the user anywhere (Slack search) → context items.
 *
 * Threads: `conversations.history` returns only top-level messages, so replies are found by
 * following threads. A thread is followed when its parent is seen in a DM or group DM, was written
 * by or mentions the user, or already has replies; when the user replies in it or is mentioned in
 * it (found through `search.messages`, which also covers threads under parents older than the
 * cursor); and when the user posts in it through the send tool. Followed threads are re-checked
 * with `conversations.replies`, often while they are active and less often as they go quiet.
 */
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
  const backfillMs = now - (o.backfillDays ?? 2) * DAY_MS;
  const backfill = msToTs(backfillMs);
  const mineTtl = (o.threadTtlDays ?? 7) * DAY_MS;
  const otherTtl = (o.otherThreadTtlDays ?? 2) * DAY_MS;
  const perConvFetches = o.maxThreadFetchesPerConversation ?? 10;
  const maxChecks = o.maxThreadChecksPerCycle ?? 40;
  let items = 0;
  /** Threads removed this cycle: not merged back from the stored cursor. */
  const dropped = new Set<string>();
  /** Threads whose replies were read (or known to be unchanged) this cycle. */
  const checkedNow = new Set<string>();

  /** Merge threads the send tool recorded while this cycle ran, then serialise. */
  const serialise = (): string => {
    const stored = parseSlackCursor(conn.cursor.get());
    if ((!stored.team || stored.team === state.team) && (!stored.user || stored.user === state.user)) {
      for (const [key, t] of Object.entries(stored.threads)) {
        if (dropped.has(key)) continue;
        const mine = state.threads[key];
        if (!mine) state.threads[key] = t;
        else if (t.mine) mine.mine = true;
      }
    }
    return JSON.stringify(state);
  };
  const save = () => conn.cursor.set(serialise());
  const drop = (key: string) => {
    delete state.threads[key];
    dropped.add(key);
  };

  try {
    const ws = await SlackWorkspace.open(conn, o);
    const auth = await ws.auth(signal);
    if ((state.team && state.team !== auth.team_id) || (state.user && state.user !== auth.user_id)) {
      conn.log.info('slack token now belongs to a different user or workspace; restarting from a fresh cursor');
      state.conv = {};
      state.threads = {};
      state.last = {};
      state.rr = 0;
      delete state.search;
    }
    state.team = auth.team_id;
    state.user = auth.user_id;
    const me = auth.user_id;
    ws.dir.adopt((o.userCache ?? sharedSlackUserCache).forWorkspace(`${conn.connectionId}:${auth.team_id}`));

    const filter = parseChannelFilter(await conn.secret('channels'));
    const all = await ws.conversations(signal);
    const byId = new Map(all.map((c) => [c.id, c]));
    const direct = all.filter(isDirect);
    let channels = all.filter((c) => !isDirect(c) && c.is_member !== false && !c.is_archived);
    if (filter)
      channels = channels.filter((c) => filter.has(c.id.toLowerCase()) || filter.has((c.name ?? '').toLowerCase()));
    // DMs with recent traffic are read every cycle; dormant DMs and channels share a rotation
    // so a large workspace stays inside the call budget.
    const hot = direct.filter((c) => now - (state.last[c.id] ?? 0) < HOT_DM_MS);
    const rotating = [...direct.filter((c) => !hot.includes(c)), ...channels];
    const watched = new Set([...direct, ...channels].map((c) => c.id));
    const start = rotating.length ? state.rr % rotating.length : 0;
    const ordered = [...hot, ...rotating.slice(start), ...rotating.slice(0, start)];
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

    /** Replies of a thread newer than `since`, ingested; returns the newest ts and the parent. */
    const ingestReplies = async (
      conv: SlackConversation,
      threadTs: string,
      since: string,
      mine: boolean,
    ): Promise<{ newest: string; involved: boolean; fresh: number }> => {
      const res = await ws.client.call<{ messages: SlackMessage[] }>(
        'conversations.replies',
        { channel: conv.id, ts: threadTs, oldest: since, limit: 200 },
        signal,
      );
      const msgs = res.messages ?? [];
      const parent = msgs.find((m) => m.ts === threadTs);
      const fresh = msgs
        .filter((m) => m.ts !== threadTs && tsCompare(m.ts, since) > 0)
        .filter(visibleMsg)
        .sort((a, b) => tsCompare(a.ts, b.ts));
      if (fresh.length && conv.is_im && conv.user) await ws.dir.user(conv.user, signal);
      await ws.dir.prime(parent ? [parent, ...fresh] : fresh, signal);
      const involved =
        mine || isDirect(conv) || (parent ? involves(parent, me) : false) || fresh.some((r) => involves(r, me));
      for (const r of fresh) await submit(conv, r, parent, involved);
      let newest = since;
      for (const m of msgs) if (m.ts !== threadTs) newest = tsMax(newest, m.ts);
      return { newest, involved, fresh: fresh.length };
    };

    // -- 1. Search: mentions of the user and threads they replied in (anywhere, any age of parent).
    const hits: { kind: 'mention' | 'reply'; m: SearchMatch }[] = [];
    const searchFloor = state.search ? tsToMs(state.search) - SEARCH_GRACE_MS : backfillMs;
    const threshold = msToTs(Math.max(searchFloor, backfillMs));
    const after = new Date(Math.max(searchFloor, backfillMs) - DAY_MS).toISOString().slice(0, 10);
    for (const [kind, query] of [
      ['mention', `<@${me}> after:${after}`],
      ['reply', `from:<@${me}> is:thread after:${after}`],
    ] as const) {
      if (signal.aborted || ws.client.calls >= budget) break;
      try {
        const res = await ws.client.call<{ messages?: { matches?: SearchMatch[] } }>(
          'search.messages',
          { query, count: SEARCH_COUNT, sort: 'timestamp', sort_dir: 'desc', highlight: false },
          signal,
        );
        for (const m of res.messages?.matches ?? []) {
          if (m.ts && TS_RE.test(m.ts) && tsCompare(m.ts, threshold) > 0) hits.push({ kind, m });
        }
      } catch (err) {
        if (isFatal(err, signal)) throw err;
        const level = err instanceof SlackApiError && err.code === 'missing_scope' ? 'info' : 'warn';
        conn.log[level]('slack: search for mentions failed; continuing without it', { error: String(err) });
        break;
      }
    }

    // -- 2. Conversations: hot DMs, then the rotation, within the call budget.
    for (let i = 0; i < ordered.length; i++) {
      const conv = ordered[i]!;
      if (signal.aborted) break;
      if (ws.client.calls >= budget) {
        deferred = ordered.length - i;
        break;
      }
      const inRotation = i >= hot.length;
      try {
        const oldest = state.conv[conv.id] ?? backfill;
        const history = await readHistory(ws, conv, oldest, maxPages, signal, conn);
        let newest = oldest;
        for (const m of history) newest = tsMax(newest, m.ts);
        const visible = history.filter(visibleMsg);
        if (visible.length && conv.is_im && conv.user) await ws.dir.user(conv.user, signal);
        await ws.dir.prime(visible, signal);
        const parents = new Set(visible.filter((m) => m.reply_count).map((m) => m.ts));
        for (const m of visible) {
          // Broadcast thread replies whose parent is in range are ingested with their thread.
          if (m.thread_ts && m.thread_ts !== m.ts && parents.has(m.thread_ts)) continue;
          await submit(conv, m);
        }

        // Threads started by these messages: remember which to follow; fetch new replies now while
        // the per-conversation share of the budget lasts (the rest are checked by step 3).
        let fetches = 0;
        for (const m of visible) {
          if (m.thread_ts && m.thread_ts !== m.ts) continue;
          const key = `${conv.id}:${m.ts}`;
          const prev = state.threads[key];
          const mine = Boolean(prev?.mine) || isDirect(conv) || involves(m, me);
          if (!prev && !mine && !m.reply_count) continue;
          const since = prev?.latest ?? oldest;
          const touched = Math.max(prev?.touched ?? 0, tsToMs(m.latest_reply ?? m.ts));
          const pending = Boolean(m.reply_count && m.latest_reply && tsCompare(m.latest_reply, since) > 0);
          if (!pending) {
            state.threads[key] = { latest: tsMax(since, m.ts), touched, checked: now, mine };
            checkedNow.add(key);
            continue;
          }
          if (fetches >= perConvFetches || ws.client.calls >= budget || signal.aborted) {
            // Leave it unchecked: step 3 (this cycle or the next) reads its replies.
            state.threads[key] = { latest: since, touched, mine };
            continue;
          }
          fetches++;
          checkedNow.add(key);
          try {
            const got = await ingestReplies(conv, m.ts, since, mine);
            state.threads[key] = { latest: tsMax(since, got.newest), touched, checked: now, mine: got.involved };
          } catch (err) {
            if (isFatal(err, signal)) throw err;
            conn.log.warn('slack: could not read thread replies', { thread: key, error: String(err) });
            state.threads[key] = { latest: since, touched, checked: now, mine };
          }
        }
        state.conv[conv.id] = newest;
        if (history.length) state.last[conv.id] = Math.max(state.last[conv.id] ?? 0, tsToMs(newest));
      } catch (err) {
        if (isFatal(err, signal)) throw err;
        // Skip it (the rotation moves past it) instead of starving the conversations after it.
        conn.log.warn('slack: skipping conversation', { channel: conv.id, error: String(err) });
      }
      if (inRotation) rotated++;
      save();
    }
    if (rotating.length) state.rr = (start + rotated) % rotating.length;

    // Search hits: follow the threads they are in; mentions in conversations that are not
    // watched (channel filter) are ingested directly.
    for (const { kind, m } of hits.sort((a, b) => tsCompare(a.m.ts, b.m.ts))) {
      const conv = m.channel?.id ? byId.get(m.channel.id) : undefined;
      state.search = tsMax(state.search, m.ts);
      if (!conv) continue;
      const threadTs = matchThreadTs(m) ?? m.ts;
      const isReply = threadTs !== m.ts;
      const key = `${conv.id}:${threadTs}`;
      const prev = state.threads[key];
      if (prev) {
        prev.mine = true;
        // A newer reply than what was read: check this thread first.
        if (tsCompare(m.ts, prev.latest) > 0) delete prev.checked;
        continue;
      }
      if (kind === 'mention' && m.user === me) continue;
      // Start just before a mention reply (so it is ingested with its thread context), or after
      // the user's own reply / the top-level message.
      const latest = kind === 'mention' && isReply ? tsBefore(m.ts) : m.ts;
      state.threads[key] = { latest, touched: tsToMs(m.ts), mine: true };
      if (kind === 'mention' && !isReply && !watched.has(conv.id)) {
        await ws.dir.prime([m], signal);
        await submit(conv, m);
      }
    }
    save();

    // -- 3. Followed threads: due ones (unchecked first, then the user's, then least recently checked).
    for (const [key, t] of Object.entries(state.threads)) {
      if (now - t.touched > (t.mine ? mineTtl : otherTtl)) drop(key);
    }
    const due = Object.entries(state.threads)
      .filter(
        ([key, t]) => !checkedNow.has(key) && (t.checked === undefined || now - t.checked >= checkInterval(t, now)),
      )
      .sort(
        ([, a], [, b]) =>
          Number(a.checked !== undefined) - Number(b.checked !== undefined) ||
          Number(b.mine) - Number(a.mine) ||
          (a.checked ?? 0) - (b.checked ?? 0),
      );
    let checks = 0;
    for (const [key, t] of due) {
      if (signal.aborted || ws.client.calls >= budget || checks >= maxChecks) break;
      const sep = key.lastIndexOf(':');
      const conv = byId.get(key.slice(0, sep));
      if (!conv) {
        drop(key);
        continue;
      }
      checks++;
      try {
        const got = await ingestReplies(conv, key.slice(sep + 1), t.latest, t.mine);
        t.latest = tsMax(t.latest, got.newest);
        if (got.fresh) t.touched = Math.max(t.touched, tsToMs(got.newest));
        t.mine = got.involved;
        t.checked = now;
      } catch (err) {
        if (isFatal(err, signal)) throw err;
        if (err instanceof SlackApiError && ['thread_not_found', 'channel_not_found'].includes(err.code)) {
          conn.log.debug('slack: thread is gone; no longer following it', { thread: key });
          drop(key);
        } else {
          conn.log.warn('slack: could not check thread; retrying later', { thread: key, error: String(err) });
          t.checked = now;
        }
      }
      save();
    }

    const kept = Object.entries(state.threads).sort(
      ([, a], [, b]) => Number(b.mine) - Number(a.mine) || b.touched - a.touched,
    );
    for (const [key] of kept.slice(o.maxTrackedThreads ?? 200)) drop(key);

    if (deferred) conn.log.info('slack: call budget reached; continuing next cycle', { deferred });
    const cursor = serialise();
    if (signal.aborted) return { items, error: 'cycle aborted', cursor };
    return { items, cursor };
  } catch (err) {
    const cursor = state.team ? serialise() : undefined;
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
