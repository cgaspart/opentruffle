import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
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
  /** Status change time: any local write or rename updates it, sync tools cannot backdate it. */
  ctimeMs: number;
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

const SENSITIVE_FIXED_ROOTS = [
  '/etc',
  '/private/etc',
  '/var/lib/opentruffle',
  '/private/var/lib/opentruffle',
  '/proc',
  '/sys',
];

async function isSensitiveRoot(realPath: string): Promise<boolean> {
  const normalized = realPath === '/' ? '/' : realPath.replace(/\/+$/, '');
  if (normalized === '/') return true;
  const blocked = [...SENSITIVE_FIXED_ROOTS];
  const home = process.env.HOME;
  if (home) {
    for (const sub of ['.ssh', '.gnupg']) {
      const candidate = resolve(home, sub);
      blocked.push(candidate);
      try {
        blocked.push(await realpath(candidate));
      } catch {
        // directory may not exist
      }
    }
  }
  return blocked.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

/** Resolve the configured root folder (must exist, be a directory, and not be a sensitive system root). */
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
  if (await isSensitiveRoot(real)) {
    throw new ToolFailure(`refusing to connect sensitive system folder ${real}`);
  }
  return real;
}

const within = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** A path segment the tools never touch: hidden entries (dotfiles, .git, .obsidian, …) and SKIP_DIRS. */
const isHiddenSegment = (part: string) => part.startsWith('.') || SKIP_DIRS.has(part);

function assertVisible(root: string, abs: string, rel: string) {
  const inner = relative(root, abs);
  if (!inner) return;
  for (const part of inner.split(sep)) {
    if (isHiddenSegment(part)) throw new ToolFailure(`${rel} is inside ${part}, which is not accessible`);
  }
}

const lstatOrNull = (p: string) =>
  lstat(p).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  });

/**
 * Resolve a user/model-supplied path inside the root. Hidden entries (any segment starting with
 * a dot, as in `walk`) are refused, before and after following symlinks; symlinks must stay
 * inside the root. `mustExist: false` allows a new file whose parent folder may not exist yet;
 * then no existing component may be a dangling symlink (a write would follow it out of the root).
 */
export async function resolveInside(root: string, rel: string, o: { mustExist?: boolean } = {}): Promise<string> {
  const cleaned = rel.trim().replace(/^\/+/, '');
  const abs = resolve(root, cleaned);
  if (!within(root, abs)) throw new ToolFailure(`${rel} is outside the connected folder`);
  assertVisible(root, abs, rel);
  let real: string | null = null;
  try {
    real = await realpath(abs);
  } catch {
    real = null;
  }
  if (real !== null) {
    if (!within(root, real)) throw new ToolFailure(`${rel} links outside the connected folder`);
    assertVisible(root, real, rel);
    return real;
  }
  if (o.mustExist !== false) throw new ToolFailure(`${rel} does not exist`);
  // New file: walk the existing components; each symlink must resolve inside the root.
  let cur = root;
  for (const part of relative(root, abs).split(sep)) {
    cur = join(cur, part);
    const st = await lstatOrNull(cur);
    if (!st) break;
    if (!st.isSymbolicLink()) continue;
    let target: string;
    try {
      target = await realpath(cur);
    } catch {
      throw new ToolFailure(`${rel} goes through a broken link (${toRel(root, cur)}); refusing to write through it`);
    }
    if (!within(root, target)) throw new ToolFailure(`${rel} links outside the connected folder`);
    assertVisible(root, target, rel);
  }
  return abs;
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
          out.push({
            rel: toRel(root, abs),
            abs,
            size: st.size,
            mtimeMs: Math.floor(st.mtimeMs),
            ctimeMs: Math.floor(st.ctimeMs),
          });
        } catch {
          // vanished between readdir and stat
        }
      }
    }
  };
  await visit(start, 0);
  return out;
}

/** Whether `p` has one of the extensions (lower-case, without the dot). */
export const hasExtension = (p: string, extensions: readonly string[]) =>
  extensions.includes(extname(p).slice(1).toLowerCase());

/**
 * Read up to `maxBytes` of a regular file as UTF-8; refuses binary content and anything that is
 * not a regular file. Opened non-blocking so a FIFO or device cannot hang the read.
 */
export async function readText(abs: string, maxBytes = MAX_TEXT_BYTES): Promise<{ text: string; truncated: boolean }> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new ToolFailure(`${basename(abs)} is not a regular file`);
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
