import { clip, replaceTags, squash, toMs } from './kit.js';
import { dedupeHits, type SearchHit, type SearchResponse } from './searxng.js';

// ---------------------------------------------------------------------------
// Optional hosted search providers (§1.5 A18: "optional Brave or Exa key").
// ---------------------------------------------------------------------------

export const BRAVE_SEARCH_URL = 'https://api.search.brave.com/res/v1/web/search';
export const EXA_SEARCH_URL = 'https://api.exa.ai/search';

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** Strip inline markup Brave puts in snippets (`<strong>`) and decode the common entities. */
export function stripTags(s: string): string {
  return squash(
    replaceTags(s, /<[^>]*>/g, '').replace(/&(#x?[0-9a-f]+|[a-z]+|#39);/gi, (m, e: string) => {
      const lower = e.toLowerCase();
      if (ENTITIES[lower]) return ENTITIES[lower];
      if (lower.startsWith('#x')) {
        const cp = Number.parseInt(lower.slice(2), 16);
        return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
          ? String.fromCodePoint(cp)
          : m;
      }
      if (lower.startsWith('#')) {
        const cp = Number.parseInt(lower.slice(1), 10);
        return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
          ? String.fromCodePoint(cp)
          : m;
      }
      return m;
    }),
  );
}

/** Brave Search API `web/search` body → SearchResponse. */
export function parseBrave(body: unknown, query: string): SearchResponse {
  const b = obj(body);
  const hits: SearchHit[] = [];
  for (const raw of arr(obj(b.web).results)) {
    const r = obj(raw);
    const url = str(r.url);
    if (!url) continue;
    const extra = arr(r.extra_snippets).filter((s): s is string => typeof s === 'string');
    const hit: SearchHit = {
      title: stripTags(str(r.title)) || url,
      url,
      snippet: stripTags([str(r.description), ...extra.slice(0, 1)].filter(Boolean).join(' … ')),
    };
    const source = str(obj(r.profile).name) || str(obj(r.meta_url).hostname);
    if (source) hit.source = source;
    const published = toMs(str(r.page_age));
    if (published !== undefined) hit.published = published;
    const thumb = str(obj(r.thumbnail).src);
    if (thumb) hit.thumbnail = thumb;
    hits.push(hit);
  }
  const altered = str(obj(b.query).altered);
  return {
    query: str(obj(b.query).original) || query,
    provider: 'brave',
    hits: dedupeHits(hits),
    answers: [],
    suggestions: altered ? [altered] : [],
    unresponsive: [],
  };
}

/** Exa `/search` body (with `contents.text`/`highlights`) → SearchResponse. */
export function parseExa(body: unknown, query: string): SearchResponse {
  const b = obj(body);
  const hits: SearchHit[] = [];
  for (const raw of arr(b.results)) {
    const r = obj(raw);
    const url = str(r.url);
    if (!url) continue;
    const highlights = arr(r.highlights).filter((s): s is string => typeof s === 'string');
    const snippet = squash(highlights.join(' … ') || str(r.summary) || clip(squash(str(r.text)), 400));
    const hit: SearchHit = { title: squash(str(r.title)) || url, url, snippet };
    if (str(r.author)) hit.source = squash(str(r.author));
    const published = toMs(str(r.publishedDate));
    if (published !== undefined) hit.published = published;
    if (typeof r.score === 'number') hit.score = r.score;
    if (str(r.image)) hit.thumbnail = str(r.image);
    hits.push(hit);
  }
  return {
    query,
    provider: 'exa',
    hits: dedupeHits(hits),
    answers: [],
    suggestions: [],
    unresponsive: [],
  };
}
