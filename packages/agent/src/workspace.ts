import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve as pathResolve, relative, sep } from 'node:path';
import type {
  AttachmentMeta,
  AttachmentPut,
  AttachmentWriter,
  WorkspaceFileEntry,
  WorkspacePort,
} from '@opentruffle/shared';
import { MAX_ATTACHMENT_BYTES } from './attachments.js';

/** Default per-file size cap in the workspace (64 MiB, matching MAX_ATTACHMENT_BYTES). */
export const DEFAULT_MAX_FILE_BYTES = MAX_ATTACHMENT_BYTES;
/** Default total workspace disk budget (2 GiB). */
export const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 ** 3;
/** Default maximum regular file count in the workspace. */
export const DEFAULT_MAX_FILES = 10_000;
/** Default entry cap returned by `list()`. */
export const DEFAULT_LIST_LIMIT = 500;

const MAX_WALK_DEPTH = 64;

const MIME_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'text/html': '.html',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
};

export class WorkspaceError extends Error {
  override name = 'WorkspaceError';
}

export interface WorkspaceOptions {
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
}

interface ParsedPath {
  abs: string;
  rel: string;
  parts: string[];
}

function lstatOrNull(p: string): Stats | null {
  try {
    return lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

function sanitizeFilename(raw: string | null | undefined): string {
  const leaf = (raw ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ASCII control characters from filenames
  return leaf.replace(/[\x00-\x1f\x7f]/g, '').trim();
}

function safeUploadFilename(meta: AttachmentMeta): string {
  const stripped = sanitizeFilename(meta.filename)
    .replace(/[:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (stripped) {
    if (stripped.length <= 120) return stripped;
    const ext = extname(stripped).slice(0, 16);
    return `${stripped.slice(0, Math.max(1, 120 - ext.length))}${ext}`;
  }
  const baseMime = meta.mime.split(';')[0]!.trim().toLowerCase();
  const ext = MIME_EXT[baseMime] ?? '.bin';
  return `${meta.id.slice(0, 12)}${ext}`;
}

/**
 * Persistent shared file workspace (`<dataDir>/workspace`, mounted as `/workspace` inside
 * non-private sandbox runs). Enforces strict containment, rejects symlinks and hidden
 * dot-prefixed segments, uses O_NOFOLLOW reads and atomic O_EXCL temp-file writes, and caps
 * per-file size, total workspace bytes, and total file count.
 */
export class WorkspaceStore implements WorkspacePort {
  readonly rootDir: string;
  private readonly rootPrefix: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxFiles: number;

  constructor(
    rootDir: string,
    private readonly attachments: AttachmentWriter,
    o: WorkspaceOptions = {},
  ) {
    const abs = pathResolve(rootDir);
    mkdirSync(abs, { recursive: true });
    this.rootDir = realpathSync(abs);
    this.rootPrefix = this.rootDir.endsWith(sep) ? this.rootDir : this.rootDir + sep;
    this.maxFileBytes = o.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxTotalBytes = o.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxFiles = o.maxFiles ?? DEFAULT_MAX_FILES;
  }

  private withinRoot(p: string): boolean {
    return p === this.rootDir || p.startsWith(this.rootPrefix);
  }

  private parseRelPath(relPath: string): ParsedPath {
    if (typeof relPath !== 'string') {
      throw new WorkspaceError('workspace path must be a string');
    }
    if (relPath.includes('\0')) {
      throw new WorkspaceError('invalid workspace path: NUL byte is not allowed');
    }
    const normalized = relPath.replace(/\\/g, '/');
    if (normalized.trim() === '') {
      throw new WorkspaceError('workspace path must not be empty');
    }
    if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
      throw new WorkspaceError(`workspace path "${relPath}" must be relative, not absolute`);
    }
    let cleaned = normalized.replace(/\/+/g, '/');
    while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
    cleaned = cleaned.replace(/\/+$/, '');
    if (cleaned === '' || cleaned === '.') {
      throw new WorkspaceError(`workspace path "${relPath}" must name a path inside the workspace`);
    }
    const parts = cleaned.split('/');
    for (const part of parts) {
      if (!part || part === '.' || part === '..') {
        throw new WorkspaceError(`invalid workspace path "${relPath}": path traversal is not allowed`);
      }
      if (part.startsWith('.')) {
        throw new WorkspaceError(`invalid workspace path "${relPath}": hidden dot-prefixed entries are not allowed`);
      }
    }
    const abs = pathResolve(this.rootDir, ...parts);
    if (!abs.startsWith(this.rootPrefix)) {
      throw new WorkspaceError(`workspace path "${relPath}" escapes the workspace root`);
    }
    // Verify no existing component along the chain (ancestors or target) is a symlink, and
    // confirm realpath containment of the deepest existing component.
    let cur = this.rootDir;
    let deepestExisting = this.rootDir;
    for (const part of parts) {
      cur = join(cur, part);
      const st = lstatOrNull(cur);
      if (!st) break;
      if (st.isSymbolicLink()) {
        throw new WorkspaceError(`workspace path "${relPath}" traverses a symlink, which is forbidden`);
      }
      deepestExisting = cur;
    }
    const real = realpathSync(deepestExisting);
    if (!this.withinRoot(real)) {
      throw new WorkspaceError(`workspace path "${relPath}" resolves outside the workspace root`);
    }
    return { abs, rel: parts.join('/'), parts };
  }

  resolve(relPath: string): string {
    return this.parseRelPath(relPath).abs;
  }

  private resolveListDir(relDir?: string): string {
    if (relDir === undefined) return this.rootDir;
    if (relDir.includes('\0')) {
      throw new WorkspaceError('invalid workspace path: NUL byte is not allowed');
    }
    const trimmed = relDir.replace(/\\/g, '/').trim();
    if (trimmed === '' || trimmed === '.' || trimmed === './') return this.rootDir;
    const { abs } = this.parseRelPath(relDir);
    const st = lstatOrNull(abs);
    if (!st) throw new WorkspaceError(`directory not found: ${relDir}`);
    if (st.isSymbolicLink()) throw new WorkspaceError(`refusing to follow symlink: ${relDir}`);
    if (!st.isDirectory()) throw new WorkspaceError(`not a directory: ${relDir}`);
    const real = realpathSync(abs);
    if (!this.withinRoot(real)) throw new WorkspaceError(`directory escapes workspace: ${relDir}`);
    return abs;
  }

  list(relDir?: string, o: { recursive?: boolean; limit?: number } = {}): WorkspaceFileEntry[] {
    const startDir = this.resolveListDir(relDir);
    const recursive = o.recursive === true;
    const limit = Math.max(1, Math.min(o.limit ?? DEFAULT_LIST_LIMIT, 10_000));
    const out: WorkspaceFileEntry[] = [];

    const walk = (dir: string, depth: number): void => {
      if (depth > MAX_WALK_DEPTH || out.length >= limit) return;
      const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const ent of dirents) {
        if (out.length >= limit) return;
        if (ent.name.startsWith('.')) continue;
        if (ent.isSymbolicLink()) continue;
        const full = join(dir, ent.name);
        const st = lstatOrNull(full);
        if (!st || st.isSymbolicLink()) continue;
        const rel = relative(this.rootDir, full).split(sep).join('/');
        if (st.isDirectory()) {
          out.push({ path: rel, kind: 'dir', bytes: 0, mtime: Math.floor(st.mtimeMs) });
          if (recursive) walk(full, depth + 1);
        } else if (st.isFile()) {
          out.push({ path: rel, kind: 'file', bytes: st.size, mtime: Math.floor(st.mtimeMs) });
        }
      }
    };

    walk(startDir, 0);
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return out;
  }

  private readFdBounded(abs: string, relPath: string, cap: number): Uint8Array {
    const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(abs, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new WorkspaceError(`refusing to follow symlink: ${relPath}`);
      if (code === 'ENOENT') throw new WorkspaceError(`file not found: ${relPath}`);
      if (code === 'EISDIR') throw new WorkspaceError(`cannot read directory as file: ${relPath}`);
      throw err;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new WorkspaceError(`not a regular file: ${relPath}`);
      if (st.size > cap) {
        throw new WorkspaceError(`file "${relPath}" is ${st.size} bytes, exceeding the ${cap}-byte limit`);
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkSize = Math.min(65_536, Math.max(1, cap + 1));
      const buf = Buffer.allocUnsafe(chunkSize);
      while (true) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        total += n;
        if (total > cap) {
          throw new WorkspaceError(`file "${relPath}" exceeds the ${cap}-byte limit`);
        }
        chunks.push(Buffer.from(buf.subarray(0, n)));
      }
      return total === 0 ? new Uint8Array(0) : Buffer.concat(chunks, total);
    } finally {
      closeSync(fd);
    }
  }

  readBytes(relPath: string, o?: { maxBytes?: number }): Uint8Array {
    const { abs, rel } = this.parseRelPath(relPath);
    const cap = o?.maxBytes ?? this.maxFileBytes;
    return this.readFdBounded(abs, rel, cap);
  }

  /** Compute current regular file count and byte usage (counting all non-symlink files). */
  private usage(): { files: number; bytes: number } {
    let files = 0;
    let bytes = 0;
    const walk = (dir: string, depth: number): void => {
      if (depth > MAX_WALK_DEPTH) return;
      let dirents: import('node:fs').Dirent[];
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of dirents) {
        if (ent.isSymbolicLink()) continue;
        // Skip our own in-flight atomic write temp files.
        if (ent.name.startsWith('.ot-tmp-')) continue;
        const full = join(dir, ent.name);
        const st = lstatOrNull(full);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full, depth + 1);
        else if (st.isFile()) {
          files++;
          bytes += st.size;
        }
      }
    };
    walk(this.rootDir, 0);
    return { files, bytes };
  }

  writeBytes(relPath: string, bytes: Uint8Array): WorkspaceFileEntry {
    const { abs, rel, parts } = this.parseRelPath(relPath);
    if (bytes.byteLength > this.maxFileBytes) {
      throw new WorkspaceError(
        `file "${rel}" (${bytes.byteLength} bytes) exceeds per-file limit (${this.maxFileBytes} bytes)`,
      );
    }
    const existing = lstatOrNull(abs);
    if (existing) {
      if (existing.isSymbolicLink()) throw new WorkspaceError(`refusing to overwrite symlink: ${rel}`);
      if (!existing.isFile()) throw new WorkspaceError(`cannot overwrite non-file: ${rel}`);
    }
    const existingBytes = existing ? existing.size : 0;
    const isNewFile = !existing;
    const current = this.usage();
    if (isNewFile && current.files + 1 > this.maxFiles) {
      throw new WorkspaceError(`workspace file count limit exceeded (${this.maxFiles} files)`);
    }
    if (current.bytes - existingBytes + bytes.byteLength > this.maxTotalBytes) {
      throw new WorkspaceError(
        `workspace total size limit exceeded (${this.maxTotalBytes} bytes; currently ${current.bytes} bytes)`,
      );
    }

    // Create missing parent directories one component at a time, rejecting symlinks and non-dirs.
    let cur = this.rootDir;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = join(cur, parts[i]!);
      const st = lstatOrNull(cur);
      if (!st) {
        mkdirSync(cur, { mode: 0o755 });
      } else if (st.isSymbolicLink()) {
        throw new WorkspaceError(`workspace path "${rel}" traverses a symlink parent`);
      } else if (!st.isDirectory()) {
        throw new WorkspaceError(`parent component "${parts.slice(0, i + 1).join('/')}" is not a directory`);
      }
    }
    const parentReal = realpathSync(dirname(abs));
    if (!this.withinRoot(parentReal)) {
      throw new WorkspaceError(`parent directory of "${rel}" resolves outside workspace`);
    }

    const tmp = join(dirname(abs), `.ot-tmp-${process.pid}-${randomBytes(8).toString('hex')}`);
    const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
    let fd: number | null = null;
    try {
      fd = openSync(tmp, flags, 0o644);
      let written = 0;
      while (written < bytes.byteLength) {
        written += writeSync(fd, bytes, written, bytes.byteLength - written);
      }
      closeSync(fd);
      fd = null;
      const beforeRename = lstatOrNull(abs);
      if (beforeRename) {
        if (beforeRename.isSymbolicLink()) throw new WorkspaceError(`refusing to overwrite symlink: ${rel}`);
        if (!beforeRename.isFile()) throw new WorkspaceError(`cannot overwrite non-file: ${rel}`);
      }
      renameSync(tmp, abs);
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error during cleanup
        }
      }
      rmSync(tmp, { force: true });
      throw err;
    }

    const finalSt = lstatSync(abs);
    return { path: rel, kind: 'file', bytes: finalSt.size, mtime: Math.floor(finalSt.mtimeMs) };
  }

  remove(relPath: string, o?: { recursive?: boolean }): boolean {
    const { abs, rel } = this.parseRelPath(relPath);
    const st = lstatOrNull(abs);
    if (!st) return false;
    if (st.isSymbolicLink()) {
      throw new WorkspaceError(`refusing to remove symlink: ${rel}`);
    }
    const real = realpathSync(abs);
    if (!real.startsWith(this.rootPrefix)) {
      throw new WorkspaceError(`path "${rel}" resolves outside workspace`);
    }
    if (st.isDirectory()) {
      const entries = readdirSync(abs);
      if (entries.length > 0 && !o?.recursive) {
        throw new WorkspaceError(`directory "${rel}" is not empty; pass recursive: true to delete it`);
      }
      rmSync(abs, { recursive: true });
      return true;
    }
    if (st.isFile()) {
      unlinkSync(abs);
      return true;
    }
    throw new WorkspaceError(`cannot remove unsupported entry type: ${rel}`);
  }

  stageAttachment(attachmentId: string, dest?: string): { entry: WorkspaceFileEntry; meta: AttachmentMeta } {
    const meta = this.attachments.get(attachmentId);
    if (!meta) throw new WorkspaceError(`attachment ${attachmentId} not found`);
    const bytes = this.attachments.read(attachmentId, { maxBytes: this.maxFileBytes });
    if (!bytes) throw new WorkspaceError(`attachment ${attachmentId} content is missing on disk`);

    let targetRel: string;
    if (dest !== undefined && dest.trim() !== '') {
      targetRel = dest;
    } else {
      const safeName = safeUploadFilename(meta);
      const primary = `uploads/${safeName}`;
      const { abs: primaryAbs } = this.parseRelPath(primary);
      const st = lstatOrNull(primaryAbs);
      if (!st) {
        targetRel = primary;
      } else if (st.isFile() && st.size === bytes.byteLength) {
        // Same content already staged at primary path: reuse idempotently.
        const existingBytes = this.readFdBounded(primaryAbs, primary, this.maxFileBytes);
        if (Buffer.compare(existingBytes, bytes) === 0) {
          targetRel = primary;
        } else {
          const ext = extname(safeName);
          const stem = ext ? safeName.slice(0, -ext.length) : safeName;
          targetRel = `uploads/${stem}-${meta.id.slice(0, 8)}${ext}`;
        }
      } else {
        const ext = extname(safeName);
        const stem = ext ? safeName.slice(0, -ext.length) : safeName;
        targetRel = `uploads/${stem}-${meta.id.slice(0, 8)}${ext}`;
      }
    }

    const entry = this.writeBytes(targetRel, bytes);
    return { entry, meta };
  }

  async exportAttachment(relPath: string, o?: AttachmentPut): Promise<AttachmentMeta> {
    const { abs, rel } = this.parseRelPath(relPath);
    const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(abs, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new WorkspaceError(`refusing to follow symlink: ${rel}`);
      if (code === 'ENOENT') throw new WorkspaceError(`file not found: ${rel}`);
      if (code === 'EISDIR') throw new WorkspaceError(`cannot attach directory: ${rel}`);
      throw err;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new WorkspaceError(`not a regular file: ${rel}`);
      if (st.size > this.maxFileBytes) {
        throw new WorkspaceError(
          `file "${rel}" (${st.size} bytes) exceeds attachment limit (${this.maxFileBytes} bytes)`,
        );
      }
    } finally {
      closeSync(fd);
    }
    const lstat = lstatSync(abs);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new WorkspaceError(`refusing to attach non-regular file: ${rel}`);
    }
    const real = realpathSync(abs);
    if (!real.startsWith(this.rootPrefix)) {
      throw new WorkspaceError(`path "${rel}" resolves outside workspace`);
    }
    const filename = sanitizeFilename(o?.filename) || basename(rel);
    return this.attachments.putFile(real, {
      filename,
      ...(o?.mime ? { mime: o.mime } : {}),
      ...(o?.caption ? { caption: o.caption } : {}),
    });
  }
}
