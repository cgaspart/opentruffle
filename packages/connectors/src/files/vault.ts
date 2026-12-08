import { open, readdir, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ToolFailure } from '../web/kit.js';

// ---------------------------------------------------------------------------
// Folder access for the Files/Obsidian connector: path containment, a bounded recursive walk,
// text detection, and Obsidian-aware note parsing (front matter, tags, [[wikilinks]]).
// ---------------------------------------------------------------------------

export const DEFAULT_EXTENSIONS = ['md', 'markdown', 'txt', 'org', 'rst', 'csv', 'json', 'yaml', 'yml', 'tex'];
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_DEPTH = 16;
const MAX_ENTRIES = 50_000;
/** Directories never walked: tool state, VCS, trash and dependency trees. */
const SKIP_DIRS = new Set(['.obsidian', '.trash', '.git', '.hg', '.svn', 'node_modules', '.stfolder', '.stversions']);

export interface FileEntry {
  /** Path relative to the root, with forward slashes. */
  rel: string;
  abs: string;
  size: number;
  mtimeMs: number;
}

/** Parse the `extensions` answer ("md, txt") into lower-case extensions without dots. */
export function parseExtensions(raw: string | undefined): string[] {
  const list = (raw ?? '')
    .split(/[,\s]+/)
    .map((e) =>
      e
        .trim()
        .replace(/^\*?\./, '')
        .toLowerCase(),
    )
    .filter(Boolean);
  return list.length ? [...new Set(list)] : DEFAULT_EXTENSIONS;
}

/** Resolve the configured root folder (must exist and be a directory). */
export async function resolveRoot(raw: string | undefined): Promise<string> {
  const p = raw?.trim();
  if (!p) throw new ToolFailure('no folder is configured for this connection; reconnect it in Settings → Apps.');
  const expanded = p.replace(/^~(?=$|\/)/, process.env.HOME ?? '~');
  if (!isAbsolute(expanded)) throw new ToolFailure(`the folder must be an absolute path (got ${p})`);
  let real: string;
  try {
    real = await realpath(expanded);
  } catch {
    throw new ToolFailure(`the folder ${expanded} does not exist or cannot be read by opentruffle`);
  }
  if (!(await stat(real)).isDirectory()) throw new ToolFailure(`${expanded} is not a folder`);
  return real;
}

const within = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/**
 * Resolve a user/model-supplied path inside the root. Symlinks are followed and must stay inside
 * the root; `mustExist: false` allows a new file whose parent folder may not exist yet.
 */
export async function resolveInside(root: string, rel: string, o: { mustExist?: boolean } = {}): Promise<string> {
  const cleaned = rel.trim().replace(/^\/+/, '');
  const abs = resolve(root, cleaned);
  if (!within(root, abs)) throw new ToolFailure(`${rel} is outside the connected folder`);
  for (const part of relative(root, abs).split(sep)) {
    if (SKIP_DIRS.has(part)) throw new ToolFailure(`${rel} is inside ${part}, which is not accessible`);
  }
  try {
    const real = await realpath(abs);
    if (!within(root, real)) throw new ToolFailure(`${rel} links outside the connected folder`);
    return real;
  } catch (err) {
    if (err instanceof ToolFailure) throw err;
    if (o.mustExist !== false) throw new ToolFailure(`${rel} does not exist`);
    // New file: the nearest existing ancestor must resolve inside the root.
    let dir = abs;
    for (;;) {
      const parent = resolve(dir, '..');
      if (parent === dir) break;
      dir = parent;
      try {
        const real = await realpath(dir);
        if (!within(root, real)) throw new ToolFailure(`${rel} links outside the connected folder`);
        break;
      } catch (e) {
        if (e instanceof ToolFailure) throw e;
      }
    }
    return abs;
  }
}

export const toRel = (root: string, abs: string) => relative(root, abs).split(sep).join('/');

/** Walk the folder for files with the given extensions (hidden entries skipped, bounded). */
export async function walk(
  root: string,
  extensions: readonly string[],
  o: { under?: string; signal?: AbortSignal } = {},
): Promise<FileEntry[]> {
  const exts = new Set(extensions);
  const out: FileEntry[] = [];
  let seen = 0;
  const start = o.under ?? root;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || seen > MAX_ENTRIES || o.signal?.aborted) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) return;
      if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) await visit(abs, depth + 1);
      else if (e.isFile() && exts.has(extname(e.name).slice(1).toLowerCase())) {
        try {
          const st = await stat(abs);
          out.push({ rel: toRel(root, abs), abs, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch {
          // vanished between readdir and stat
        }
      }
    }
  };
  await visit(start, 0);
  return out;
}

/** Read up to `maxBytes` of a file as UTF-8; refuses binary content. */
export async function readText(abs: string, maxBytes = MAX_TEXT_BYTES): Promise<{ text: string; truncated: boolean }> {
  const fh = await open(abs, 'r');
  try {
    const st = await fh.stat();
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const { bytesRead } = await fh.read(buf, 0, len, 0);
    const data = buf.subarray(0, bytesRead);
    if (data.subarray(0, 8000).includes(0)) throw new ToolFailure(`${basename(abs)} is a binary file`);
    return { text: data.toString('utf8'), truncated: st.size > maxBytes };
  } finally {
    await fh.close();
  }
}

export interface NoteInfo {
  title: string;
  tags: string[];
  links: string[];
  /** Body without the front matter. */
  body: string;
  frontmatter: Record<string, string>;
}

/** Obsidian-flavoured parsing: YAML-ish front matter (flat keys), #tags, [[wikilinks]], first heading. */
export function parseNote(rel: string, text: string): NoteInfo {
  let body = text;
  const frontmatter: Record<string, string> = {};
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (fm) {
    body = text.slice(fm[0].length);
    let key: string | null = null;
    for (const line of fm[1]!.split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (kv) {
        key = kv[1]!;
        frontmatter[key] = kv[2]!.trim();
      } else if (key && /^\s*-\s+/.test(line)) {
        const item = line.replace(/^\s*-\s+/, '').trim();
        frontmatter[key] = frontmatter[key] ? `${frontmatter[key]}, ${item}` : item;
      }
    }
  }
  const tags = new Set<string>();
  for (const t of (frontmatter.tags ?? frontmatter.tag ?? '').replace(/^\[|\]$/g, '').split(/[,\s]+/)) {
    const v = t
      .replace(/^#/, '')
      .replace(/^["']|["']$/g, '')
      .trim();
    if (v) tags.add(v);
  }
  const withoutCode = body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  for (const m of withoutCode.matchAll(/(?:^|\s)#([A-Za-z][\w/-]*)/g)) tags.add(m[1]!);
  const links = [
    ...new Set([...withoutCode.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)].map((m) => m[1]!.trim())),
  ];
  const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
  const title = frontmatter.title?.replace(/^["']|["']$/g, '') || heading || basename(rel).replace(/\.[^.]+$/, '');
  return { title, tags: [...tags], links, body, frontmatter };
}
