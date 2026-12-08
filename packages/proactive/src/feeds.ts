import { THREAD_IDS } from '@opentruffle/shared';
import type { ProactiveContext } from './context.js';
import { readOnlyTools } from './tool-index.js';
import { errorMessage, HOUR, isRecord, truncate } from './util.js';

/**
 * Feed headlines for the morning briefing (H11 "web search, RSS and calendar").
 *
 * The user's subscriptions live in the built-in "RSS & Atom feeds" app (connectors/src/feeds):
 * every connected, read-only `feeds_recent` tool in the tool index is called through
 * AgentApi.callTool (trigger 'proactive') for the window, and its result `data.items[]`
 * (`{feed_url, feed_title, id, title, url?, summary?, published?, author?}`) is read leniently, so a
 * third-party app exposing a tool with the same name works too. A different source can be
 * injected (ProactiveOptions.feeds).
 *
 * Contract gap: shared/apps.ts defines the calendar tool contract (CALENDAR_LIST_EVENTS_TOOL)
 * but nothing for feeds; FEEDS_RECENT_TOOL and the result shape mirror the connector's export.
 */

export const FEEDS_RECENT_TOOL = 'feeds_recent';
const MAX_PER_FEED = 8;

export interface FeedHeadline {
  feed: string;
  title: string;
  /** Absolute http(s) link. */
  url?: string;
  summary?: string;
  /** Unix ms. */
  published?: number;
  app_id: string;
}

export interface FeedsReport {
  headlines: FeedHeadline[];
  /** How many feeds connections were asked. */
  sources: number;
  /** Feeds that could not be read (`url: error`). */
  failures: string[];
}

export interface FeedsSource {
  /** Headlines published at or after `since`, newest first. */
  recent(since: number, o?: { signal?: AbortSignal }): Promise<FeedsReport>;
}

const httpUrl = (v: unknown): string | undefined => {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  try {
    const u = new URL(v.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
};

/** Headlines from one `feeds_recent` result `data`. */
export function parseFeedsRecent(data: unknown, appId: string): { headlines: FeedHeadline[]; failures: string[] } {
  if (!isRecord(data)) return { headlines: [], failures: [] };
  const headlines: FeedHeadline[] = [];
  for (const it of Array.isArray(data.items) ? data.items : []) {
    if (!isRecord(it) || typeof it.title !== 'string' || !it.title.trim()) continue;
    const url = httpUrl(it.url);
    const feed =
      typeof it.feed_title === 'string' && it.feed_title.trim()
        ? it.feed_title.trim()
        : typeof it.feed_url === 'string'
          ? it.feed_url
          : 'feed';
    headlines.push({
      feed: truncate(feed, 80),
      title: truncate(it.title.replace(/\s+/g, ' ').trim(), 200),
      ...(url ? { url } : {}),
      ...(typeof it.summary === 'string' && it.summary.trim()
        ? { summary: truncate(it.summary.replace(/\s+/g, ' ').trim(), 400) }
        : {}),
      ...(typeof it.published === 'number' && Number.isFinite(it.published) ? { published: it.published } : {}),
      app_id: appId,
    });
  }
  const failures: string[] = [];
  for (const f of Array.isArray(data.feeds) ? data.feeds : []) {
    if (isRecord(f) && f.ok === false && typeof f.url === 'string') {
      failures.push(`${f.url}: ${typeof f.error === 'string' ? truncate(f.error, 160) : 'unreadable'}`);
    }
  }
  return { headlines, failures };
}

/**
 * Newest first; the same link (or the same title) from two connections is one headline, the copy
 * with a summary winning.
 */
export function dedupeHeadlines(list: FeedHeadline[]): FeedHeadline[] {
  const seen = new Set<string>();
  const out: FeedHeadline[] = [];
  const ordered = [...list].sort(
    (a, b) => (b.published ?? 0) - (a.published ?? 0) || Number(!!b.summary) - Number(!!a.summary),
  );
  for (const h of ordered) {
    const keys = [h.url, `t:${h.title.toLowerCase()}`].filter((k): k is string => !!k);
    if (keys.some((k) => seen.has(k))) continue;
    for (const k of keys) seen.add(k);
    out.push(h);
  }
  return out;
}

/** The default FeedsSource: every connected feeds app's `feeds_recent`. */
export function toolFeeds(ctx: Pick<ProactiveContext, 'db' | 'clock' | 'agent' | 'log'>): FeedsSource {
  return {
    async recent(since, o = {}) {
      const tools = readOnlyTools(ctx.db, { name: FEEDS_RECENT_TOOL });
      const hours = Math.min(336, Math.max(1, Math.ceil((ctx.clock.now() - since) / HOUR)));
      const results = await Promise.all(
        tools.map(async (t) => {
          if (o.signal?.aborted) return { headlines: [], failures: [] };
          try {
            const res = await ctx.agent.callTool(
              t.qualified_name,
              { hours, max_per_feed: MAX_PER_FEED },
              { runId: `feeds:${ctx.clock.now()}`, threadId: THREAD_IDS.system, trigger: 'proactive' },
            );
            if ('approval' in res) return { headlines: [], failures: [] };
            if (res.isError) {
              ctx.log.warn('feed listing failed', { tool: t.qualified_name, err: truncate(res.content, 300) });
              return { headlines: [], failures: [`${t.qualified_name}: ${truncate(res.content, 160)}`] };
            }
            return parseFeedsRecent(res.data, t.app_id);
          } catch (err) {
            ctx.log.warn('feed listing failed', { tool: t.qualified_name, err: errorMessage(err) });
            return { headlines: [], failures: [`${t.qualified_name}: ${errorMessage(err)}`] };
          }
        }),
      );
      return {
        headlines: dedupeHeadlines(
          results.flatMap((r) => r.headlines).filter((h) => h.published === undefined || h.published >= since),
        ),
        sources: tools.length,
        failures: results.flatMap((r) => r.failures),
      };
    },
  };
}
