import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, Tool } from '@opentruffle/shared';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import { ensureOk, readLimited, request } from '../web/http.js';
import { clip, defineTool, READ, squash, ToolFailure, toMs } from '../web/kit.js';

// ---------------------------------------------------------------------------
// arXiv (§4.9: "arXiv (simple HTTP)"): search and paper lookup on the public Atom API, plus an
// optional daily digest of new submissions matching a saved query.
// ---------------------------------------------------------------------------

export const ARXIV_BUNDLE_ID = 'dev.opentruffle.arxiv';
export const ARXIV_API = 'https://export.arxiv.org/api/query';
export const ARXIV_DIGEST_MAX = 30;
const FIRST_SYNC_LOOKBACK_MS = 2 * 86_400_000;

export interface ArxivPaper {
  /** Versionless id, e.g. 2401.01234 or hep-th/9901001. */
  id: string;
  version: number | null;
  title: string;
  summary: string;
  authors: string[];
  published: number | null;
  updated: number | null;
  primary_category: string | null;
  categories: string[];
  abs_url: string;
  pdf_url: string;
  comment?: string;
  doi?: string;
  journal_ref?: string;
}

export interface ArxivFeed {
  total: number;
  papers: ArxivPaper[];
}

const MAX_ARXIV_BYTES = 5 * 1024 * 1024;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  textNodeName: '#text',
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: {
    enabled: true,
    maxEntityCount: 0,
    maxTotalExpansions: 10_000,
    maxExpandedLength: 65_536,
  },
  isArray: (name) => ['entry', 'author', 'link', 'category'].includes(name),
});

const text = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  if (v && typeof v === 'object' && '#text' in v) return String((v as { '#text': unknown })['#text']);
  return '';
};

/** `http://arxiv.org/abs/2401.01234v2` → { id: 2401.01234, version: 2 }. */
export function splitArxivId(raw: string): { id: string; version: number | null } | null {
  const m =
    /(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:|^)\s*((?:\d{4}\.\d{4,5})|(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}))(?:v(\d+))?(?:\.pdf)?\s*$/i.exec(
      raw.trim(),
    );
  if (!m) return null;
  return { id: m[1]!, version: m[2] ? Number(m[2]) : null };
}

/** Parse an arXiv Atom feed; throws on the API's error entries. */
export function parseArxivFeed(xml: string): ArxivFeed {
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch (err) {
    throw new ToolFailure(`arXiv sent malformed XML: ${(err as Error).message}`);
  }
  const feed = (doc.feed ?? {}) as Record<string, unknown>;
  const entries = (feed.entry as Record<string, unknown>[] | undefined) ?? [];
  const papers: ArxivPaper[] = [];
  for (const e of entries) {
    const idUrl = text(e.id);
    if (idUrl.includes('/api/errors')) throw new ToolFailure(`arXiv rejected the query: ${squash(text(e.summary))}`);
    const ids = splitArxivId(idUrl);
    if (!ids) continue;
    const links = (e.link as Record<string, string>[] | undefined) ?? [];
    const pdf = links.find((l) => l['@_title'] === 'pdf' || l['@_type'] === 'application/pdf')?.['@_href'];
    const abs = links.find((l) => l['@_rel'] === 'alternate')?.['@_href'];
    const paper: ArxivPaper = {
      id: ids.id,
      version: ids.version,
      title: squash(text(e.title)),
      summary: squash(text(e.summary)),
      authors: ((e.author as Record<string, unknown>[] | undefined) ?? []).map((a) => squash(text(a.name))),
      published: toMs(text(e.published)) ?? null,
      updated: toMs(text(e.updated)) ?? null,
      primary_category: (e.primary_category as Record<string, string> | undefined)?.['@_term'] ?? null,
      categories: ((e.category as Record<string, string>[] | undefined) ?? [])
        .map((c) => c['@_term'])
        .filter((c): c is string => !!c),
      abs_url: (abs ?? `https://arxiv.org/abs/${ids.id}`).replace(/^http:/, 'https:'),
      pdf_url: (pdf ?? `https://arxiv.org/pdf/${ids.id}`).replace(/^http:/, 'https:'),
    };
    const comment = squash(text(e.comment));
    if (comment) paper.comment = comment;
    const doi = squash(text(e.doi));
    if (doi) paper.doi = doi;
    const jr = squash(text(e.journal_ref));
    if (jr) paper.journal_ref = jr;
    papers.push(paper);
  }
  const total = Number(text(feed.totalResults));
  return { total: Number.isFinite(total) ? total : papers.length, papers };
}

/** Plain words → `all:` terms joined with AND; queries with field prefixes pass through. */
export function buildArxivQuery(q: string, category?: string): string {
  const trimmed = q.trim();
  let base: string;
  if (/\b(ti|au|abs|co|jr|cat|rn|id|all):/.test(trimmed)) base = trimmed;
  else {
    const phrases = [...trimmed.matchAll(/"([^"]+)"|(\S+)/g)].map((m) =>
      m[1] ? `all:"${m[1]}"` : `all:${m[2]!.replace(/[():]/g, '')}`,
    );
    base = phrases.filter((p) => p !== 'all:').join(' AND ');
  }
  if (!base) throw new ToolFailure('the query is empty');
  return category ? `(${base}) AND cat:${category}` : base;
}

export type ArxivSort = 'relevance' | 'submitted' | 'updated';
const SORT_BY: Record<ArxivSort, string> = {
  relevance: 'relevance',
  submitted: 'submittedDate',
  updated: 'lastUpdatedDate',
};

export async function queryArxiv(
  fetchFn: typeof fetch,
  params: { search_query?: string; id_list?: string; max_results?: number; sort?: ArxivSort },
  signal?: AbortSignal,
): Promise<ArxivFeed> {
  const res = await request(fetchFn, ARXIV_API, {
    query: {
      ...(params.search_query ? { search_query: params.search_query } : {}),
      ...(params.id_list ? { id_list: params.id_list } : {}),
      start: 0,
      max_results: params.max_results ?? 10,
      ...(params.sort ? { sortBy: SORT_BY[params.sort], sortOrder: 'descending' } : {}),
    },
    headers: { accept: 'application/atom+xml' },
    timeoutMs: 30_000,
    ...(signal ? { signal } : {}),
  });
  await ensureOk(res, 'arXiv');
  const { text: xmlText, truncated } = await readLimited(res, MAX_ARXIV_BYTES);
  if (truncated) throw new ToolFailure('arXiv response exceeded size limit');
  return parseArxivFeed(xmlText);
}

const year = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 10) : 'n.d.');
const authorList = (a: string[]) => (a.length > 4 ? `${a.slice(0, 3).join(', ')} et al.` : a.join(', '));

export const fmtPaper = (p: ArxivPaper, abstractChars = 400) =>
  `${p.title}\n  ${authorList(p.authors)} · ${year(p.published)} · ${p.primary_category ?? ''} · arXiv:${p.id}${
    p.version ? `v${p.version}` : ''
  }\n  ${p.abs_url}\n  ${clip(p.summary, abstractChars)}`;

export function arxivTools(conn: ConnectionCtx): Tool[] {
  const env = { service: 'arXiv', conn };
  return [
    defineTool(
      {
        name: 'arxiv_search',
        description:
          'Search arXiv papers. query: words or arXiv syntax (ti:, au:, abs:, cat:, AND/OR). category: optional filter such as cs.CL. sort: relevance (default), submitted or updated.',
        args: z.object({
          query: z.string().min(1),
          category: z
            .string()
            .regex(/^[a-z-]+(\.[A-Za-z-]+)?$/)
            .optional(),
          sort: z.enum(['relevance', 'submitted', 'updated']).default('relevance'),
          max_results: z.number().int().min(1).max(50).default(10),
        }),
        annotations: READ,
        async run(a, ctx) {
          const feed = await queryArxiv(
            conn.fetch,
            { search_query: buildArxivQuery(a.query, a.category), max_results: a.max_results, sort: a.sort },
            ctx.signal,
          );
          if (!feed.papers.length) return { content: `No arXiv papers match "${a.query}".`, data: feed };
          return {
            content: `${feed.total} result(s); showing ${feed.papers.length}:\n\n${feed.papers
              .map((p, i) => `${i + 1}. ${fmtPaper(p)}`)
              .join('\n\n')}`,
            data: feed,
            citations: feed.papers.map((p) => ({
              owner_type: 'web',
              owner_id: p.abs_url,
              uri: p.abs_url,
              title: p.title,
              ...(p.published ? { occurred_at: p.published } : {}),
            })),
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'arxiv_paper',
        description: 'Full metadata and abstract for arXiv papers by id or URL (e.g. 2401.01234, arxiv.org/abs/…).',
        args: z.object({ ids: z.array(z.string().min(1)).min(1).max(20) }),
        annotations: READ,
        async run(a, ctx) {
          const parsed = a.ids.map((raw) => ({ raw, p: splitArxivId(raw) }));
          const bad = parsed.filter((x) => !x.p).map((x) => x.raw);
          if (bad.length) throw new ToolFailure(`not arXiv ids: ${bad.join(', ')}`);
          const idList = parsed.map((x) => `${x.p!.id}${x.p!.version ? `v${x.p!.version}` : ''}`).join(',');
          const feed = await queryArxiv(conn.fetch, { id_list: idList, max_results: a.ids.length }, ctx.signal);
          if (!feed.papers.length) throw new ToolFailure('arXiv has no paper with that id');
          return {
            content: feed.papers
              .map(
                (p) =>
                  `${fmtPaper(p, 4000)}\n  PDF: ${p.pdf_url}${p.comment ? `\n  Comment: ${p.comment}` : ''}${
                    p.journal_ref ? `\n  Journal: ${p.journal_ref}` : ''
                  }${p.doi ? `\n  DOI: ${p.doi}` : ''}`,
              )
              .join('\n\n'),
            data: feed.papers,
            citations: feed.papers.map((p) => ({
              owner_type: 'web',
              owner_id: p.abs_url,
              uri: p.abs_url,
              title: p.title,
            })),
          };
        },
      },
      env,
    ),
  ];
}

/** Daily digest of new submissions for the connection's saved query (cursor: newest published ms). */
export async function arxivCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  const saved = (await conn.secret('query'))?.trim();
  if (!saved) return { items: 0 };
  const category = (await conn.secret('category'))?.trim() || undefined;
  const cursor = conn.cursor.get();
  const since = cursor && /^\d+$/.test(cursor) ? Number(cursor) : Date.now() - FIRST_SYNC_LOOKBACK_MS;
  const feed = await queryArxiv(
    conn.fetch,
    { search_query: buildArxivQuery(saved, category), max_results: 100, sort: 'submitted' },
    signal,
  );
  const fresh = feed.papers
    .filter((p) => (p.published ?? 0) > since)
    .sort((a, b) => (b.published ?? 0) - (a.published ?? 0));
  if (!fresh.length) return { items: 0 };
  const newest = fresh[0]!.published!;
  const shown = fresh.slice(0, ARXIV_DIGEST_MAX);
  const content = [
    `${fresh.length} new arXiv paper${fresh.length === 1 ? '' : 's'} for "${saved}"${category ? ` in ${category}` : ''}:`,
    ...shown.map((p) => `- ${fmtPaper(p, 300)}`),
    ...(fresh.length > shown.length ? [`… and ${fresh.length - shown.length} more`] : []),
  ].join('\n');
  await sink.submit({
    app_id: conn.appId,
    connection_id: conn.connectionId,
    external_id: `arxiv:digest:${newest}`,
    content,
    uris: shown.map((p) => p.abs_url),
    priority: 'low',
    occurred_at: newest,
  });
  return { items: 1, cursor: String(newest) };
}

export const arxiv: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: ARXIV_BUNDLE_ID,
    name: 'arXiv',
    version: '1.0.0',
    description: 'Search arXiv and read paper abstracts; optionally a daily digest of new papers on your topics.',
    phosphor_icon: 'Article',
    connections: 'multi',
    install_steps: [
      {
        type: 'text',
        id: 'query',
        scope: 'connection',
        label: 'Daily digest query',
        placeholder: 'abs:"low-rank adaptation" OR ti:LoRA',
        help: 'Optional: words or arXiv syntax. New matching papers are summarised each morning.',
        optional: true,
      },
      {
        type: 'text',
        id: 'category',
        scope: 'connection',
        label: 'Category',
        placeholder: 'cs.CL',
        help: 'Optional arXiv category to restrict the digest to.',
        validator: '^[a-z-]+(\\.[A-Za-z-]+)?$',
        optional: true,
      },
    ],
    permissions_default: 'read_only',
    network: { egress: ['export.arxiv.org'] },
    categories: ['research'],
    homepage: 'https://info.arxiv.org/help/api/index.html',
    requires_internet: true,
  },
  foreground: (conn) => arxivTools(conn),
  background: { defaultSchedule: { kind: 'times', run_times: ['07:00'] }, cycle: arxivCycle },
};
