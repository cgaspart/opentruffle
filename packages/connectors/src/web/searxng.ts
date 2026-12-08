import { squash, toMs } from './kit.js';

// ---------------------------------------------------------------------------
// SearXNG JSON API parser (`GET /search?q=…&format=json`, §1.5 A18). Also home to the
// provider-neutral search result shape that Brave and Exa map into (providers.ts).
// ---------------------------------------------------------------------------

export type SearchProvider = 'searxng' | 'brave' | 'exa';

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
  /** Engines (SearXNG) or publisher that produced the hit. */
  source?: string;
  /** Unix ms, when the result carries a publication date. */
  published?: number;
  score?: number;
  thumbnail?: string;
  category?: string;
}

export interface SearchInfobox {
  title: string;
  content: string;
  url?: string;
  attributes: { label: string; value: string }[];
}

export interface SearchResponse {
  query: string;
  provider: SearchProvider;
  hits: SearchHit[];
  /** Instant answers (calculator, definitions, …). */
  answers: string[];
  infobox?: SearchInfobox;
  suggestions: string[];
  /** Engines that failed (SearXNG `unresponsive_engines`), e.g. "google (timeout)". */
  unresponsive: string[];
}

const TRACKING_PARAM = /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_[a-z]+|ref_src|igshid|_hsenc|_hsmi)$/i;

/** Canonical form used to merge duplicate hits: no fragment, tracking params, `www.` or trailing slash. */
export function normalizeUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(k)) u.searchParams.delete(k);
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname.replace(/\/+$/, '') || '/';
  const q = u.searchParams.toString();
  return `${host}${u.port ? `:${u.port}` : ''}${path}${q ? `?${q}` : ''}`;
}

/** Strip tracking parameters and fragments from a URL shown to the model. */
function cleanUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAM.test(k)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return raw;
  }
}

/** Merge hits that point at the same page, keeping the first (best-ranked) one and its order. */
export function dedupeHits(hits: SearchHit[]): SearchHit[] {
  const seen = new Map<string, SearchHit>();
  for (const h of hits) {
    const key = normalizeUrl(h.url);
    if (!key) continue;
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, { ...h, url: cleanUrl(h.url) });
      continue;
    }
    if (!prev.snippet && h.snippet) prev.snippet = h.snippet;
    if (prev.published === undefined && h.published !== undefined) prev.published = h.published;
    if (h.source && prev.source && !prev.source.split(', ').includes(h.source)) prev.source += `, ${h.source}`;
  }
  return [...seen.values()];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Turn a SearXNG `format=json` body into a SearchResponse (tolerant of every field being absent). */
export function parseSearxng(body: unknown, query: string): SearchResponse {
  const b = obj(body);
  const hits: SearchHit[] = [];
  for (const raw of arr(b.results)) {
    const r = obj(raw);
    const url = str(r.url);
    if (!url) continue;
    const engines = arr(r.engines).filter((e): e is string => typeof e === 'string');
    const source = engines.length ? engines.join(', ') : str(r.engine) || undefined;
    const published = toMs(str(r.publishedDate) || str(r.pubdate));
    const thumb = str(r.thumbnail) || str(r.img_src);
    const hit: SearchHit = {
      title: squash(str(r.title)) || url,
      url,
      snippet: squash(str(r.content)),
    };
    if (source) hit.source = source;
    if (published !== undefined) hit.published = published;
    if (typeof r.score === 'number') hit.score = r.score;
    if (thumb) hit.thumbnail = thumb;
    if (str(r.category)) hit.category = str(r.category);
    hits.push(hit);
  }
  // SearXNG sorts by score already; keep its order but make sure scored hits come first.
  const ordered = hits.every((h) => h.score !== undefined)
    ? hits
        .map((h, i) => ({ h, i }))
        .sort((a, b) => b.h.score! - a.h.score! || a.i - b.i)
        .map((x) => x.h)
    : hits;

  // `answers` were strings before SearXNG 2024.x and are objects `{answer, url}` since.
  const answers = arr(b.answers)
    .map((a) => (typeof a === 'string' ? a : str(obj(a).answer)))
    .map(squash)
    .filter(Boolean);

  let infobox: SearchInfobox | undefined;
  const ib = obj(arr(b.infoboxes)[0]);
  if (str(ib.infobox) || str(ib.content)) {
    const firstUrl = obj(arr(ib.urls)[0]);
    infobox = {
      title: squash(str(ib.infobox)),
      content: squash(str(ib.content)),
      attributes: arr(ib.attributes)
        .map((a) => obj(a))
        .map((a) => ({ label: squash(str(a.label)), value: squash(typeof a.value === 'string' ? a.value : '') }))
        .filter((a) => a.label && a.value),
    };
    const url = str(ib.id).startsWith('http') ? str(ib.id) : str(firstUrl.url);
    if (url) infobox.url = url;
  }

  const unresponsive = arr(b.unresponsive_engines)
    .map((e) => {
      if (Array.isArray(e)) return e[1] ? `${String(e[0])} (${String(e[1])})` : String(e[0]);
      return typeof e === 'string' ? e : '';
    })
    .filter(Boolean);

  const response: SearchResponse = {
    query: str(b.query) || query,
    provider: 'searxng',
    hits: dedupeHits(ordered),
    answers,
    suggestions: arr(b.suggestions)
      .filter((s): s is string => typeof s === 'string')
      .map(squash),
    unresponsive,
  };
  if (infobox) response.infobox = infobox;
  return response;
}
