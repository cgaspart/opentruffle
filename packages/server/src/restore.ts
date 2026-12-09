import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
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
import { keepRevocations, openDb } from '@opentruffle/db';
import {
  type BackupFile,
  DATA_SUBDIRS,
  type Logger,
  RestoreOutcome,
  RestoreRequest,
  type SqlDb,
} from '@opentruffle/shared';

/**
 * `GET /system/backups` and `POST /system/restore` (§6.4). Core cannot replace the database it has
 * open, so a restore is staged and applied at the next start:
 *
 * 1. `stageRestore` (the route): the backup is decompressed into a uniquely named partial file,
 *    checked to be an intact SQLite database (`PRAGMA quick_check`), moved to
 *    `<data>/restore/staged.sqlite`, then `<data>/restore/pending.json` names it. Nothing live
 *    changes. Core lets only one restore stage at a time (core.ts). Access revoked since the
 *    backup was taken stays revoked in the staged copy (`keepRevocations` in @opentruffle/db).
 * 2. Core answers 202 and exits; systemd (`Restart=always`) starts it again.
 * 3. `applyStagedRestore` (start.ts, before the database is opened): the current database (with
 *    its WAL) is kept as `opentruffle.sqlite.pre-restore-<ts>`, the staged copy is moved into
 *    place and, with `extras`, adapters/ and vault/ are unpacked from the extras archive. The
 *    outcome, applied or not, is written to `<data>/restore/last.json` (`RestoreOutcome`), which
 *    `GET /system/backups` serves so a client can tell a restore that took from one that did not.
 *
 * This is the same swap `ot restore` does on the box with core stopped; that path stays for when
 * core is down.
 */

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const RESTORE_DIR = 'restore';
const ALLOWED_EXTRAS_ROOTS = new Set(['adapters', 'vault']);

let gnuTarCache: boolean | null = null;
function isGnuTar(): boolean {
  if (gnuTarCache === null) {
    const v = spawnSync('tar', ['--version'], { encoding: 'utf8', timeout: 5_000 });
    gnuTarCache = /GNU tar/i.test(`${v.stdout ?? ''}\n${v.stderr ?? ''}`);
  }
  return gnuTarCache;
}

/**
 * Validate every member of an extras `.tar.zst` archive before extraction:
 * - Regular files (`-`) and directories (`d`) ONLY — rejects symlinks, hardlinks, devices, FIFOs.
 * - Paths strictly under `adapters/` or `vault/`, with no leading `/`, `..`, `.`, `\`, or NUL.
 * Returns null when valid, or an error description when invalid.
 */
export function validateExtrasArchive(archive: string): string | null {
  if (!existsSync(archive)) return `archive not found: ${archive}`;
  try {
    if (!lstatSync(archive).isFile()) return `archive is not a regular file: ${archive}`;
  } catch (err) {
    return `cannot stat archive: ${(err as Error).message}`;
  }
  const localFlag = isGnuTar() ? ['--force-local'] : [];
  const tvf = spawnSync('tar', ['--zstd', ...localFlag, '-tvf', archive], {
    encoding: 'utf8',
    timeout: 5 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (tvf.status !== 0)
    return `cannot inspect extras archive: ${(tvf.stderr || tvf.error?.message || 'tar failed').trim()}`;
  const tf = spawnSync('tar', ['--zstd', ...localFlag, '-tf', archive], {
    encoding: 'utf8',
    timeout: 5 * 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (tf.status !== 0) return `cannot list extras archive: ${(tf.stderr || tf.error?.message || 'tar failed').trim()}`;

  const tvfLines = tvf.stdout.split('\n').filter((l) => l.length > 0);
  const tfLines = tf.stdout.split('\n').filter((l) => l.length > 0);
  if (tvfLines.length !== tfLines.length) {
    return 'extras archive contains malformed member names (newline or line-count mismatch)';
  }
  for (let i = 0; i < tfLines.length; i++) {
    const verbose = tvfLines[i]!;
    const rawPath = tfLines[i]!;
    if (!/^[-d][rwxstST-]{9}[.+@]?\s/.test(verbose)) {
      return `disallowed archive member type in extras: ${verbose.slice(0, 120)}`;
    }
    // Symlinks append ` -> <target>` and hardlinks append ` link to <target>` in `-tvf`.
    if (!verbose.endsWith(rawPath)) {
      return `disallowed link member in extras: ${verbose.slice(0, 120)}`;
    }
    if (rawPath.startsWith('/') || rawPath.includes('\\') || rawPath.includes('\0')) {
      return `disallowed path in extras: ${rawPath}`;
    }
    const trimmed = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
    const parts = trimmed.split('/');
    if (parts.length === 0 || !ALLOWED_EXTRAS_ROOTS.has(parts[0]!)) {
      return `member outside adapters/ and vault/ in extras: ${rawPath}`;
    }
    for (const seg of parts) {
      if (!seg || seg === '.' || seg === '..') {
        return `path traversal segment in extras: ${rawPath}`;
      }
    }
  }
  return null;
}

/** Verify recursively that an extracted directory contains only regular files and directories (no symlinks). */
function verifyNoSymlinks(dir: string): boolean {
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    const est = lstatSync(full);
    if (est.isSymbolicLink()) return false;
    if (est.isDirectory()) {
      if (!verifyNoSymlinks(full)) return false;
    } else if (!est.isFile()) {
      return false;
    }
  }
  return true;
}

function assertNotSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlink target: ${path}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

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

const LAST_FILE = 'last.json';

/** `GET /system/backups` `last_restore`: what the last start did with a staged restore. */
export function readLastRestore(dataDir: string): RestoreOutcome | null {
  try {
    const r = RestoreOutcome.safeParse(JSON.parse(readFileSync(join(restoreDir(dataDir), LAST_FILE), 'utf8')));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

function writeLastRestore(dataDir: string, outcome: RestoreOutcome, log: Logger): void {
  try {
    const dir = restoreDir(dataDir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, `${LAST_FILE}.tmp`);
    writeFileSync(tmp, JSON.stringify(outcome), { mode: 0o600 });
    renameSync(tmp, join(dir, LAST_FILE));
  } catch (err) {
    log.error('cannot record the restore outcome', { err });
  }
}

/** Full integrity check of a staged copy (header check alone passes a torn or mixed file). */
function quickCheck(path: string): string | null {
  let db: ReturnType<typeof openDb> | undefined;
  try {
    db = openDb(path, { readonly: true, vec: false });
    const rows = db.prepare('PRAGMA quick_check').all() as Record<string, unknown>[];
    const msgs = rows.map((r) => String(Object.values(r)[0] ?? ''));
    return msgs.length === 1 && msgs[0] === 'ok' ? null : msgs.slice(0, 3).join('; ') || 'quick_check failed';
  } catch (err) {
    return (err as Error).message;
  } finally {
    db?.close();
    for (const suffix of ['-wal', '-shm']) rmSync(path + suffix, { force: true });
  }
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
  d: {
    dataDir: string;
    log: Logger;
    now: () => number;
    /** The database in use: access it has revoked since the backup stays revoked (`keepRevocations`). */
    live?: SqlDb;
  },
  raw: RestoreRequest,
): Promise<{ backup: BackupFile; extras: boolean; staged_at: number }> {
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
  if (req.extras && backup.extras) {
    const err = validateExtrasArchive(join(backupsDir(d.dataDir), backup.extras));
    if (err) throw new RestoreError(400, 'invalid_extras', err);
  }

  const dir = restoreDir(d.dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staged = join(dir, 'staged.sqlite');
  // A name of its own: nothing else ever writes into this copy while it is filled and checked.
  const partial = join(dir, `staged.${randomUUID()}.partial`);
  rmSync(join(dir, 'pending.json'), { force: true });
  try {
    const src = join(backupsDir(d.dataDir), backup.name);
    if (backup.name.endsWith('.zst')) {
      await pipeline(createReadStream(src), createZstdDecompress(), createWriteStream(partial, { mode: 0o600 }));
    } else {
      await pipeline(createReadStream(src), createWriteStream(partial, { mode: 0o600 }));
    }
    if (!isSqlite(partial)) throw new RestoreError(400, 'not_sqlite', `${backup.name} is not an SQLite database`);
    const broken = quickCheck(partial);
    if (broken) throw new RestoreError(400, 'corrupt', `${backup.name} failed the integrity check: ${broken}`);
    if (d.live) keepRevocations(partial, d.live, d.now());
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
  const pendingTmp = join(dir, `.pending.${randomUUID()}.tmp`);
  try {
    writeFileSync(pendingTmp, JSON.stringify(pending), { mode: 0o600 });
    renameSync(pendingTmp, join(dir, 'pending.json'));
  } finally {
    rmSync(pendingTmp, { force: true });
  }
  d.log.warn('restore staged; applied at the next start', { backup: backup.name, extras: req.extras });
  return { backup, extras: req.extras, staged_at: pending.staged_at };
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
  const record = (o: Omit<RestoreOutcome, 'applied_at'>) => writeLastRestore(dataDir, { ...o, applied_at: now }, log);
  let pending: Pending;
  try {
    pending = JSON.parse(readFileSync(marker, 'utf8')) as Pending;
  } catch (err) {
    log.error('restore marker unreadable; skipped', { err });
    rmSync(marker, { force: true });
    record({
      backup: null,
      staged_at: null,
      ok: false,
      error: 'the restore marker was unreadable',
      previous_database: null,
      extras_ok: null,
    });
    return null;
  }
  rmSync(marker, { force: true });
  const stagedAt = typeof pending.staged_at === 'number' ? pending.staged_at : null;
  const failed = (error: string) =>
    record({
      backup: pending.backup ?? null,
      staged_at: stagedAt,
      ok: false,
      error,
      previous_database: null,
      extras_ok: null,
    });
  if (!existsSync(staged) || !isSqlite(staged)) {
    log.error('staged restore missing or not SQLite; skipped', { backup: pending.backup });
    rmSync(staged, { force: true });
    failed('the staged copy was missing or not an SQLite database; the previous database was kept');
    return null;
  }
  const dbDir = join(dataDir, 'db');
  const dbPath = join(dataDir, DATA_SUBDIRS.db);
  const kept = `${dbPath}.pre-restore-${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
  const moved: [string, string][] = [];
  try {
    assertNotSymlink(dbDir);
    mkdirSync(dbDir, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) assertNotSymlink(dbPath + suffix);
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
    failed(`swapping the database in failed (${(err as Error).message}); the previous database was kept`);
    return null;
  }
  let extrasOk: boolean | null = null;
  if (pending.extras && /^[\w.-]+\.extras\.tar\.zst$/.test(pending.extras)) {
    const archive = join(backupsDir(dataDir), pending.extras);
    const invalid = validateExtrasArchive(archive);
    if (invalid) {
      extrasOk = false;
      log.error('refused unsafe extras archive during restore', { archive, reason: invalid });
    } else {
      const stageDir = join(dir, `extras-stage.${randomUUID()}`);
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      try {
        const gnuFlags = isGnuTar() ? ['--force-local', '--no-overwrite-dir'] : [];
        const r = spawnSync(
          'tar',
          ['--zstd', ...gnuFlags, '--no-same-owner', '--no-same-permissions', '-xf', archive, '-C', stageDir],
          { encoding: 'utf8', timeout: 30 * 60_000 },
        );
        if (r.status !== 0 || !verifyNoSymlinks(stageDir)) {
          extrasOk = false;
          log.error('restoring adapters and vault failed', {
            archive,
            err: r.status !== 0 ? r.stderr || r.error : 'unexpected symlink in staged extras',
          });
        } else {
          const tsTag = new Date(now).toISOString().replace(/[:.]/g, '-');
          const swapped: { dest: string; backup: string | null }[] = [];
          try {
            for (const sub of ['adapters', 'vault'] as const) {
              const unpacked = join(stageDir, sub);
              if (!existsSync(unpacked)) continue;
              const dest = join(dataDir, sub);
              assertNotSymlink(dest);
              const prev = `${dest}.pre-restore-${tsTag}`;
              let hadPrev = false;
              if (existsSync(dest)) {
                renameSync(dest, prev);
                hadPrev = true;
              }
              renameSync(unpacked, dest);
              swapped.push({ dest, backup: hadPrev ? prev : null });
            }
            extrasOk = true;
          } catch (err) {
            for (const s of swapped.reverse()) {
              rmSync(s.dest, { recursive: true, force: true });
              if (s.backup && existsSync(s.backup)) renameSync(s.backup, s.dest);
            }
            extrasOk = false;
            log.error('swapping restored adapters and vault failed', { archive, err });
          }
        }
      } finally {
        rmSync(stageDir, { recursive: true, force: true });
      }
    }
  }
  log.warn('database restored from backup', { backup: pending.backup, previous_database: moved.length ? kept : null });
  record({
    backup: pending.backup,
    staged_at: stagedAt,
    ok: true,
    error: extrasOk === false ? 'the database was restored, but unpacking adapters and vault failed' : null,
    previous_database: moved.length ? kept : null,
    extras_ok: extrasOk,
  });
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
