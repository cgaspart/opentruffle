import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { classifyIp } from '../web/fetch.js';
import { ensureOk, HttpError, readLimited, request } from '../web/http.js';
import { clip, defineTool, READ, ToolFailure } from '../web/kit.js';
import { type FeedEntry, NotAFeedError, type ParsedFeed, parseFeed } from './parse.js';

export {
  absoluteHttpUrl,
  decodeEntities,
  discoverFeeds,
  type FeedEntry,
  type FeedFormat,
  htmlToText,
  NotAFeedError,
  type ParsedFeed,
  parseFeed,
} from './parse.js';

// ---------------------------------------------------------------------------
// RSS & Atom feeds (H11 "Morning briefing (web search, RSS and calendar)"): the user's feed
// subscriptions, as a built-in app so they are managed like any other source (Settings → Apps,
// or the Feeds row of Settings → Schedules → Morning briefing). Each connection holds one or more
// feed (or site) URLs in its `feeds` install answer.
//
// - Tools: `feeds_list` (the subscriptions) and `feeds_recent` (recent entries across them). The
//   morning briefing reads `feeds_recent` of every connection through AgentApi.callTool
//   (proactive/src/feeds.ts); its result `data` is FeedsRecentResult below.
// - Background cycle (hourly): new entries per feed become one low-priority context item (a
//   digest), so triage can surface an interesting post on Home and memory learns the user's
//   interests. ETag / Last-Modified make unchanged feeds cost one 304.
//
// Feed URLs are the user's own (a self-hosted reader on the LAN is fine), but feed servers are
// not trusted: http(s) only, and no hop of a redirect may reach this box itself (localhost,
// loopback, link-local or unspecified addresses, where the engines listen without auth, §2.2).
// ---------------------------------------------------------------------------

export const FEEDS_BUNDLE_ID = 'dev.opentruffle.feeds';
/** Bare name of the tool the morning briefing calls on every feeds connection. */
export const FEEDS_RECENT_TOOL = 'feeds_recent';
export const FEEDS_LIST_TOOL = 'feeds_list';
/** Install answer (connection scope) holding the feed URLs. */
export const FEEDS_STEP_ID = 'feeds';

export const MAX_FEEDS_PER_CONNECTION = 50;
const MAX_FEED_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_CONCURRENCY = 4;
const FEED_TIMEOUT_MS = 20_000;
/** First sync of a feed: only entries from the last day count as new. */
const FIRST_SYNC_LOOKBACK_MS = 24 * 3_600_000;
/** First sync of a feed without dates: at most this many entries count as new. */
const FIRST_SYNC_UNDATED = 5;
const DIGEST_MAX_ENTRIES = 15;
const SEEN_PER_FEED = 300;
const FEED_UA = 'opentruffle-feeds/1.0 (+https://github.com/opentruffle/opentruffle)';
const ACCEPT =
  'application/rss+xml, application/atom+xml, application/feed+json, application/rdf+xml;q=0.9, application/xml;q=0.9, text/xml;q=0.9, text/html;q=0.5, */*;q=0.3';

/** One entry as `feeds_recent` returns it (`data.items[]`). */
export interface FeedItemRecord {
  feed_url: string;
  feed_title: string;
  id: string;
  title: string;
  url?: string;
  summary?: string;
  /** Unix ms. */
  published?: number;
  author?: string;
}

export interface FeedStatus {
  url: string;
  title?: string;
  ok: boolean;
  error?: string;
  /** Entries returned from this feed. */
  items: number;
}

/** `feeds_recent` result `data`. */
export interface FeedsRecentResult {
  since: number;
  feeds: FeedStatus[];
  /** Newest first. */
  items: FeedItemRecord[];
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

/** Text-step validator: one or more http(s) URLs separated by spaces, commas or new lines. */
export const FEED_LIST_PATTERN = '^\\s*https?://[^\\s,]+(?:[\\s,]+https?://[^\\s,]+)*[\\s,]*$';

/**
 * The feed URLs of an install answer (separated by whitespace or commas). Bare hosts get https;
 * anything that is not an http(s) URL is reported in `invalid`.
 */
export function parseFeedList(raw: string | undefined | null): { feeds: string[]; invalid: string[] } {
  const feeds: string[] = [];
  const invalid: string[] = [];
  for (const token of (raw ?? '').split(/[\s,]+/)) {
    const t = token.trim();
    if (!t) continue;
    let u: URL;
    try {
      u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
    } catch {
      invalid.push(t);
      continue;
    }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) {
      invalid.push(t);
      continue;
    }
    u.hash = '';
    const s = u.toString();
    if (!feeds.includes(s)) feeds.push(s);
  }
  return { feeds: feeds.slice(0, MAX_FEEDS_PER_CONNECTION), invalid };
}

async function subscriptions(conn: ConnectionCtx): Promise<string[]> {
  const { feeds, invalid } = parseFeedList(await conn.secret(FEEDS_STEP_ID));
  if (invalid.length) conn.log.warn('ignoring feed entries that are not URLs', { invalid: invalid.slice(0, 5) });
  return feeds;
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

/** Refuse URLs that are not http(s) or that name this box (localhost, loopback, link-local). */
export function assertFeedUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolFailure(`"${raw}" is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ToolFailure(`${raw}: only http and https feeds`);
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || (isIP(host) && classifyIp(host) === 'local')) {
    throw new ToolFailure(`${host} is this box itself; feeds must come from another host`);
  }
  return u;
}

export interface FeedValidators {
  etag?: string;
  last_modified?: string;
}

export type FeedFetch =
  | { status: 'ok'; url: string; feed: ParsedFeed; validators: FeedValidators }
  | { status: 'not_modified' };

/**
 * GET a feed (following up to five checked redirects). With `validators`, a 304 resolves
 * `not_modified`. An HTML page that advertises a feed is followed to it once (autodiscovery).
 */
export async function fetchFeed(
  fetchFn: typeof fetch,
  url: string,
  o: { signal?: AbortSignal; validators?: FeedValidators; discover?: boolean } = {},
): Promise<FeedFetch> {
  let current = assertFeedUrl(url).toString();
  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    res = await request(fetchFn, current, {
      headers: {
        'user-agent': FEED_UA,
        accept: ACCEPT,
        ...(o.validators?.etag ? { 'if-none-match': o.validators.etag } : {}),
        ...(o.validators?.last_modified ? { 'if-modified-since': o.validators.last_modified } : {}),
      },
      redirect: 'manual',
      timeoutMs: FEED_TIMEOUT_MS,
      ...(o.signal ? { signal: o.signal } : {}),
    });
    if (res.status < 300 || res.status >= 400 || res.status === 304) break;
    const loc = res.headers.get('location');
    await res.body?.cancel().catch(() => undefined);
    if (!loc) throw new HttpError(res.status, `${new URL(current).host} redirected without a location`);
    if (hop >= MAX_REDIRECTS) throw new ToolFailure(`too many redirects fetching ${url}`);
    current = assertFeedUrl(new URL(loc, current).toString()).toString();
  }
  if (res.status === 304) {
    await res.body?.cancel().catch(() => undefined);
    return { status: 'not_modified' };
  }
  await ensureOk(res, new URL(current).host);
  const body = await readLimited(res, MAX_FEED_BYTES);
  const validators: FeedValidators = {};
  const etag = res.headers.get('etag');
  const lastModified = res.headers.get('last-modified');
  if (etag) validators.etag = etag;
  if (lastModified) validators.last_modified = lastModified;
  try {
    return { status: 'ok', url: current, feed: parseFeed(body.text, current), validators };
  } catch (err) {
    if (err instanceof NotAFeedError && err.discovered.length && o.discover !== false) {
      const next = await fetchFeed(fetchFn, err.discovered[0]!, {
        ...(o.signal ? { signal: o.signal } : {}),
        discover: false,
      });
      // Validators belong to the feed, not the page that pointed at it.
      return next;
    }
    if (err instanceof NotAFeedError) throw new ToolFailure(`${url}: ${err.message}`);
    throw err;
  }
}

/** Map with at most `limit` promises in flight, keeping order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const toRecord = (feedUrl: string, feed: ParsedFeed, e: FeedEntry): FeedItemRecord => ({
  feed_url: feedUrl,
  feed_title: feed.title,
  id: e.id,
  title: e.title,
  ...(e.url ? { url: e.url } : {}),
  ...(e.summary ? { summary: e.summary } : {}),
  ...(e.published !== undefined ? { published: e.published } : {}),
  ...(e.author ? { author: e.author } : {}),
});

/**
 * Recent entries of `feeds`: those published at or after `since`, newest first, at most
 * `maxPerFeed` per feed. A feed whose entries carry no dates contributes its first `maxPerFeed`.
 */
export async function recentEntries(
  fetchFn: typeof fetch,
  feeds: readonly string[],
  o: { since: number; maxPerFeed: number; signal?: AbortSignal },
): Promise<FeedsRecentResult> {
  const results = await mapLimit(feeds, FETCH_CONCURRENCY, async (url) => {
    try {
      const r = await fetchFeed(fetchFn, url, o.signal ? { signal: o.signal } : {});
      if (r.status !== 'ok') return { status: { url, ok: true, items: 0 }, items: [] as FeedItemRecord[] };
      const dated = r.feed.entries.some((e) => e.published !== undefined);
      const picked = (dated ? r.feed.entries.filter((e) => (e.published ?? 0) >= o.since) : r.feed.entries)
        .sort((a, b) => (b.published ?? 0) - (a.published ?? 0))
        .slice(0, o.maxPerFeed);
      return {
        status: { url, title: r.feed.title, ok: true, items: picked.length } satisfies FeedStatus,
        items: picked.map((e) => toRecord(url, r.feed, e)),
      };
    } catch (err) {
      if (o.signal?.aborted) throw err;
      return { status: { url, ok: false, error: errText(err), items: 0 } satisfies FeedStatus, items: [] };
    }
  });
  const items = results.flatMap((r) => r.items).sort((a, b) => (b.published ?? 0) - (a.published ?? 0));
  return { since: o.since, feeds: results.map((r) => r.status), items };
}

const fmtDate = (ms: number | undefined) =>
  ms === undefined ? '' : ` (${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC)`;

export const fmtItem = (i: FeedItemRecord, summaryChars = 240): string =>
  `${i.title}${fmtDate(i.published)} · ${i.feed_title}${i.url ? `\n  ${i.url}` : ''}${
    i.summary ? `\n  ${clip(i.summary, summaryChars)}` : ''
  }`;

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export function feedsTools(conn: ConnectionCtx): Tool[] {
  const env = { service: 'Feeds', conn };
  return [
    defineTool(
      {
        name: FEEDS_LIST_TOOL,
        description: 'The RSS/Atom feeds the user subscribes to in this connection (URLs).',
        args: z.object({}),
        annotations: READ,
        async run() {
          const feeds = await subscriptions(conn);
          if (!feeds.length) return { content: 'No feeds are configured in this connection.', data: { feeds } };
          return { content: `${feeds.length} feed(s):\n${feeds.map((f) => `- ${f}`).join('\n')}`, data: { feeds } };
        },
      },
      env,
    ),
    defineTool(
      {
        name: FEEDS_RECENT_TOOL,
        description:
          "Recent posts from the user's RSS/Atom feeds, newest first. hours: how far back (default 24). max_per_feed: cap per feed (default 10). feed: optional filter, part of a feed URL.",
        args: z.object({
          hours: z.number().int().min(1).max(336).default(24),
          max_per_feed: z.number().int().min(1).max(50).default(10),
          feed: z.string().min(1).optional(),
        }),
        annotations: READ,
        async run(a, ctx) {
          const all = await subscriptions(conn);
          const needle = a.feed?.toLowerCase();
          const feeds = needle ? all.filter((f) => f.toLowerCase().includes(needle)) : all;
          const since = Date.now() - a.hours * 3_600_000;
          if (!feeds.length) {
            const data: FeedsRecentResult = { since, feeds: [], items: [] };
            return {
              content: all.length ? `No configured feed matches "${a.feed}".` : 'No feeds are configured.',
              data,
            };
          }
          const r = await recentEntries(conn.fetch, feeds, { since, maxPerFeed: a.max_per_feed, signal: ctx.signal });
          const failed = r.feeds.filter((f) => !f.ok);
          if (failed.length === r.feeds.length) {
            throw new ToolFailure(`no feed could be read: ${failed.map((f) => `${f.url} (${f.error})`).join('; ')}`);
          }
          const lines = r.items.map((i, n) => `${n + 1}. ${fmtItem(i)}`);
          const head = r.items.length
            ? `${r.items.length} post(s) from ${r.feeds.length - failed.length} feed(s) in the last ${a.hours} h:`
            : `Nothing new in the last ${a.hours} h across ${r.feeds.length} feed(s).`;
          const tail = failed.length ? `\n\nUnreadable: ${failed.map((f) => `${f.url} (${f.error})`).join('; ')}` : '';
          return {
            content: `${head}${lines.length ? `\n\n${lines.join('\n\n')}` : ''}${tail}`,
            data: r,
            citations: r.items
              .filter((i) => i.url)
              .map((i) => ({
                owner_type: 'web',
                owner_id: i.url!,
                uri: i.url!,
                title: i.title,
                ...(i.published !== undefined ? { occurred_at: i.published } : {}),
              })),
          };
        },
      },
      env,
    ),
  ];
}

// ---------------------------------------------------------------------------
// Background cycle
// ---------------------------------------------------------------------------

interface FeedCursor extends FeedValidators {
  /** Hashed ids of entries already seen (newest first). */
  seen: string[];
}

interface CyclePosition {
  v: 1;
  feeds: Record<string, FeedCursor>;
}

const shortHash = (s: string) => createHash('sha256').update(s).digest('base64url').slice(0, 16);

export function readCyclePosition(raw: string | undefined): CyclePosition {
  if (!raw) return { v: 1, feeds: {} };
  try {
    const p = JSON.parse(raw) as Partial<CyclePosition>;
    if (p && p.v === 1 && p.feeds && typeof p.feeds === 'object') {
      const feeds: Record<string, FeedCursor> = {};
      for (const [url, c] of Object.entries(p.feeds)) {
        if (!c || !Array.isArray(c.seen)) continue;
        feeds[url] = {
          seen: c.seen.filter((x): x is string => typeof x === 'string').slice(0, SEEN_PER_FEED),
          ...(typeof c.etag === 'string' ? { etag: c.etag } : {}),
          ...(typeof c.last_modified === 'string' ? { last_modified: c.last_modified } : {}),
        };
      }
      return { v: 1, feeds };
    }
  } catch {
    // unreadable cursor: start over
  }
  return { v: 1, feeds: {} };
}

/** The digest context item for a feed's new entries. */
export function feedDigest(feedUrl: string, feed: ParsedFeed, fresh: FeedEntry[]): { content: string; uris: string[] } {
  const shown = fresh.slice(0, DIGEST_MAX_ENTRIES);
  const lines = shown.map(
    (e) =>
      `- ${e.title}${e.url ? ` — ${e.url}` : ''}${e.author ? ` (by ${e.author})` : ''}${
        e.summary ? `\n  ${clip(e.summary, 280)}` : ''
      }`,
  );
  return {
    content: [
      `${fresh.length} new post${fresh.length === 1 ? '' : 's'} on the feed "${feed.title}" (${feedUrl}):`,
      ...lines,
      ...(fresh.length > shown.length ? [`… and ${fresh.length - shown.length} more`] : []),
    ].join('\n'),
    uris: shown.flatMap((e) => (e.url ? [e.url] : [])),
  };
}

/** Poll every subscribed feed and submit one digest item per feed with new entries. */
export async function feedsCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  const feeds = await subscriptions(conn);
  const prev = readCyclePosition(conn.cursor.get());
  const next: CyclePosition = { v: 1, feeds: {} };
  if (!feeds.length) return { items: 0, cursor: JSON.stringify(next) };
  const now = Date.now();
  let items = 0;
  const errors: string[] = [];
  await mapLimit(feeds, FETCH_CONCURRENCY, async (url) => {
    const before = prev.feeds[url];
    try {
      const r = await fetchFeed(conn.fetch, url, {
        signal,
        ...(before
          ? {
              validators: {
                ...(before.etag ? { etag: before.etag } : {}),
                ...(before.last_modified ? { last_modified: before.last_modified } : {}),
              },
            }
          : {}),
      });
      if (r.status === 'not_modified') {
        if (before) next.feeds[url] = before;
        return;
      }
      const hashed = r.feed.entries.map((e) => ({ e, h: shortHash(e.id) }));
      const seen = new Set(before?.seen ?? []);
      let fresh = hashed.filter((x) => !seen.has(x.h)).map((x) => x.e);
      if (!before) {
        // First sync: only what is recent counts as news; the backlog is marked seen.
        const dated = fresh.some((e) => e.published !== undefined);
        fresh = dated
          ? fresh.filter((e) => (e.published ?? 0) >= now - FIRST_SYNC_LOOKBACK_MS)
          : fresh.slice(0, FIRST_SYNC_UNDATED);
      }
      fresh.sort((a, b) => (b.published ?? 0) - (a.published ?? 0));
      next.feeds[url] = {
        seen: [...new Set([...hashed.map((x) => x.h), ...(before?.seen ?? [])])].slice(0, SEEN_PER_FEED),
        ...r.validators,
      };
      if (!fresh.length) return;
      const digest = feedDigest(url, r.feed, fresh);
      const newest = fresh.find((e) => e.published !== undefined)?.published;
      await sink.submit({
        app_id: conn.appId,
        connection_id: conn.connectionId,
        external_id: `feeds:${shortHash(url)}:${shortHash(fresh.map((e) => e.id).join('\n'))}`,
        content: digest.content,
        uris: digest.uris,
        priority: 'low',
        occurred_at: newest !== undefined && newest <= now ? newest : now,
      });
      items++;
    } catch (err) {
      if (signal.aborted) throw err;
      // Keep the feed's position so a transient failure does not replay its backlog later.
      if (before) next.feeds[url] = before;
      errors.push(`${url}: ${errText(err)}`);
      conn.log.warn('feed poll failed', { url, err: errText(err) });
    }
  });
  const cursor = JSON.stringify(next);
  if (errors.length === feeds.length) {
    return { items, cursor, error: `no feed could be read (${clip(errors.join('; '), 400)})` };
  }
  return { items, cursor };
}

export const feeds: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: FEEDS_BUNDLE_ID,
    name: 'RSS & Atom feeds',
    version: '1.0.0',
    description:
      'Follow news sites and blogs by their RSS, Atom or JSON feeds. New posts reach the morning briefing and Home.',
    phosphor_icon: 'Rss',
    connections: 'multi',
    install_steps: [
      {
        type: 'text',
        id: FEEDS_STEP_ID,
        scope: 'connection',
        label: 'Feed URLs',
        placeholder: 'https://example.com/feed.xml https://blog.example.org',
        help: 'One or more feed or website addresses, separated by spaces or commas. A website that advertises its feed works too.',
        validator: FEED_LIST_PATTERN,
      },
    ],
    permissions_default: 'read_only',
    categories: ['news'],
    homepage: 'https://www.rssboard.org/rss-specification',
    requires_internet: true,
  },
  foreground: (conn) => feedsTools(conn),
  background: { defaultSchedule: { kind: 'interval', every: '1h' }, cycle: feedsCycle },
};
