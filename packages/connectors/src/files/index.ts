import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { BuiltinApp, ConnectionCtx, ContextSink, CycleResult, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { clip, DESTRUCTIVE, defineTool, READ, ToolFailure } from '../web/kit.js';
import {
  type FileEntry,
  hasExtension,
  MAX_TEXT_BYTES,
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
export const SEARCH_MAX_BYTES = 64 * 1024 * 1024;
export const MAX_WRITE_BYTES = 2 * 1024 * 1024;

/**
 * What the watch cycle has seen per file: size, mtime and ctime (ms) plus a hash of the text it
 * submitted. A changed stat signature marks a file for re-reading; a changed hash submits it.
 * Kept in `<dataDir>/files-manifest.json` rather than an (mtime, path) cursor, because sync tools
 * (Syncthing, Obsidian Sync) keep the source device's mtime: a note edited at 10:00 that arrives at
 * 12:00 would sort before a cursor already at 11:00 and never be seen.
 */
interface ManifestEntry {
  s: number;
  m: number;
  c: number;
  /** Hash of the submitted text; '' when the file could not be read or was empty. */
  h: string;
}
interface Manifest {
  version: 1;
  root: string;
  files: Record<string, ManifestEntry>;
}

const MANIFEST_FILE = 'files-manifest.json';

async function readManifest(conn: ConnectionCtx, root: string): Promise<Manifest | null> {
  try {
    const m = JSON.parse(await readFile(join(conn.dataDir, MANIFEST_FILE), 'utf8')) as Manifest;
    return m?.version === 1 && m.root === root && m.files && typeof m.files === 'object' ? m : null;
  } catch {
    return null;
  }
}

async function writeManifest(conn: ConnectionCtx, m: Manifest): Promise<void> {
  await mkdir(conn.dataDir, { recursive: true });
  const path = join(conn.dataDir, MANIFEST_FILE);
  const tmp = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(m), {
      mode: 0o600,
      flag: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** The pre-manifest cursor ({t: mtime, p: path}); only used to seed a manifest once. */
function legacyCursor(raw: string | undefined): { t: number; p: string } | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as { t?: unknown; p?: unknown; v?: unknown };
    return c.v === undefined && typeof c.t === 'number' && typeof c.p === 'string' ? { t: c.t, p: c.p } : null;
  } catch {
    return null;
  }
}

const sameStat = (f: FileEntry, e: ManifestEntry | undefined) =>
  !!e && e.s === f.size && e.m === f.mtimeMs && e.c === f.ctimeMs;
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
          const { root, extensions } = await folder(conn);
          const abs = await resolveInside(root, a.path);
          if (!hasExtension(abs, extensions)) {
            throw new ToolFailure(`only ${extensions.map((e) => `.${e}`).join(', ')} files can be read here`);
          }
          if (!(await stat(abs)).isFile()) throw new ToolFailure(`${a.path} is not a file`);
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
          let totalBytesRead = 0;
          for (const f of files) {
            if (ctx.signal.aborted || totalBytesRead >= SEARCH_MAX_BYTES) break;
            const remaining = SEARCH_MAX_BYTES - totalBytesRead;
            let text: string;
            try {
              text = (await readText(f.abs, Math.min(MAX_TEXT_BYTES, remaining))).text;
            } catch {
              continue;
            }
            totalBytesRead += Buffer.byteLength(text, 'utf8');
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
          if (Buffer.byteLength(a.content, 'utf8') > MAX_WRITE_BYTES) {
            throw new ToolFailure(`content exceeds the ${MAX_WRITE_BYTES} byte limit`);
          }
          const { root, extensions } = await folder(conn);
          if (!hasExtension(a.path, extensions)) {
            throw new ToolFailure(`only ${extensions.map((e) => `.${e}`).join(', ')} files can be written here`);
          }
          // Refuse writing through a symlink at the target path before resolution (MD-1).
          const lexical = resolve(root, a.path.trim().replace(/^\/+/, ''));
          const lexicalStat = await lstat(lexical).catch((err: NodeJS.ErrnoException) => {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
            throw err;
          });
          if (lexicalStat?.isSymbolicLink()) {
            throw new ToolFailure(`${a.path} is a symbolic link; refusing to write through it`);
          }
          const abs = await resolveInside(root, a.path, { mustExist: false });
          // Re-check extension after canonical resolution (MD-1).
          if (!hasExtension(abs, extensions)) {
            throw new ToolFailure(`only ${extensions.map((e) => `.${e}`).join(', ')} files can be written here`);
          }
          const existing = await lstat(abs).catch((err: NodeJS.ErrnoException) => {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
            throw err;
          });
          if (existing?.isSymbolicLink()) {
            throw new ToolFailure(`${a.path} is a symbolic link; refusing to write through it`);
          }
          if (existing && !existing.isFile()) {
            throw new ToolFailure(`${a.path} is not a file`);
          }
          const exists = existing !== null;
          await mkdir(dirname(abs), { recursive: true });
          const rel = toRel(root, abs);
          if (a.mode === 'create') {
            if (exists) throw new ToolFailure(`${rel} already exists; use mode "append" or "overwrite"`);
            await writeFile(abs, a.content, {
              flag: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
            });
            return `Created ${rel}.`;
          }
          if (a.mode === 'append') {
            const sep = exists && existing.size > 0 && !a.content.startsWith('\n') ? '\n' : '';
            // O_NOFOLLOW: a symlink swapped in after the check is refused, never written through.
            const fh = await open(
              abs,
              constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
            );
            try {
              await fh.appendFile(`${sep}${a.content}`);
            } finally {
              await fh.close();
            }
            return exists ? `Appended to ${rel}.` : `Created ${rel}.`;
          }
          const tmp = `${abs}.ot-${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
          try {
            // O_EXCL | O_NOFOLLOW: never write through a link planted at the temp name; rename replaces `abs`.
            await writeFile(tmp, a.content, {
              flag: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
            });
            await rename(tmp, abs);
          } catch (err) {
            await rm(tmp, { force: true }).catch(() => undefined);
            throw err;
          }
          return exists ? `Overwrote ${rel}.` : `Created ${rel}.`;
        },
      },
      env,
    ),
  ];
}

/**
 * Watch cycle: submit new and changed notes (oldest mtime first, at most FILES_MAX_PER_CYCLE; the
 * rest follow next cycle). Changes are detected against the manifest, so notes that sync in late
 * with an old mtime are still picked up. The first cycle records every file and submits only the
 * recently changed ones (no backfill).
 */
export async function filesCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  let root: string;
  let extensions: string[];
  try {
    ({ root, extensions } = await folder(conn));
  } catch (err) {
    return { items: 0, error: (err as Error).message };
  }
  const files = (await walk(root, extensions, { signal })).sort(byTime);
  if (signal.aborted) return { items: 0 };
  let manifest = await readManifest(conn, root);
  let todo: FileEntry[];
  if (!manifest) {
    manifest = { version: 1, root, files: {} };
    const legacy = legacyCursor(conn.cursor.get());
    const since = Date.now() - FILES_FIRST_SYNC_LOOKBACK_MS;
    // Upgrading from the (mtime, path) cursor: everything up to it was handled already.
    const seen = (f: FileEntry) =>
      legacy ? f.mtimeMs < legacy.t || (f.mtimeMs === legacy.t && f.rel <= legacy.p) : false;
    todo = legacy
      ? files.filter((f) => !seen(f)).slice(0, FILES_MAX_PER_CYCLE)
      : files.filter((f) => f.mtimeMs >= since).slice(-FILES_FIRST_SYNC_MAX);
    const pending = new Set(legacy ? files.filter((f) => !seen(f)).map((f) => f.rel) : todo.map((f) => f.rel));
    // Baseline: files not submitted now count as seen (their hash is unknown until they change).
    for (const f of files) {
      if (!pending.has(f.rel)) manifest.files[f.rel] = { s: f.size, m: f.mtimeMs, c: f.ctimeMs, h: '' };
    }
  } else {
    const known = manifest.files;
    const present = new Set(files.map((f) => f.rel));
    for (const rel of Object.keys(known)) if (!present.has(rel)) delete known[rel];
    todo = files.filter((f) => !sameStat(f, known[f.rel])).slice(0, FILES_MAX_PER_CYCLE);
  }
  let items = 0;
  for (const f of todo) {
    if (signal.aborted) break;
    let text = '';
    try {
      text = (await readText(f.abs, 256 * 1024)).text;
    } catch {
      text = '';
    }
    const hash = text.trim() ? createHash('sha256').update(text).digest('hex').slice(0, 16) : '';
    const prev = manifest.files[f.rel];
    if (hash && hash !== prev?.h) {
      const note = parseNote(f.rel, text);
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
    manifest.files[f.rel] = { s: f.size, m: f.mtimeMs, c: f.ctimeMs, h: hash || (prev?.h ?? '') };
  }
  try {
    await writeManifest(conn, manifest);
  } catch (err) {
    return { items, error: `cannot save the watch state: ${(err as Error).message}` };
  }
  return { items, cursor: JSON.stringify({ v: 2, t: Date.now() }) };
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
