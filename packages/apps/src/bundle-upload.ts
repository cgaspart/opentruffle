import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  APP_BUNDLE_MAX_BYTES,
  APP_BUNDLE_MAX_FILES,
  APP_BUNDLE_MAX_UNPACKED_BYTES,
  type AppBundleUploaded,
} from '@opentruffle/shared';
import { MANIFEST_FILENAMES, readManifestDir } from './manifest.js';

/**
 * `POST /apps/bundles` (`ot apps deploy` to a remote box): an app directory sent as a tar or
 * tar.gz, unpacked into `<apps>/uploads/<sha256>/` and installed with `{kind: 'upload', source:
 * 'upload:<sha256>'}`. An upload is untrusted code like a git checkout: outside dev mode it must
 * build or pull a container (installer.ts).
 *
 * The extractor is deliberately small: regular files and directories only (no symlinks, hard
 * links, devices or FIFOs), relative paths without `..`, and caps on archive size, unpacked size
 * and entry count. Nothing is written outside the destination, and a rejected archive leaves
 * nothing behind.
 */

export class BundleError extends Error {
  override name = 'BundleError';
  constructor(
    message: string,
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
  }
}

interface Entry {
  path: string;
  dir: boolean;
  mode: number;
  data: Buffer;
}

const BLOCK = 512;

function field(h: Buffer, off: number, len: number): string {
  const s = h.subarray(off, off + len);
  const nul = s.indexOf(0);
  return s.subarray(0, nul < 0 ? len : nul).toString('utf8');
}

function octal(h: Buffer, off: number, len: number): number {
  const s = field(h, off, len).trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw new BundleError('malformed tar header');
  return Number.parseInt(s, 8);
}

/** `key=value` records of a pax extended header. */
function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let off = 0;
  while (off < data.length) {
    const sp = data.indexOf(0x20, off);
    if (sp < 0) break;
    const len = Number.parseInt(data.subarray(off, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || off + len > data.length) throw new BundleError('malformed pax header');
    const rec = data.subarray(sp + 1, off + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out.set(rec.slice(0, eq), rec.slice(eq + 1));
    off += len;
  }
  return out;
}

/** A safe relative path, or null for the archive root (`.`, `./`). Throws on anything else. */
export function safeEntryPath(raw: string): string | null {
  if (raw.includes('\0') || raw.includes('\\')) throw new BundleError(`unsafe path in bundle: ${raw}`);
  if (raw.startsWith('/')) throw new BundleError(`absolute path in bundle: ${raw}`);
  const parts = raw.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.some((p) => p === '..')) throw new BundleError(`path escapes the bundle: ${raw}`);
  if (!parts.length) return null;
  const p = posix.join(...parts);
  if (p.length > 1024) throw new BundleError('path too long in bundle');
  return p;
}

/** Parse a (possibly gzipped) tar archive into entries, enforcing the upload limits. */
export function parseBundle(archive: Buffer): Entry[] {
  if (archive.length > APP_BUNDLE_MAX_BYTES) throw new BundleError('bundle too large', 413);
  let tar = archive;
  if (archive[0] === 0x1f && archive[1] === 0x8b) {
    try {
      // Headers add at most one block per entry, plus padding.
      tar = gunzipSync(archive, {
        maxOutputLength: APP_BUNDLE_MAX_UNPACKED_BYTES + (APP_BUNDLE_MAX_FILES + 2) * 2 * BLOCK,
      });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE')
        throw new BundleError('bundle unpacks too large', 413);
      throw new BundleError('bundle is not a valid gzip archive');
    }
  }
  const entries: Entry[] = [];
  let total = 0;
  let off = 0;
  let longName: string | null = null;
  let pax: Map<string, string> | null = null;
  while (off + BLOCK <= tar.length) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    const sum = h.reduce((acc, b, i) => acc + (i >= 148 && i < 156 ? 32 : b), 0);
    if (octal(h, 148, 8) !== sum) throw new BundleError('bundle is not a tar archive (bad header checksum)');
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] ?? 0);
    const dataStart = off + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new BundleError('truncated tar archive');
    const data = tar.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x') {
      pax = paxRecords(data);
      continue;
    }
    if (type === 'g') continue; // global pax header: nothing we use
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const prefix = field(h, 345, 155);
    const name = pax?.get('path') ?? longName ?? (prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100));
    pax = null;
    longName = null;
    const isDir = type === '5' || (type === '0' && name.endsWith('/') && size === 0);
    const isFile = !isDir && (type === '0' || type === '\0' || type === '7');
    if (!isDir && !isFile) {
      throw new BundleError(`unsupported entry in bundle (links, devices and FIFOs are not allowed): ${name}`);
    }
    const path = safeEntryPath(name);
    if (path === null) continue;
    if (entries.length >= APP_BUNDLE_MAX_FILES) throw new BundleError('too many files in bundle', 413);
    total += size;
    if (total > APP_BUNDLE_MAX_UNPACKED_BYTES) throw new BundleError('bundle unpacks too large', 413);
    entries.push({ path, dir: isDir, mode: octal(h, 100, 8), data: isDir ? Buffer.alloc(0) : Buffer.from(data) });
  }
  return entries;
}

/** Map filesystem path-collision errors (e.g. file `a` and `a/b`) to 400 BundleError (N-MD-6). */
function isFsCollisionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOTDIR' || code === 'EISDIR' || code === 'EEXIST' || code === 'ENAMETOOLONG';
}

/** Write entries under `dest` (which must not exist yet). */
function writeEntries(dest: string, entries: Entry[]): number {
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  let files = 0;
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.path)) throw new BundleError(`duplicate path in bundle: ${e.path}`);
    seen.add(e.path);
    const target = join(dest, ...e.path.split('/'));
    try {
      if (e.dir) {
        mkdirSync(target, { recursive: true, mode: 0o755 });
        continue;
      }
      mkdirSync(join(target, '..'), { recursive: true, mode: 0o755 });
      // `wx`: never follow or replace something already there.
      writeFileSync(target, e.data, { flag: 'wx', mode: e.mode & 0o111 ? 0o755 : 0o644 });
      files++;
    } catch (err) {
      if (isFsCollisionError(err)) {
        throw new BundleError(`conflicting file and directory paths in bundle: ${e.path}`);
      }
      throw err;
    }
  }
  return files;
}

/** The directory holding the manifest: the root, or a single top-level folder (a `git archive --prefix` tarball). */
export function bundleRoot(dir: string): string {
  if (MANIFEST_FILENAMES.some((n) => existsSync(join(dir, n)))) return dir;
  const top = readdirSync(dir);
  if (top.length === 1 && top[0] && statSync(join(dir, top[0])).isDirectory()) {
    const inner = join(dir, top[0]);
    if (MANIFEST_FILENAMES.some((n) => existsSync(join(inner, n)))) return inner;
  }
  throw new BundleError(`no ${MANIFEST_FILENAMES[0]} at the top of the bundle`);
}

export const uploadsDir = (appsDir: string) => join(appsDir, 'uploads');

/** The unpacked directory of an upload (`upload:<sha256>` or the bare hash), or null when unknown. */
export function uploadedBundleDir(appsDir: string, source: string): string | null {
  const m = /^(?:upload:)?([0-9a-f]{64})$/.exec(source.trim());
  if (!m?.[1]) return null;
  const dir = join(uploadsDir(appsDir), m[1]);
  return existsSync(dir) ? bundleRoot(dir) : null;
}

const MAX_UPLOAD_BUNDLES = 32;
const UPLOAD_BUNDLE_TTL_MS = 24 * 3600_000;

/** Prune expired or excess uploaded bundle directories (LRU + TTL, N-MD-6). */
export function pruneUploadsDir(appsDir: string, keepSha256?: string, now = Date.now()): void {
  const root = uploadsDir(appsDir);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const entries: { name: string; path: string; mtimeMs: number }[] = [];
  for (const name of names) {
    // Skip active temp staging dirs (`.<sha>.<rand>`) and the just-stored bundle.
    if (name.startsWith('.') || name === keepSha256) continue;
    const p = join(root, name);
    try {
      const st = statSync(p);
      if (now - st.mtimeMs > UPLOAD_BUNDLE_TTL_MS) {
        rmSync(p, { recursive: true, force: true });
        continue;
      }
      entries.push({ name, path: p, mtimeMs: st.mtimeMs });
    } catch {
      // already removed
    }
  }
  const maxOthers = Math.max(0, MAX_UPLOAD_BUNDLES - (keepSha256 ? 1 : 0));
  if (entries.length > maxOthers) {
    entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of entries.slice(maxOthers)) {
      rmSync(stale.path, { recursive: true, force: true });
    }
  }
}

/** Unpack an uploaded bundle into `<apps>/uploads/<sha256>/` (idempotent per content hash). */
export function storeBundle(appsDir: string, archive: Buffer): AppBundleUploaded {
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const root = uploadsDir(appsDir);
  const dest = join(root, sha256);
  let loaded: ReturnType<typeof readManifestDir> | undefined;
  if (!existsSync(dest)) {
    const entries = parseBundle(archive);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const tmp = join(root, `.${sha256}.${randomBytes(4).toString('hex')}`);
    try {
      writeEntries(tmp, entries);
      // Validate the manifest BEFORE moving `tmp` into `dest` so an invalid bundle never races
      // with or corrupts an existing valid bundle (N-MD-6).
      const rootDir = bundleRoot(tmp);
      try {
        loaded = readManifestDir(rootDir);
      } catch (err) {
        throw new BundleError(`invalid app manifest: ${(err as Error).message}`);
      }
      try {
        renameSync(tmp, dest);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if ((code === 'EEXIST' || code === 'ENOTEMPTY' || code === 'ENOTDIR') && existsSync(dest)) {
          // A concurrent identical upload won the rename race: idempotent success.
          rmSync(tmp, { recursive: true, force: true });
        } else {
          throw err;
        }
      }
    } catch (err) {
      rmSync(tmp, { recursive: true, force: true });
      throw err;
    }
  }
  if (!loaded) {
    try {
      loaded = readManifestDir(bundleRoot(dest));
    } catch (err) {
      throw new BundleError(`invalid app manifest: ${(err as Error).message}`);
    }
  }
  pruneUploadsDir(appsDir, sha256);
  let files = 0;
  const walk = (d: string) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      if (f.isDirectory()) walk(join(d, f.name));
      else files++;
    }
  };
  walk(dest);
  return {
    source: `upload:${sha256}`,
    kind: 'upload',
    sha256,
    bytes: archive.length,
    files,
    bundle_id: loaded.manifest.bundle_id,
    version: loaded.manifest.version,
  };
}
