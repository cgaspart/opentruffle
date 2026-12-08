import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { type BackupFile, DATA_SUBDIRS, type Logger, RestoreRequest } from '@opentruffle/shared';

/**
 * `GET /system/backups` and `POST /system/restore` (§6.4). Core cannot replace the database it has
 * open, so a restore is staged and applied at the next start:
 *
 * 1. `stageRestore` (the route): the backup is decompressed into `<data>/restore/staged.sqlite`
 *    and checked to be SQLite, then `<data>/restore/pending.json` names it. Nothing live changes.
 * 2. Core answers 202 and exits; systemd (`Restart=always`) starts it again.
 * 3. `applyStagedRestore` (start.ts, before the database is opened): the current database (with
 *    its WAL) is kept as `opentruffle.sqlite.pre-restore-<ts>`, the staged copy is moved into
 *    place and, with `extras`, adapters/ and vault/ are unpacked from the extras archive.
 *
 * This is the same swap `ot restore` does on the box with core stopped; that path stays for when
 * core is down.
 */

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const RESTORE_DIR = 'restore';

export class RestoreError extends Error {
  override name = 'RestoreError';
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Pending {
  backup: string;
  extras: string | null;
  staged_at: number;
}

const backupsDir = (dataDir: string) => join(dataDir, DATA_SUBDIRS.backups);
const restoreDir = (dataDir: string) => join(dataDir, RESTORE_DIR);

/** The backups in `<data>/backups/`, newest first (the same files `ot restore --list` shows). */
export function listBackups(dataDir: string): BackupFile[] {
  const dir = backupsDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.sqlite(\.zst)?$/.test(f) && !f.startsWith('.'))
    .map((name) => {
      const st = statSync(join(dir, name));
      const extras = name.replace(/\.sqlite(\.zst)?$/, '.extras.tar.zst');
      return {
        name,
        bytes: st.size,
        created_at: Math.round(st.mtimeMs),
        extras: existsSync(join(dir, extras)) ? extras : null,
      };
    })
    .sort((a, b) => b.created_at - a.created_at || b.name.localeCompare(a.name));
}

function isSqlite(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(16);
    return readSync(fd, buf, 0, 16, 0) === 16 && buf.equals(SQLITE_MAGIC);
  } finally {
    closeSync(fd);
  }
}

/** Resolve and stage a restore; the swap happens at the next start (`applyStagedRestore`). */
export async function stageRestore(
  d: { dataDir: string; log: Logger; now: () => number },
  raw: RestoreRequest,
): Promise<{ backup: BackupFile; extras: boolean }> {
  const req = RestoreRequest.parse(raw);
  const all = listBackups(d.dataDir);
  // Only names listed by GET /system/backups: never a path.
  const backup =
    req.backup === 'latest'
      ? all.find((b) => b.name.startsWith('opentruffle-'))
      : all.find((b) => b.name === req.backup);
  if (!backup) throw new RestoreError(404, 'not_found', `no backup named ${req.backup}`);
  if (req.extras && !backup.extras)
    throw new RestoreError(400, 'no_extras', `no extras archive next to ${backup.name}`);

  const dir = restoreDir(d.dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staged = join(dir, 'staged.sqlite');
  const partial = `${staged}.partial`;
  rmSync(join(dir, 'pending.json'), { force: true });
  try {
    const src = join(backupsDir(d.dataDir), backup.name);
    if (backup.name.endsWith('.zst')) {
      await pipeline(createReadStream(src), createZstdDecompress(), createWriteStream(partial, { mode: 0o600 }));
    } else {
      await pipeline(createReadStream(src), createWriteStream(partial, { mode: 0o600 }));
    }
    if (!isSqlite(partial)) throw new RestoreError(400, 'not_sqlite', `${backup.name} is not an SQLite database`);
    renameSync(partial, staged);
  } catch (err) {
    rmSync(partial, { force: true });
    if (err instanceof RestoreError) throw err;
    throw new RestoreError(400, 'unreadable', `cannot read ${backup.name}: ${(err as Error).message}`);
  }
  const pending: Pending = {
    backup: backup.name,
    extras: req.extras ? backup.extras : null,
    staged_at: d.now(),
  };
  writeFileSync(join(dir, 'pending.json'), JSON.stringify(pending), { mode: 0o600 });
  d.log.warn('restore staged; applied at the next start', { backup: backup.name, extras: req.extras });
  return { backup, extras: req.extras };
}

/**
 * Apply a staged restore (start.ts, before the database is opened). Returns the backup name when
 * one was applied. A failed swap puts the previous database back; the pending marker is removed
 * either way, so a bad backup cannot keep core from starting.
 */
export function applyStagedRestore(dataDir: string, log: Logger, now = Date.now()): string | null {
  const dir = restoreDir(dataDir);
  const marker = join(dir, 'pending.json');
  if (!existsSync(marker)) return null;
  const staged = join(dir, 'staged.sqlite');
  let pending: Pending;
  try {
    pending = JSON.parse(readFileSync(marker, 'utf8')) as Pending;
  } catch (err) {
    log.error('restore marker unreadable; skipped', { err });
    rmSync(marker, { force: true });
    return null;
  }
  rmSync(marker, { force: true });
  if (!existsSync(staged) || !isSqlite(staged)) {
    log.error('staged restore missing or not SQLite; skipped', { backup: pending.backup });
    rmSync(staged, { force: true });
    return null;
  }
  const dbPath = join(dataDir, DATA_SUBDIRS.db);
  mkdirSync(join(dataDir, 'db'), { recursive: true });
  const kept = `${dbPath}.pre-restore-${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
  const moved: [string, string][] = [];
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(dbPath + suffix)) {
        renameSync(dbPath + suffix, kept + suffix);
        moved.push([dbPath + suffix, kept + suffix]);
      }
    }
    renameSync(staged, dbPath);
    chmodSync(dbPath, 0o600);
  } catch (err) {
    for (const [from, to] of moved) if (existsSync(to)) renameSync(to, from);
    rmSync(staged, { force: true });
    log.error('restore failed; the previous database is back', { backup: pending.backup, err });
    return null;
  }
  if (pending.extras && /^[\w.-]+\.extras\.tar\.zst$/.test(pending.extras)) {
    const archive = join(backupsDir(dataDir), pending.extras);
    // Our own archive (adapters/ and vault/); GNU tar strips leading `/` and refuses `..` members.
    const r = spawnSync('tar', ['--zstd', '--no-same-owner', '-xf', archive, '-C', dataDir], {
      encoding: 'utf8',
      timeout: 30 * 60_000,
    });
    if (r.status !== 0) log.error('restoring adapters and vault failed', { archive, err: r.stderr || r.error });
  }
  log.warn('database restored from backup', { backup: pending.backup, previous_database: moved.length ? kept : null });
  return pending.backup;
}

/**
 * How core restarts after a restore: under systemd (`INVOCATION_ID` is set) SIGTERM runs the
 * graceful shutdown and `Restart=always` starts it again. Elsewhere (dev) nothing restarts it,
 * so the restore waits for the next manual start.
 */
export function defaultRestart(): (() => void) | null {
  if (!process.env.INVOCATION_ID) return null;
  return () => {
    setTimeout(() => process.kill(process.pid, 'SIGTERM'), 500);
  };
}
