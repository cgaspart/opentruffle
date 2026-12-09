import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  type BuiltinApp,
  type ConnectionCtx,
  type ContextSink,
  type CycleResult,
  FEEDS_LIST_TOOL,
  FEEDS_RECENT_TOOL,
  type FeedItemRecord,
  type FeedStatus,
  FeedsRecentArgs,
  type FeedsRecentResult,
  type Tool,
} from '@opentruffle/shared';
import { z } from 'zod';
import { classifyIp, guardedDispatcher, isCgnatIp, type Lookup } from '../web/fetch.js';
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
//   (proactive/src/feeds.ts); its result `data` is the shared FeedsRecentResult.
// - Background cycle (hourly): new entries per feed become one low-priority context item (a
//   digest), so triage can surface an interesting post on Home and memory learns the user's
//   interests. ETag / Last-Modified make unchanged feeds cost one 304. A subscription that is a
//   website remembers the feed it advertises (cursor `resolved`) and polls that feed directly
//   with the feed's own validators; the page is read again only when that feed is gone.
//
// Feed URLs are the user's own (a self-hosted reader on the LAN is fine), but feed servers are
// not trusted: http(s) only, and no hop (redirect or autodiscovered link) may reach this box
// itself (localhost, loopback, link-local or unspecified addresses, where the engines listen
// without auth, §2.2). Host names are resolved and checked before each request, and again when
// the socket connects (web_fetch's guarded dispatcher), so DNS rebinding cannot get past it.
// ---------------------------------------------------------------------------

export const FEEDS_BUNDLE_ID = 'dev.opentruffle.feeds';
/** Bare names of the tools (shared feeds tool contract); the briefing calls `feeds_recent`. */
export { FEEDS_LIST_TOOL, FEEDS_RECENT_TOOL } from '@opentruffle/shared';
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

/** The `feeds_recent` result contract (shared apps.ts FeedsRecentResult). */
export type { FeedItemRecord, FeedStatus, FeedsRecentResult } from '@opentruffle/shared';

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

/** DNS-aware network options for feed requests (tests inject the lookup). */
export interface FeedNetOptions {
  /** Resolution used for the address checks (default: node:dns lookup, all addresses). */
  lookup?: Lookup;
}

const defaultLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/** A feed that is not one (any more): the page or URL no longer serves RSS, Atom or JSON Feed. */
export class NotAFeedFailure extends ToolFailure {
  override name = 'NotAFeedFailure';
}

const thisBox = (host: string, via?: string) =>
  new ToolFailure(
    `${host}${via ? ` resolves to this box (${via})` : ' is this box itself'}; feeds must come from another host`,
  );

const cgnatHost = (host: string, via?: string) =>
  new ToolFailure(
    `${host}${via ? ` resolves to a CGNAT address (${via})` : ' is a CGNAT address'}; feeds cannot fetch CGNAT addresses`,
  );

const privatePivot = (host: string, via?: string) =>
  new ToolFailure(
    `${host}${via ? ` resolves to a private network address (${via})` : ' is on a private network'}; public feeds cannot redirect or link to private networks`,
  );

const normalizeHost = (u: URL): string =>
  u.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();

/** Wrap DNS lookup so CGNAT (100.64.0.0/10) is rejected both pre-connect and on socket connect. */
const feedLookup = (base?: Lookup): Lookup => {
  const inner = base ?? defaultLookup;
  return async (host) => {
    const addrs = await inner(host);
    for (const a of addrs) {
      if (isCgnatIp(a.address)) throw cgnatHost(host, a.address);
    }
    return addrs;
  };
};

/**
 * Refuse URLs that are not http(s) or that literally name this box (localhost, loopback,
 * link-local, *.internal) or CGNAT space. Host names are checked after resolution by `checkFeedUrl`.
 */
export function assertFeedUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new ToolFailure(`"${raw}" is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ToolFailure(`${raw}: only http and https feeds`);
  const host = normalizeHost(u);
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'internal' ||
    host.endsWith('.internal') ||
    (isIP(host) && classifyIp(host) === 'local')
  ) {
    throw thisBox(host || raw);
  }
  if (isIP(host) && isCgnatIp(host)) throw cgnatHost(host);
  return u;
}

async function resolveFeedUrl(
  raw: string,
  o: FeedNetOptions & { allowPrivate?: boolean } = {},
): Promise<{ url: URL; isPrivate: boolean }> {
  const u = assertFeedUrl(raw);
  const host = normalizeHost(u);
  const allowPrivate = o.allowPrivate ?? true;
  if (isIP(host)) {
    const cls = classifyIp(host);
    if (cls === 'local') throw thisBox(host);
    if (isCgnatIp(host)) throw cgnatHost(host);
    if (cls === 'private' && !allowPrivate) throw privatePivot(host);
    return { url: u, isPrivate: cls === 'private' };
  }
  let addrs: { address: string }[];
  try {
    addrs = await (o.lookup ?? defaultLookup)(host);
  } catch (err) {
    throw new HttpError(0, `cannot resolve ${host}: ${(err as { code?: string }).code ?? errText(err)}`);
  }
  if (!addrs.length) throw new HttpError(0, `cannot resolve ${host}`);
  let hasPrivate = false;
  for (const a of addrs) {
    const cls = classifyIp(a.address);
    if (cls === 'local') throw thisBox(host, a.address);
    if (isCgnatIp(a.address)) throw cgnatHost(host, a.address);
    if (cls === 'private') {
      if (!allowPrivate) throw privatePivot(host, a.address);
      hasPrivate = true;
    }
  }
  return { url: u, isPrivate: hasPrivate };
}

/**
 * `assertFeedUrl` plus DNS: a host name that resolves to a local address (loopback, link-local,
 * unspecified) or CGNAT is refused. LAN addresses are allowed only when `allowPrivate` is true.
 */
export async function checkFeedUrl(raw: string, o: FeedNetOptions & { allowPrivate?: boolean } = {}): Promise<URL> {
  return (await resolveFeedUrl(raw, o)).url;
}

export interface FeedValidators {
  etag?: string;
  last_modified?: string;
}

export type FeedFetch =
  | {
      status: 'ok';
      /** Final URL of the feed (after redirects). */
      url: string;
      /** The feed URL an HTML page advertised, when `url` was reached by autodiscovery. */
      discovered?: string;
      feed: ParsedFeed;
      /** Validators of the feed response (for the discovered feed, not the page). */
      validators: FeedValidators;
    }
  | { status: 'not_modified' };

export interface FetchFeedOptions extends FeedNetOptions {
  signal?: AbortSignal;
  validators?: FeedValidators;
  /** Follow an HTML page to the feed it advertises (default true). */
  discover?: boolean;
  /** Allow private RFC 1918/ULA networks (default: only when the root configured URL is private). */
  allowPrivate?: boolean;
}

/**
 * GET a feed (following up to five checked redirects). With `validators`, a 304 resolves
 * `not_modified`. An HTML page that advertises a feed is followed to it once (autodiscovery);
 * the page itself is never sent validators then, and the result names the discovered feed.
 *
 * Private LAN addresses are permitted only when the root configured URL itself resolves to a
 * private LAN address; public feeds can never redirect or autodiscover into private networks.
 */
export async function fetchFeed(fetchFn: typeof fetch, url: string, o: FetchFeedOptions = {}): Promise<FeedFetch> {
  const net: FeedNetOptions = o.lookup ? { lookup: o.lookup } : {};
  const initial = await resolveFeedUrl(url, {
    ...net,
    ...(o.allowPrivate !== undefined ? { allowPrivate: o.allowPrivate } : {}),
  });
  // Only allow private LAN hops when the configured root URL itself is on the private LAN.
  const allowPrivateHops = o.allowPrivate === false ? false : initial.isPrivate;
  // Connect-time check: the address the socket uses is checked again (rebinding).
  const dispatcher = guardedDispatcher({ lookup: feedLookup(o.lookup), allowPrivateNetworks: allowPrivateHops });
  let current = initial.url.toString();
  let res: Response | undefined;
  for (let hop = 0; ; hop++) {
    res = await request(fetchFn, current, {
      dispatcher,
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
    current = (
      await checkFeedUrl(new URL(loc, current).toString(), { ...net, allowPrivate: allowPrivateHops })
    ).toString();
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
      const feedUrl = err.discovered[0]!;
      // No validators: the ones passed in (if any) were for this page, not for the feed.
      const next = await fetchFeed(fetchFn, feedUrl, {
        ...net,
        ...(o.signal ? { signal: o.signal } : {}),
        discover: false,
        allowPrivate: allowPrivateHops,
      });
      return next.status === 'ok' ? { ...next, discovered: feedUrl } : next;
    }
    if (err instanceof NotAFeedError) throw new NotAFeedFailure(`${url}: ${err.message}`);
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
  o: FeedNetOptions & { since: number; maxPerFeed: number; signal?: AbortSignal },
): Promise<FeedsRecentResult> {
  const results = await mapLimit(feeds, FETCH_CONCURRENCY, async (url) => {
    try {
      const r = await fetchFeed(fetchFn, url, {
        ...(o.lookup ? { lookup: o.lookup } : {}),
        ...(o.signal ? { signal: o.signal } : {}),
      });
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

export function feedsTools(conn: ConnectionCtx, net: FeedNetOptions = {}): Tool[] {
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
        args: FeedsRecentArgs,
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
          const r = await recentEntries(conn.fetch, feeds, {
            ...net,
            since,
            maxPerFeed: a.max_per_feed,
            signal: ctx.signal,
          });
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
  /**
   * The feed a website subscription advertised (autodiscovery). Polled directly; the validators
   * above belong to it, never to the subscription (page) URL.
   */
  resolved?: string;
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
          ...(typeof c.resolved === 'string' && /^https?:\/\//i.test(c.resolved) ? { resolved: c.resolved } : {}),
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

const validatorsOf = (c: FeedCursor | undefined): FeedValidators | undefined =>
  c && (c.etag || c.last_modified)
    ? { ...(c.etag ? { etag: c.etag } : {}), ...(c.last_modified ? { last_modified: c.last_modified } : {}) }
    : undefined;

/** The remembered feed of a website subscription is gone (404/410) or no longer a feed. */
const feedGone = (err: unknown) =>
  err instanceof NotAFeedFailure || (err instanceof HttpError && (err.status === 404 || err.status === 410));

/**
 * Poll one subscription. A website subscription polls its remembered feed directly with that
 * feed's validators, and reads the page again (without validators) only when the feed is gone.
 */
async function pollSubscription(
  fetchFn: typeof fetch,
  url: string,
  before: FeedCursor | undefined,
  o: FeedNetOptions & { signal: AbortSignal },
): Promise<{ fetched: FeedFetch; resolved?: string }> {
  const base = { ...(o.lookup ? { lookup: o.lookup } : {}), signal: o.signal };
  const validators = validatorsOf(before);
  if (before?.resolved) {
    const root = await resolveFeedUrl(url, base);
    try {
      const fetched = await fetchFeed(fetchFn, before.resolved, {
        ...base,
        discover: false,
        allowPrivate: root.isPrivate,
        ...(validators ? { validators } : {}),
      });
      return { fetched, resolved: before.resolved };
    } catch (err) {
      if (!feedGone(err)) throw err;
    }
    const fetched = await fetchFeed(fetchFn, url, base);
    return fetched.status === 'ok' && fetched.discovered ? { fetched, resolved: fetched.discovered } : { fetched };
  }
  const fetched = await fetchFeed(fetchFn, url, { ...base, ...(validators ? { validators } : {}) });
  return fetched.status === 'ok' && fetched.discovered ? { fetched, resolved: fetched.discovered } : { fetched };
}

/** Poll every subscribed feed and submit one digest item per feed with new entries. */
export async function feedsCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  net: FeedNetOptions = {},
): Promise<CycleResult> {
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
      const { fetched: r, resolved } = await pollSubscription(conn.fetch, url, before, { ...net, signal });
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
        ...(resolved ? { resolved } : {}),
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

/** The feeds app; `net` injects DNS resolution (tests). */
export function createFeedsApp(net: FeedNetOptions = {}): BuiltinApp {
  return {
    manifest: FEEDS_MANIFEST,
    foreground: (conn) => feedsTools(conn, net),
    background: {
      defaultSchedule: { kind: 'interval', every: '1h' },
      cycle: (conn, sink, signal) => feedsCycle(conn, sink, signal, net),
    },
  };
}

const FEEDS_MANIFEST: BuiltinApp['manifest'] = {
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
};

export const feeds: BuiltinApp = createFeedsApp();
