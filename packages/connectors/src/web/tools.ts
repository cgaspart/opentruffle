import {
  BUILTIN_TOOL_ARGS,
  type Citation,
  type Logger,
  type OtConfig,
  type SettingsRepo,
  type Tool,
  type ToolProvider,
} from '@opentruffle/shared';
import { FETCH_DEFAULT_MAX_CHARS, formatPage, type Lookup, webFetch } from './fetch.js';
import { clip, defineTool, READ, ToolFailure } from './kit.js';
import { formatSearch, SEARCH_DEFAULT_LIMIT, webSearch } from './search.js';

// ---------------------------------------------------------------------------
// The `web_search(q)` and `web_fetch(url)` built-in tools (§4.2, provider connectors/web).
// Both are disabled in air-gap mode (§6.3, AIRGAP_DISABLED_TOOLS); the agent drops them from the
// toolset, and they refuse here too in case a stale toolset still lists them.
// ---------------------------------------------------------------------------

export interface WebToolsDeps {
  settings: Pick<SettingsRepo, 'get'>;
  config: { engines: Pick<OtConfig['engines'], 'searxng_url'> };
  log: Logger;
  fetch?: typeof fetch;
  /** Hosted search provider keys from the vault (Settings → Web search). */
  secret?(key: 'brave_api_key' | 'exa_api_key'): Promise<string | undefined>;
  /** DNS lookup for web_fetch's address check (tests). */
  lookup?: Lookup;
  /** Let web_fetch reach RFC 1918 LAN addresses (loopback and link-local stay blocked). */
  allowPrivateNetworks?: boolean;
}

export const WEB_TOOLS_PROVIDER_ID = 'web';

function airgapGuard(deps: WebToolsDeps) {
  if (deps.settings.get('airgap')) throw new ToolFailure('web access is disabled in air-gap mode');
}

export function webSearchTool(deps: WebToolsDeps): Tool {
  const fetchFn = deps.fetch ?? fetch;
  return defineTool(
    {
      name: 'web_search',
      description:
        'Search the web (private local metasearch). Returns titles, URLs and snippets; follow up with web_fetch to read a page. ' +
        `q: the search query. limit: number of results (default ${SEARCH_DEFAULT_LIMIT}, max 20).`,
      args: BUILTIN_TOOL_ARGS.web_search,
      annotations: READ,
      async run(a, ctx) {
        airgapGuard(deps);
        const q = a.q.trim();
        if (!q) throw new ToolFailure('the query is empty');
        const provider = deps.settings.get('web_search').provider;
        const apiKey =
          provider === 'searxng'
            ? undefined
            : await deps.secret?.(provider === 'brave' ? 'brave_api_key' : 'exa_api_key');
        ctx.progress(`Searching the web for "${clip(q, 60)}"`);
        const r = await webSearch(q, {
          fetch: fetchFn,
          provider,
          searxngUrl: deps.config.engines.searxng_url,
          ...(apiKey ? { apiKey } : {}),
          limit: a.limit ?? SEARCH_DEFAULT_LIMIT,
          language: deps.settings.get('locale') || 'all',
          signal: ctx.signal,
        });
        if (r.note) deps.log.warn('web_search fallback', { note: r.note });
        const citations: Citation[] = r.hits.map((h) => ({
          owner_type: 'web',
          owner_id: h.url,
          uri: h.url,
          title: h.title,
          ...(h.snippet ? { quote: clip(h.snippet, 300) } : {}),
          ...(h.published !== undefined ? { occurred_at: h.published } : {}),
        }));
        return { content: formatSearch(r), data: r, citations };
      },
    },
    { service: 'Web search' },
  );
}

export function webFetchTool(deps: WebToolsDeps): Tool {
  const fetchFn = deps.fetch ?? fetch;
  return defineTool(
    {
      name: 'web_fetch',
      description:
        'Fetch a public web page and return its main text (article extraction) with title, site, author, date and preview image. ' +
        `url: http(s) URL. max_chars: how much text to return (default ${FETCH_DEFAULT_MAX_CHARS}, max 100000).`,
      args: BUILTIN_TOOL_ARGS.web_fetch,
      annotations: READ,
      async run(a, ctx) {
        airgapGuard(deps);
        const maxChars = a.max_chars ?? FETCH_DEFAULT_MAX_CHARS;
        ctx.progress(`Reading ${clip(a.url, 80)}`);
        const page = await webFetch(a.url.trim(), {
          fetch: fetchFn,
          maxChars,
          signal: ctx.signal,
          ...(deps.lookup ? { lookup: deps.lookup } : {}),
          ...(deps.allowPrivateNetworks ? { allowPrivateNetworks: true } : {}),
        });
        const citation: Citation = {
          owner_type: 'web',
          owner_id: page.final_url,
          uri: page.final_url,
          title: page.title,
          ...(page.published !== undefined ? { occurred_at: page.published } : {}),
        };
        return { content: formatPage(page, maxChars), data: page, citations: [citation] };
      },
    },
    { service: 'Web fetch' },
  );
}

/** ToolProvider for the agent's registry (§3.1 `tools(deps)`): web_search and web_fetch. */
export function createWebTools(deps: WebToolsDeps): ToolProvider {
  const list = [webSearchTool(deps), webFetchTool(deps)];
  return { id: WEB_TOOLS_PROVIDER_ID, tools: () => list };
}
