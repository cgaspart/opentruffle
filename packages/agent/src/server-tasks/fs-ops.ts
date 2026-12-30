import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { ServerTaskStep } from '@opentruffle/shared';
import { sha256 } from '../util.js';
import { preview, redactText } from './redact.js';

const FILE_LIMIT = 2 * 1024 * 1024;

export type FileChange = NonNullable<ServerTaskStep['change']> & {
  before: string | null;
  after: string | null;
  mode: number;
};

export function protectedPaths(dataDir: string): string[] {
  const base = existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir);
  return ['db', 'vault', 'server-task-backups'].map((name) => join(base, name)).concat('/etc/opentruffle');
}

/** Refuse links in write paths, including dangling links. macOS aliases /tmp and /var. */
export function filePath(input: string, dataDir: string): string {
  if (!isAbsolute(input)) throw new Error('Use an absolute path.');
  const path = resolve(input);
  if (['/dev', '/proc', '/sys', '/etc/opentruffle'].some((p) => path === p || path.startsWith(p + sep)))
    throw new Error('Protected system path.');
  let current = '/';
  for (const part of path.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      if (process.platform === 'darwin' && ['/var', '/tmp', '/etc'].includes(current)) current = realpathSync(current);
      else throw new Error('Use the real path instead of a symlink.');
    }
  }
  const blocked = protectedPaths(dataDir);
  if (blocked.some((p) => current === p || current.startsWith(p + sep))) throw new Error('Protected system path.');
  return current;
}

/** Bounded even if the file grows during a read. Never wait for a FIFO writer. */
function read(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Expected a regular file.');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > FILE_LIMIT)
      throw new Error('Expected a regular file up to 2 MiB. Use Bash for larger files.');
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw new Error('File changed during read.');
      offset += n;
    }
    const text = bytes.toString('utf8');
    if (text.includes('\0') || !bytes.equals(Buffer.from(text))) throw new Error('Expected UTF-8 text.');
    return { text, hash: sha256(bytes), mode: st.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

function atomicWrite(path: string, text: string, mode: number) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.ot-${randomUUID()}`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, text);
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function diff(before: string | null, after: string | null) {
  const left = before === null ? [] : redactText(before).split('\n');
  const right = after === null ? [] : redactText(after).split('\n');
  let i = 0;
  while (i < left.length && left[i] === right[i]) i++;
  while (left.length > i && right.length > i && left.at(-1) === right.at(-1)) {
    left.pop();
    right.pop();
  }
  return preview(
    [
      `@@ line ${i + 1} @@`,
      ...left.slice(i, i + 40).map((s) => `- ${s}`),
      ...right.slice(i, i + 40).map((s) => `+ ${s}`),
      ...(Math.max(left.length, right.length) - i > 40 ? ['…'] : []),
    ].join('\n'),
    3000,
  );
}

export class TaskFiles {
  private readonly seen = new Map<string, string | null>();
  constructor(private readonly dataDir: string) {}

  read(path: string) {
    const file = read(path);
    this.seen.set(path, file?.hash ?? null);
    if (!file) throw new Error('File does not exist.');
    return file.text;
  }

  private backup(stepId: string) {
    return join(this.dataDir, 'server-task-backups', `${stepId}.bak`);
  }

  // Synchronous compare, backup and rename keep two local workers from interleaving edits.
  change(path: string, stepId: string, edit: string | { old_text: string; new_text: string } | null): FileChange {
    const existing = read(path);
    const before = existing?.hash ?? null;
    if (this.seen.has(path) && this.seen.get(path) !== before)
      throw new Error('File changed. Read it again before editing.');
    let next: string | null;
    if (typeof edit === 'object' && edit !== null) {
      const s = existing?.text;
      if (!s?.includes(edit.old_text) || s.indexOf(edit.old_text) !== s.lastIndexOf(edit.old_text)) {
        throw new Error('old_text must match exactly once. Read the file and supply more context.');
      }
      next = s.replace(edit.old_text, () => edit.new_text);
    } else next = edit;
    if (next === null && !existing) throw new Error('No file to delete.');
    if (next !== null) {
      if (next.includes('[redacted]') || next.includes('[private key]')) {
        throw new Error('Refusing to write a masked secret. Use a targeted edit that preserves the original value.');
      }
      if (next.includes('\0') || Buffer.byteLength(next) > FILE_LIMIT) throw new Error('Text files must fit in 2 MiB.');
      if (path.endsWith('.json')) {
        try {
          JSON.parse(next);
        } catch {
          throw new Error('Invalid JSON. No changes were made.');
        }
      }
    }
    const mode = existing?.mode ?? 0o600;
    const after = next === null ? null : sha256(next);
    if (existing) atomicWrite(this.backup(stepId), existing.text, 0o600);
    if (filePath(path, this.dataDir) !== path || (read(path)?.hash ?? null) !== before)
      throw new Error('File changed during edit.');
    if (next === null) unlinkSync(path);
    else atomicWrite(path, next, mode);
    this.seen.set(path, after);
    return {
      action: next === null ? 'deleted' : existing ? 'modified' : 'created',
      path,
      mode,
      before,
      after,
      diff: diff(existing?.text ?? null, next),
      undone: false,
    };
  }

  undo(stepId: string, change: FileChange) {
    const path = filePath(change.path, this.dataDir);
    const current = read(path);
    if ((current?.hash ?? null) !== change.after || (current && current.mode !== change.mode)) {
      throw new Error('The file has changed since this step. Undo would overwrite newer changes.');
    }
    if (change.before === null) unlinkSync(path);
    else {
      const backup = read(this.backup(stepId));
      if (!backup || backup.hash !== change.before) throw new Error('Backup missing or damaged.');
      atomicWrite(path, backup.text, change.mode);
    }
  }
}
