import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { clip, DESTRUCTIVE, defineTool, READ, ToolFailure } from '../web/kit.js';
import {
  type FileEntry,
  parseExtensions,
  parseNote,
  readText,
  resolveInside,
  resolveRoot,
  toRel,
  walk,
} from './vault.js';

// ---------------------------------------------------------------------------
// Files / Obsidian (§4.9: "Files/Obsidian (folder watch)"). A connection is one folder on the
// box (an Obsidian vault, a synced notes folder). Tools list, read, search and write notes;
// the background cycle watches the folder and submits changed notes as context (A2).
// ---------------------------------------------------------------------------

export const FILES_BUNDLE_ID = 'dev.opentruffle.files';
/** Notes submitted per cycle; the rest follow on the next cycle (oldest first). */
export const FILES_MAX_PER_CYCLE = 50;
/** First cycle: only notes changed this recently, newest first, at most this many. */
export const FILES_FIRST_SYNC_LOOKBACK_MS = 3 * 86_400_000;
export const FILES_FIRST_SYNC_MAX = 20;
const EXCERPT_CHARS = 3_000;
const SEARCH_MAX_FILES = 5_000;

interface Cursor {
  t: number;
  p: string;
}

function parseCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as Cursor;
    return typeof c.t === 'number' && typeof c.p === 'string' ? c : null;
  } catch {
    return null;
  }
}

const after = (f: FileEntry, c: Cursor) => f.mtimeMs > c.t || (f.mtimeMs === c.t && f.rel > c.p);
const byTime = (a: FileEntry, b: FileEntry) => a.mtimeMs - b.mtimeMs || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);

async function folder(conn: ConnectionCtx) {
  const root = await resolveRoot(await conn.secret('path'));
  const extensions = parseExtensions(await conn.secret('extensions'));
  return { root, extensions };
}

const fmtTime = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

export function filesTools(conn: ConnectionCtx): Tool[] {
  const env = { service: 'Files', conn };
  return [
    defineTool(
      {
        name: 'files_list',
        description:
          'List notes and text files in the connected folder (or a subfolder), most recently changed first unless sort is "name".',
        args: z.object({
          path: z.string().optional().describe('Subfolder relative to the connected folder'),
          sort: z.enum(['recent', 'name']).default('recent'),
          limit: z.number().int().min(1).max(500).default(50),
        }),
        annotations: READ,
        async run(a, ctx) {
          const { root, extensions } = await folder(conn);
          const under = a.path ? await resolveInside(root, a.path) : root;
          const files = await walk(root, extensions, { under, signal: ctx.signal });
          files.sort(a.sort === 'name' ? (x, y) => x.rel.localeCompare(y.rel) : (x, y) => y.mtimeMs - x.mtimeMs);
          const shown = files.slice(0, a.limit);
          const lines = shown.map((f) => `${f.rel}  (${fmtTime(f.mtimeMs)}, ${f.size} B)`);
          if (files.length > shown.length) lines.push(`… ${files.length - shown.length} more`);
          return {
            content: lines.length ? lines.join('\n') : 'No matching files.',
            data: shown.map(({ rel, size, mtimeMs }) => ({ path: rel, size, modified_at: mtimeMs })),
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'files_read',
        description:
          'Read a note or text file from the connected folder. For Markdown notes also returns the title, tags and [[links]].',
        args: z.object({
          path: z.string().min(1),
          max_chars: z.number().int().min(100).max(200_000).default(20_000),
        }),
        annotations: READ,
        async run(a) {
          const { root } = await folder(conn);
          const abs = await resolveInside(root, a.path);
          const { text, truncated } = await readText(abs);
          const rel = toRel(root, abs);
          const note = parseNote(rel, text);
          const head = [`# ${note.title}`, `path: ${rel}`];
          if (note.tags.length) head.push(`tags: ${note.tags.join(', ')}`);
          if (note.links.length) head.push(`links: ${note.links.slice(0, 30).join(', ')}`);
          const clipped = text.length > a.max_chars;
          const body = clipped ? text.slice(0, a.max_chars) : text;
          return {
            content: `${head.join('\n')}\n\n${body}${
              clipped || truncated ? `\n\n[truncated: ${a.max_chars} of ${text.length}+ characters shown]` : ''
            }`,
            data: { path: rel, title: note.title, tags: note.tags, links: note.links, frontmatter: note.frontmatter },
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'files_search',
        description:
          'Full-text search over the connected folder. Every word of the query must appear in the file (or its name); returns paths with matching lines.',
        args: z.object({
          query: z.string().min(1),
          path: z.string().optional().describe('Limit to a subfolder'),
          limit: z.number().int().min(1).max(50).default(10),
        }),
        annotations: READ,
        async run(a, ctx) {
          const { root, extensions } = await folder(conn);
          const under = a.path ? await resolveInside(root, a.path) : root;
          const terms = a.query
            .toLowerCase()
            .split(/\s+/)
            .map((t) => t.replace(/^["']|["']$/g, ''))
            .filter(Boolean);
          if (!terms.length) throw new ToolFailure('the query is empty');
          const files = (await walk(root, extensions, { under, signal: ctx.signal }))
            .sort((x, y) => y.mtimeMs - x.mtimeMs)
            .slice(0, SEARCH_MAX_FILES);
          const hits: { rel: string; score: number; lines: string[]; mtimeMs: number }[] = [];
          for (const f of files) {
            if (ctx.signal.aborted) break;
            let text: string;
            try {
              text = (await readText(f.abs)).text;
            } catch {
              continue;
            }
            const lower = text.toLowerCase();
            const name = f.rel.toLowerCase();
            if (!terms.every((t) => lower.includes(t) || name.includes(t))) continue;
            let score = 0;
            for (const t of terms) {
              if (name.includes(t)) score += 5;
              let i = lower.indexOf(t);
              let n = 0;
              while (i >= 0 && n < 50) {
                n++;
                i = lower.indexOf(t, i + t.length);
              }
              score += Math.log2(1 + n);
            }
            const lines: string[] = [];
            const src = text.split(/\r?\n/);
            for (let i = 0; i < src.length && lines.length < 3; i++) {
              const l = src[i]!.toLowerCase();
              if (terms.some((t) => l.includes(t))) lines.push(`  ${i + 1}: ${clip(src[i]!.trim(), 200)}`);
            }
            hits.push({ rel: f.rel, score, lines, mtimeMs: f.mtimeMs });
          }
          hits.sort((x, y) => y.score - x.score || y.mtimeMs - x.mtimeMs);
          const top = hits.slice(0, a.limit);
          if (!top.length) return { content: `Nothing in the folder matches "${a.query}".`, data: [] };
          return {
            content: top.map((h) => [h.rel, ...h.lines].join('\n')).join('\n\n'),
            data: top.map((h) => ({ path: h.rel, score: Number(h.score.toFixed(3)), lines: h.lines })),
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'files_write',
        description:
          'Create a note, append to one, or overwrite one in the connected folder. mode "create" fails if the file exists; "append" adds to the end (creating the file if needed).',
        args: z.object({
          path: z.string().min(1),
          content: z.string(),
          mode: z.enum(['create', 'append', 'overwrite']).default('create'),
        }),
        annotations: DESTRUCTIVE,
        async run(a) {
          const { root, extensions } = await folder(conn);
          const ext = extname(a.path).slice(1).toLowerCase();
          if (!extensions.includes(ext)) {
            throw new ToolFailure(`only ${extensions.map((e) => `.${e}`).join(', ')} files can be written here`);
          }
          const abs = await resolveInside(root, a.path, { mustExist: false });
          const exists = await stat(abs).then(
            (s) => {
              if (!s.isFile()) throw new ToolFailure(`${a.path} is not a file`);
              return true;
            },
            (err: unknown) => {
              if (err instanceof ToolFailure) throw err;
              return false;
            },
          );
          await mkdir(dirname(abs), { recursive: true });
          const rel = toRel(root, abs);
          if (a.mode === 'create') {
            if (exists) throw new ToolFailure(`${rel} already exists; use mode "append" or "overwrite"`);
            await writeFile(abs, a.content, { flag: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY });
            return `Created ${rel}.`;
          }
          if (a.mode === 'append') {
            const sep = exists && (await stat(abs)).size > 0 && !a.content.startsWith('\n') ? '\n' : '';
            await appendFile(abs, `${sep}${a.content}`);
            return exists ? `Appended to ${rel}.` : `Created ${rel}.`;
          }
          const tmp = `${abs}.ot-${process.pid}.tmp`;
          await writeFile(tmp, a.content);
          await rename(tmp, abs);
          return exists ? `Overwrote ${rel}.` : `Created ${rel}.`;
        },
      },
      env,
    ),
  ];
}

/** Watch cycle: submit notes changed since the cursor (mtime, path), oldest first. */
export async function filesCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  let root: string;
  let extensions: string[];
  try {
    ({ root, extensions } = await folder(conn));
  } catch (err) {
    return { items: 0, error: (err as Error).message };
  }
  const files = (await walk(root, extensions, { signal })).sort(byTime);
  const cursor = parseCursor(conn.cursor.get());
  let todo: FileEntry[];
  if (!cursor) {
    const since = Date.now() - FILES_FIRST_SYNC_LOOKBACK_MS;
    todo = files.filter((f) => f.mtimeMs >= since).slice(-FILES_FIRST_SYNC_MAX);
  } else {
    todo = files.filter((f) => after(f, cursor)).slice(0, FILES_MAX_PER_CYCLE);
  }
  let items = 0;
  let processed: FileEntry | null = null;
  for (const f of todo) {
    if (signal.aborted) break;
    processed = f;
    let text: string;
    try {
      text = (await readText(f.abs, 256 * 1024)).text;
    } catch {
      continue;
    }
    if (!text.trim()) continue;
    const note = parseNote(f.rel, text);
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
    const head = [`Note "${note.title}" (${f.rel}) changed in ${conn.label}.`];
    if (note.tags.length) head.push(`Tags: ${note.tags.join(', ')}`);
    await sink.submit({
      app_id: conn.appId,
      connection_id: conn.connectionId,
      external_id: `file:${f.rel}:${hash}`,
      content: `${head.join('\n')}\n\n${clip(note.body, EXCERPT_CHARS)}`,
      uris: [`file://${encodeURI(f.abs)}`],
      priority: 'low',
      occurred_at: f.mtimeMs,
    });
    items++;
  }
  // The first cycle starts the watch at the newest file (older notes are not backfilled); later
  // cycles resume after the last note handled, so an interrupted cycle picks up where it stopped.
  const newest = files.at(-1);
  const finalCursor: Cursor | null = !cursor
    ? newest
      ? { t: newest.mtimeMs, p: newest.rel }
      : null
    : processed
      ? { t: processed.mtimeMs, p: processed.rel }
      : cursor;
  return finalCursor ? { items, cursor: JSON.stringify(finalCursor) } : { items };
}

export const files: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: FILES_BUNDLE_ID,
    name: 'Files & Obsidian',
    version: '1.0.0',
    description:
      'Read, search and write notes in a folder on the box (an Obsidian vault or any notes folder); changed notes become context.',
    phosphor_icon: 'FolderOpen',
    connections: 'multi',
    install_steps: [
      {
        type: 'text',
        id: 'path',
        scope: 'connection',
        label: 'Folder',
        placeholder: '/home/me/Obsidian/Vault',
        help: 'Absolute path of the folder on the opentruffle box. The opentruffle user must be able to read it (and write it, if you allow writes). Sync it with Syncthing or Obsidian Sync.',
        validator: '^(/|~/).+',
      },
      {
        type: 'text',
        id: 'extensions',
        scope: 'connection',
        label: 'File types',
        placeholder: 'md, txt',
        help: 'Comma-separated extensions to include (default: md, markdown, txt, org, rst, csv, json, yaml, yml, tex).',
        optional: true,
      },
      { type: 'welcome', markdown: "Folder connected. I'll keep up with notes as they change." },
    ],
    permissions_default: 'read_only',
    categories: ['notes', 'files'],
    homepage: 'https://obsidian.md',
    requires_internet: false,
  },
  foreground: (conn) => filesTools(conn),
  background: { defaultSchedule: { kind: 'interval', every: '15m' }, cycle: filesCycle },
};
