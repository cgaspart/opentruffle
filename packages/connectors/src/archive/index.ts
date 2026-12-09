import type { BuiltinApp, ConnectionCtx, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { ensureOk, HttpError, request, requestJson } from '../web/http.js';
import { clip, defineTool, READ, ToolFailure, WRITE } from '../web/kit.js';
import { stripTags } from '../web/providers.js';

// ---------------------------------------------------------------------------
// Internet Archive (§4.9: "Internet Archive (simple HTTP)"): item search and metadata on
// archive.org, Wayback Machine lookups (closest snapshot, capture history) and Save Page Now.
// ---------------------------------------------------------------------------

export const ARCHIVE_BUNDLE_ID = 'dev.opentruffle.archive';
export const IA_SEARCH = 'https://archive.org/advancedsearch.php';
export const IA_METADATA = 'https://archive.org/metadata';
export const WAYBACK_AVAILABLE = 'https://archive.org/wayback/available';
export const WAYBACK_CDX = 'https://web.archive.org/cdx/search/cdx';
export const WAYBACK_SAVE = 'https://web.archive.org/save';

const first = (v: unknown): string => {
  if (Array.isArray(v)) return v.length ? first(v[0]) : '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return String(v);
  return '';
};
const all = (v: unknown): string[] => (Array.isArray(v) ? v.map(first).filter(Boolean) : first(v) ? [first(v)] : []);

export interface IaDoc {
  identifier: string;
  title: string;
  mediatype: string;
  date: string;
  creator: string[];
  description: string;
  downloads: number | null;
  url: string;
}

export function parseIaSearch(body: unknown): { total: number; docs: IaDoc[] } {
  const r = ((body as { response?: { numFound?: number; docs?: Record<string, unknown>[] } })?.response ?? {}) as {
    numFound?: number;
    docs?: Record<string, unknown>[];
  };
  const docs = (r.docs ?? [])
    .map((d) => {
      const identifier = first(d.identifier);
      return {
        identifier,
        title: stripTags(first(d.title)) || identifier,
        mediatype: first(d.mediatype),
        date: first(d.date).slice(0, 10),
        creator: all(d.creator),
        description: clip(stripTags(all(d.description).join(' ')), 300),
        downloads: typeof d.downloads === 'number' ? d.downloads : null,
        url: `https://archive.org/details/${identifier}`,
      };
    })
    .filter((d) => d.identifier);
  return { total: typeof r.numFound === 'number' ? r.numFound : docs.length, docs };
}

/** `20240131120000` → `2024-01-31 12:00`. */
export const fmtTimestamp = (ts: string) =>
  ts.length >= 12 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(8, 10)}:${ts.slice(10, 12)}` : ts;

/** Accept YYYY, YYYY-MM-DD, YYYYMMDD or an ISO date; return a Wayback timestamp prefix. */
export function toWaybackTimestamp(raw: string): string {
  const digits = raw.replace(/[^0-9]/g, '');
  if (!/^\d{4,14}$/.test(digits)) throw new ToolFailure(`"${raw}" is not a date (use YYYY-MM-DD)`);
  return digits;
}

function checkUrl(raw: string): string {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    return u.toString();
  } catch {
    throw new ToolFailure(`"${raw}" is not a web address`);
  }
}

export function archiveTools(conn: ConnectionCtx): Tool[] {
  const env = { service: 'Internet Archive', conn };
  const f = conn.fetch;
  return [
    defineTool(
      {
        name: 'archive_search',
        description:
          'Search Internet Archive items (books, audio, video, software, texts). query uses archive.org search syntax (e.g. title:(apollo) AND mediatype:movies).',
        args: z.object({
          query: z.string().min(1),
          mediatype: z.enum(['texts', 'audio', 'movies', 'software', 'image', 'etree', 'data', 'web']).optional(),
          sort: z.enum(['relevance', 'downloads', 'date']).default('relevance'),
          limit: z.number().int().min(1).max(50).default(10),
        }),
        annotations: READ,
        async run(a, ctx) {
          const q = a.mediatype ? `(${a.query}) AND mediatype:${a.mediatype}` : a.query;
          const sort = a.sort === 'downloads' ? ['downloads desc'] : a.sort === 'date' ? ['date desc'] : undefined;
          const body = await requestJson<unknown>(f, IA_SEARCH, {
            query: {
              q,
              'fl[]': ['identifier', 'title', 'mediatype', 'date', 'creator', 'description', 'downloads'],
              rows: a.limit,
              page: 1,
              output: 'json',
              ...(sort ? { 'sort[]': sort } : {}),
            },
            what: 'Internet Archive',
            signal: ctx.signal,
          });
          const r = parseIaSearch(body);
          if (!r.docs.length) return { content: `Nothing on archive.org matches "${a.query}".`, data: r };
          return {
            content: `${r.total} item(s); showing ${r.docs.length}:\n${r.docs
              .map(
                (d, i) =>
                  `${i + 1}. ${d.title} [${d.mediatype}${d.date ? `, ${d.date}` : ''}]${
                    d.creator.length ? ` by ${d.creator.slice(0, 3).join(', ')}` : ''
                  }\n   ${d.url}${d.description ? `\n   ${d.description}` : ''}`,
              )
              .join('\n')}`,
            data: r,
            citations: r.docs.map((d) => ({ owner_type: 'web', owner_id: d.url, uri: d.url, title: d.title })),
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'archive_item',
        description: 'Metadata and file list for an Internet Archive item by identifier or archive.org/details URL.',
        args: z.object({ identifier: z.string().min(1) }),
        annotations: READ,
        async run(a, ctx) {
          const id = /archive\.org\/details\/([^/?#]+)/.exec(a.identifier)?.[1] ?? a.identifier.trim();
          if (!/^[A-Za-z0-9._-]{1,200}$/.test(id) || id === '.' || id === '..')
            throw new ToolFailure(`"${a.identifier}" is not an archive.org identifier`);
          const body = await requestJson<{
            metadata?: Record<string, unknown>;
            files?: { name: string; format?: string; size?: string; source?: string }[];
            item_size?: number;
            is_dark?: boolean;
          }>(f, `${IA_METADATA}/${encodeURIComponent(id)}`, { what: 'Internet Archive', signal: ctx.signal });
          if (!body?.metadata) throw new ToolFailure(`archive.org has no item "${id}"`);
          const m = body.metadata;
          const files = (body.files ?? []).filter((x) => x.source === 'original' || !x.source);
          const url = `https://archive.org/details/${id}`;
          const lines = [
            `${stripTags(first(m.title)) || id} (${first(m.mediatype)})`,
            url,
            ...(all(m.creator).length ? [`Creator: ${all(m.creator).join(', ')}`] : []),
            ...(first(m.date) ? [`Date: ${first(m.date)}`] : []),
            ...(all(m.subject).length ? [`Subjects: ${all(m.subject).slice(0, 12).join(', ')}`] : []),
            ...(first(m.licenseurl) ? [`License: ${first(m.licenseurl)}`] : []),
            '',
            clip(stripTags(all(m.description).join(' ')), 1500),
            '',
            `Files (${files.length}):`,
            ...files
              .slice(0, 25)
              .map(
                (x) =>
                  `- ${x.name}${x.format ? ` (${x.format}` : ''}${x.size ? `, ${x.size} B` : ''}${x.format ? ')' : ''} https://archive.org/download/${id}/${encodeURIComponent(x.name)}`,
              ),
            ...(files.length > 25 ? [`… ${files.length - 25} more`] : []),
          ];
          return { content: lines.join('\n'), data: body, citations: [{ owner_type: 'web', owner_id: url, uri: url }] };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'wayback_lookup',
        description:
          'Find the Wayback Machine snapshot of a URL closest to a date (default: the most recent), or list its captures with history=true.',
        args: z.object({
          url: z.string().min(1),
          date: z.string().optional().describe('YYYY-MM-DD (or YYYY)'),
          history: z.boolean().default(false),
          limit: z.number().int().min(1).max(100).default(20),
        }),
        annotations: READ,
        async run(a, ctx) {
          const target = checkUrl(a.url);
          if (a.history) {
            const rows =
              (await requestJson<string[][]>(f, WAYBACK_CDX, {
                query: {
                  url: target,
                  output: 'json',
                  fl: 'timestamp,original,statuscode,mimetype',
                  collapse: 'timestamp:8',
                  limit: -a.limit,
                  ...(a.date ? { to: toWaybackTimestamp(a.date) } : {}),
                },
                what: 'Wayback Machine',
                timeoutMs: 45_000,
                signal: ctx.signal,
              })) ?? [];
            const captures = rows
              .slice(1)
              .map(([timestamp, original, status, mime]) => ({
                timestamp: timestamp ?? '',
                url: `https://web.archive.org/web/${timestamp}/${original}`,
                status: status ?? '',
                mime: mime ?? '',
              }))
              .reverse();
            if (!captures.length) return { content: `The Wayback Machine has no captures of ${target}.`, data: [] };
            return {
              content: `${captures.length} capture(s) of ${target}, newest first:\n${captures
                .map((c) => `${fmtTimestamp(c.timestamp)}  ${c.status}  ${c.url}`)
                .join('\n')}`,
              data: captures,
            };
          }
          const body = await requestJson<{
            archived_snapshots?: { closest?: { available: boolean; url: string; timestamp: string; status: string } };
          }>(f, WAYBACK_AVAILABLE, {
            query: { url: target, ...(a.date ? { timestamp: toWaybackTimestamp(a.date) } : {}) },
            what: 'Wayback Machine',
            signal: ctx.signal,
          });
          const c = body?.archived_snapshots?.closest;
          if (!c?.available) {
            return {
              content: `The Wayback Machine has no snapshot of ${target}. wayback_save can capture it now.`,
              data: null,
            };
          }
          const snap = { url: c.url.replace(/^http:/, 'https:'), timestamp: c.timestamp, status: c.status };
          return {
            content: `Snapshot of ${target} from ${fmtTimestamp(c.timestamp)} (HTTP ${c.status}): ${snap.url}`,
            data: snap,
            citations: [{ owner_type: 'web', owner_id: snap.url, uri: snap.url, title: `Wayback: ${target}` }],
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'wayback_save',
        description: 'Ask the Wayback Machine to capture a public URL now (Save Page Now). Returns the snapshot URL.',
        args: z.object({ url: z.string().min(1) }),
        annotations: WRITE,
        async run(a, ctx) {
          const target = checkUrl(a.url);
          ctx.progress('Capturing with the Wayback Machine (this can take a minute)');
          const res = await request(f, `${WAYBACK_SAVE}/${target}`, {
            redirect: 'manual',
            timeoutMs: 120_000,
            signal: ctx.signal,
          });
          const loc = res.headers.get('content-location') ?? res.headers.get('location');
          if (loc && /\/web\/\d{8,14}/.test(loc)) {
            await res.body?.cancel().catch(() => undefined);
            const snapshot = new URL(loc, 'https://web.archive.org').toString();
            return { content: `Saved: ${snapshot}`, data: { url: target, snapshot } };
          }
          if (res.status === 429) {
            await res.body?.cancel().catch(() => undefined);
            throw new HttpError(
              429,
              'Save Page Now is rate limited for anonymous captures; try again in a few minutes',
            );
          }
          await ensureOk(res, 'Wayback Machine');
          await res.body?.cancel().catch(() => undefined);
          return {
            content: `The Wayback Machine accepted ${target}; the capture may take a few minutes to appear (check with wayback_lookup).`,
            data: { url: target, snapshot: null },
          };
        },
      },
      env,
    ),
  ];
}

export const archive: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: ARCHIVE_BUNDLE_ID,
    name: 'Internet Archive',
    version: '1.0.0',
    description: 'Search archive.org collections, look up Wayback Machine snapshots and save pages.',
    phosphor_icon: 'Archive',
    connections: 'single',
    install_steps: [
      {
        type: 'welcome',
        markdown: 'Internet Archive is ready: ask me to find books, recordings or old versions of web pages.',
      },
    ],
    permissions_default: 'read_only',
    network: { egress: ['archive.org', 'web.archive.org'] },
    categories: ['research', 'reference'],
    homepage: 'https://archive.org/developers/',
    requires_internet: true,
  },
  foreground: (conn) => archiveTools(conn),
};
