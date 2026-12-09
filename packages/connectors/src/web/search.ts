import { DEFAULT_MAX_JSON_BYTES, ensureOk, HttpError, readLimited, request, requestJson } from './http.js';
import { BRAVE_SEARCH_URL, EXA_SEARCH_URL, parseBrave, parseExa } from './providers.js';
import { parseSearxng, type SearchProvider, type SearchResponse } from './searxng.js';

// ---------------------------------------------------------------------------
// web_search backends: the local SearXNG container (default, §2.1 ot-searxng on :7304) or a
// hosted provider when the user configured a key.
// ---------------------------------------------------------------------------

export const SEARCH_DEFAULT_LIMIT = 8;
export const SEARCH_MAX_LIMIT = 20;

export interface SearchOptions {
  fetch: typeof fetch;
  provider: SearchProvider;
  searxngUrl: string;
  /** API key for brave/exa (absent → fall back to SearXNG). */
  apiKey?: string;
  limit?: number;
  /** BCP 47 tag sent to SearXNG (`language`), e.g. en-US. */
  language?: string;
  safesearch?: 0 | 1 | 2;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export async function searchSearxng(q: string, o: SearchOptions): Promise<SearchResponse> {
  const url = `${o.searxngUrl.replace(/\/+$/, '')}/search`;
  const res = await request(o.fetch, url, {
    query: {
      q,
      format: 'json',
      language: o.language ?? 'all',
      safesearch: o.safesearch ?? 1,
      pageno: 1,
    },
    headers: { accept: 'application/json' },
    timeoutMs: o.timeoutMs ?? 15_000,
    ...(o.signal ? { signal: o.signal } : {}),
  }).catch((err: unknown) => {
    if (err instanceof HttpError && err.status === 0) {
      throw new HttpError(0, `the local search engine (SearXNG at ${o.searxngUrl}) is not reachable: ${err.message}`);
    }
    throw err;
  });
  if (res.status === 403) {
    await res.body?.cancel().catch(() => undefined);
    throw new HttpError(403, 'SearXNG refused the JSON API; its settings.yml must list json under search.formats');
  }
  await ensureOk(res, 'SearXNG');
  const { text, truncated } = await readLimited(res, DEFAULT_MAX_JSON_BYTES);
  if (truncated) throw new HttpError(res.status, 'SearXNG response exceeded size limit');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(res.status, 'SearXNG sent a response that is not JSON');
  }
  return parseSearxng(body, q);
}

async function searchBrave(q: string, key: string, o: SearchOptions): Promise<SearchResponse> {
  const body = await requestJson<unknown>(o.fetch, BRAVE_SEARCH_URL, {
    query: { q, count: Math.min(o.limit ?? SEARCH_DEFAULT_LIMIT, 20), safesearch: 'moderate' },
    headers: { accept: 'application/json', 'x-subscription-token': key },
    what: 'Brave Search',
    timeoutMs: o.timeoutMs ?? 15_000,
    ...(o.signal ? { signal: o.signal } : {}),
  });
  return parseBrave(body, q);
}

async function searchExa(q: string, key: string, o: SearchOptions): Promise<SearchResponse> {
  const body = await requestJson<unknown>(o.fetch, EXA_SEARCH_URL, {
    method: 'POST',
    json: {
      query: q,
      numResults: Math.min(o.limit ?? SEARCH_DEFAULT_LIMIT, 25),
      contents: { highlights: { numSentences: 2, highlightsPerUrl: 2 } },
    },
    headers: { accept: 'application/json', 'x-api-key': key },
    what: 'Exa',
    timeoutMs: o.timeoutMs ?? 20_000,
    ...(o.signal ? { signal: o.signal } : {}),
  });
  return parseExa(body, q);
}

/** Run a search on the configured provider; a hosted provider without a key falls back to SearXNG. */
export async function webSearch(q: string, o: SearchOptions): Promise<SearchResponse & { note?: string }> {
  const limit = Math.min(Math.max(o.limit ?? SEARCH_DEFAULT_LIMIT, 1), SEARCH_MAX_LIMIT);
  let r: SearchResponse & { note?: string };
  if (o.provider !== 'searxng' && !o.apiKey) {
    r = await searchSearxng(q, o);
    r.note = `${o.provider} is selected but no API key is stored; used the local SearXNG instead`;
  } else if (o.provider === 'brave') r = await searchBrave(q, o.apiKey!, o);
  else if (o.provider === 'exa') r = await searchExa(q, o.apiKey!, o);
  else r = await searchSearxng(q, o);
  r.hits = r.hits.slice(0, limit);
  return r;
}

/** The model-facing rendering of a search response. */
export function formatSearch(r: SearchResponse & { note?: string }): string {
  const lines: string[] = [];
  if (r.note) lines.push(`(${r.note})`);
  if (!r.hits.length && !r.answers.length && !r.infobox) {
    lines.push(`No web results for "${r.query}".`);
    if (r.unresponsive.length) lines.push(`Engines that failed: ${r.unresponsive.join('; ')}`);
    if (r.suggestions.length) lines.push(`Try: ${r.suggestions.slice(0, 5).join('; ')}`);
    return lines.join('\n');
  }
  lines.push(`Web results for "${r.query}" (${r.provider}):`);
  for (const a of r.answers.slice(0, 3)) lines.push(`Answer: ${a}`);
  if (r.infobox) {
    const ib = r.infobox;
    lines.push(`Infobox: ${ib.title}${ib.url ? ` <${ib.url}>` : ''}`);
    if (ib.content) lines.push(`  ${ib.content}`);
    for (const a of ib.attributes.slice(0, 8)) lines.push(`  ${a.label}: ${a.value}`);
  }
  r.hits.forEach((h, i) => {
    const date = h.published !== undefined ? ` (${new Date(h.published).toISOString().slice(0, 10)})` : '';
    lines.push(`[${i + 1}] ${h.title}${date}`, `    ${h.url}`);
    if (h.snippet) lines.push(`    ${h.snippet}`);
  });
  if (r.suggestions.length) lines.push(`Related searches: ${r.suggestions.slice(0, 5).join('; ')}`);
  return lines.join('\n');
}
