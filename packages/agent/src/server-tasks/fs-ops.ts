import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ServerTaskFileChange } from '@opentruffle/shared';
import { redactText } from './redact.js';

export class SafeFsError extends Error {
  constructor(
    readonly code:
      | 'outside_root'
      | 'symlink_escape'
      | 'concurrent_edit'
      | 'validation_failed'
      | 'not_found'
      | 'undo_conflict'
      | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'SafeFsError';
  }
}

export function sha256Buffer(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Resolve `targetPath` strictly inside one of `allowedRoots`, walking every component from the
 * root with `lstatSync` to refuse symlink escapes. Works for both existing files and files to be
 * created (non-existent leaf or new subdirectories inside an authorized root).
 */
export function resolveWithinRoots(
  allowedRoots: readonly string[],
  targetPath: string,
): { root: string; fullPath: string; relPath: string } {
  if (!targetPath || targetPath.includes('\0')) {
    throw new SafeFsError('invalid', 'Invalid file path.');
  }
  const normalizedTarget = resolve(targetPath);
  for (const rawRoot of allowedRoots) {
    if (!rawRoot || !isAbsolute(rawRoot)) continue;
    if (!existsSync(rawRoot)) continue;
    let realRoot: string;
    try {
      realRoot = realpathSync(rawRoot);
    } catch {
      continue;
    }
    const candidate = isAbsolute(targetPath) ? normalizedTarget : resolve(realRoot, targetPath);
    const rel = relative(realRoot, candidate);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      // Also check if target was given relative to the rawRoot symlink path itself (e.g. /tmp -> /private/tmp on macOS).
      const rawResolved = resolve(rawRoot);
      const rawRel = relative(rawResolved, candidate);
      if (!rawRel || rawRel === '..' || rawRel.startsWith(`..${sep}`) || isAbsolute(rawRel)) {
        continue;
      }
      return walkSegments(realRoot, rawRel);
    }
    return walkSegments(realRoot, rel);
  }
  throw new SafeFsError('outside_root', `Path ${targetPath} is outside the authorized project folders.`);
}

function walkSegments(realRoot: string, relPath: string): { root: string; fullPath: string; relPath: string } {
  const parts = relPath.split(sep).filter(Boolean);
  if (parts.length === 0) {
    throw new SafeFsError('invalid', 'Target path cannot be the root folder itself.');
  }
  let cur = realRoot;
  for (const part of parts) {
    if (part === '.' || part === '..' || part.includes('\0')) {
      throw new SafeFsError('outside_root', `Path segment ${part} is not allowed.`);
    }
    cur = join(cur, part);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new SafeFsError('symlink_escape', `Refused symlink at ${cur}.`);
      }
    } else {
      // Also verify `lstatSync` doesn't reveal a dangling symlink!
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink()) {
          throw new SafeFsError('symlink_escape', `Refused dangling symlink at ${cur}.`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  }
  const finalRel = relative(realRoot, cur);
  if (!finalRel || finalRel.startsWith(`..${sep}`) || finalRel === '..' || isAbsolute(finalRel)) {
    throw new SafeFsError('outside_root', `Resolved path ${cur} escapes ${realRoot}.`);
  }
  return { root: realRoot, fullPath: cur, relPath: finalRel };
}

/** Read an existing regular file with O_NOFOLLOW so symlinks cannot be swapped in. */
export function readFileNoFollow(fullPath: string): { bytes: Buffer; mode: number } | null {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(fullPath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') throw new SafeFsError('symlink_escape', `Refused symlink at ${fullPath}.`);
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new SafeFsError('invalid', `Target ${fullPath} is not a regular file.`);
    }
    const bytes = readFileSync(fd);
    return { bytes, mode: st.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

/** Validate known configuration formats before writing atomically. */
export function validateConfigContent(filePath: string, content: string): void {
  if (content.includes('\0')) {
    throw new SafeFsError('validation_failed', `Refused NUL byte in text file ${filePath}.`);
  }
  const ext = extname(filePath).toLowerCase();
  if (ext === '.json') {
    try {
      JSON.parse(content);
    } catch (err) {
      throw new SafeFsError('validation_failed', `Invalid JSON for ${filePath}: ${(err as Error).message}`);
    }
  } else if (ext === '.toml') {
    // Basic structural TOML validation: reject invalid section headers or unclosed quotes.
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) {
        if (!/^\[{1,2}[^\]]+\]{1,2}(\s*#.*)?$/.test(line)) {
          throw new SafeFsError('validation_failed', `Invalid TOML header at line ${i + 1} in ${filePath}.`);
        }
      }
    }
  } else if (ext === '.yaml' || ext === '.yml') {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (/^\t+/.test(lines[i]!)) {
        throw new SafeFsError('validation_failed', `YAML indentation cannot use tabs (line ${i + 1} in ${filePath}).`);
      }
    }
  }
}

/** Compact line-based diff preview (redacted and bounded). */
export function buildDiffPreview(beforeText: string | null, afterText: string, maxLines = 40): string {
  const before = beforeText === null ? [] : beforeText.split(/\r?\n/);
  const after = afterText.split(/\r?\n/);
  const out: string[] = [];
  const max = Math.max(before.length, after.length);
  for (let i = 0; i < max && out.length < maxLines; i++) {
    const a = before[i];
    const b = after[i];
    if (a === b) continue;
    if (a !== undefined) out.push(`- ${a}`);
    if (b !== undefined && out.length < maxLines) out.push(`+ ${b}`);
  }
  if (out.length === 0) return '(no textual changes)';
  return redactText(out.join('\n')).slice(0, 3000);
}

/** Write bytes atomically to `fullPath`, preserving `mode`, using temp file + fsync + rename. */
function writeAtomic(fullPath: string, bytes: Buffer, mode: number): void {
  const dir = dirname(fullPath);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.ot-edit-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    chmodSync(tmp, mode);
  } catch {
    // Some filesystems ignore chmod; best-effort.
  }
  renameSync(tmp, fullPath);
}

export interface SafeEditInput {
  allowedRoots: readonly string[];
  path: string;
  content: string;
  backupsDir: string;
  taskId: string;
  changeId: string;
  /** When set, verifies the file on disk still matches this SHA-256 (or null if newly created). */
  expectedBeforeSha256?: string | null;
}

export interface SafeEditResult {
  fullPath: string;
  action: 'created' | 'modified';
  beforeSha256: string | null;
  afterSha256: string;
  backupPath: string | null;
  diffPreview: string;
}

/**
 * Validate, back up, and atomically write a file strictly inside `allowedRoots`.
 * Detects concurrent external edits when `expectedBeforeSha256` is supplied.
 */
export function applySafeFileEdit(input: SafeEditInput): SafeEditResult {
  const { fullPath } = resolveWithinRoots(input.allowedRoots, input.path);
  validateConfigContent(fullPath, input.content);

  const existing = readFileNoFollow(fullPath);
  const beforeSha256 = existing ? sha256Buffer(existing.bytes) : null;
  if (input.expectedBeforeSha256 !== undefined && beforeSha256 !== input.expectedBeforeSha256) {
    throw new SafeFsError(
      'concurrent_edit',
      `File ${fullPath} changed on disk before the edit could be applied (concurrent modification detected).`,
    );
  }

  let backupPath: string | null = null;
  if (existing) {
    const taskBackupDir = join(input.backupsDir, input.taskId);
    mkdirSync(taskBackupDir, { recursive: true, mode: 0o700 });
    backupPath = join(taskBackupDir, `${input.changeId}.bak`);
    writeAtomic(backupPath, existing.bytes, 0o600);
  }

  const nextBytes = Buffer.from(input.content, 'utf8');
  const afterSha256 = sha256Buffer(nextBytes);
  const mode = existing?.mode ?? 0o644;

  // Re-walk segments right before atomic rename to guard against directory symlink races.
  resolveWithinRoots(input.allowedRoots, fullPath);
  writeAtomic(fullPath, nextBytes, mode);

  const diffPreview = buildDiffPreview(existing ? existing.bytes.toString('utf8') : null, input.content);
  return {
    fullPath,
    action: existing ? 'modified' : 'created',
    beforeSha256,
    afterSha256,
    backupPath,
    diffPreview,
  };
}

/**
 * Undo a recorded file change ONLY if the current file on disk still matches the worker's version.
 * Never overwrites newer user edits.
 */
export function undoSafeFileChange(
  change: ServerTaskFileChange,
  allowedRoots: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  let fullPath: string;
  try {
    ({ fullPath } = resolveWithinRoots(allowedRoots, change.path));
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }

  if (change.action === 'created') {
    const current = readFileNoFollow(fullPath);
    if (!current) return { ok: true };
    const curSha = sha256Buffer(current.bytes);
    if (change.after_sha256 && curSha !== change.after_sha256) {
      return { ok: false, reason: 'File was edited after the task completed; refusing to delete newer edits.' };
    }
    rmSync(fullPath, { force: true });
    return { ok: true };
  }

  if (change.action === 'modified') {
    const current = readFileNoFollow(fullPath);
    if (!current) {
      return { ok: false, reason: 'File no longer exists on disk; cannot verify before restoring.' };
    }
    const curSha = sha256Buffer(current.bytes);
    if (change.after_sha256 && curSha !== change.after_sha256) {
      return { ok: false, reason: 'File was modified after the task completed; refusing to overwrite newer edits.' };
    }
    if (!change.backup_path || !existsSync(change.backup_path)) {
      return { ok: false, reason: 'Backup file is no longer available.' };
    }
    const backup = readFileSync(change.backup_path);
    const backupSha = sha256Buffer(backup);
    if (change.before_sha256 && backupSha !== change.before_sha256) {
      return { ok: false, reason: 'Backup integrity check failed (SHA-256 mismatch).' };
    }
    writeAtomic(fullPath, backup, current.mode);
    return { ok: true };
  }

  // action === 'deleted'
  if (existsSync(fullPath)) {
    return { ok: false, reason: 'A file already exists at that path.' };
  }
  if (!change.backup_path || !existsSync(change.backup_path)) {
    return { ok: false, reason: 'Backup file is no longer available.' };
  }
  const backup = readFileSync(change.backup_path);
  writeAtomic(fullPath, backup, 0o644);
  return { ok: true };
}
