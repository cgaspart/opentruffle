import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { DATA_SUBDIRS, type RouteResponse } from '@opentruffle/shared';
import { bool, type Command } from '../command.js';
import { type Ctx, SERVICE_USER } from '../context.js';
import { reachableCore } from '../core-route.js';
import { ApiCallError, CliError, ConnectError, EXIT, errorMessage, UsageError } from '../exit.js';
import type { ApiClient } from '../http/client.js';
import { unitActive, userSystemctl } from '../local.js';
import { formatBytes, formatTime, table } from '../output.js';

/**
 * `ot restore` (§6.4 Backups): put a nightly or manual backup back.
 *
 * When core is reachable and the CLI is logged in, it goes through `POST /system/restore`: core
 * stages the snapshot, answers 202 and restarts, and swaps the database in before opening it
 * (works from any machine, no root). Success is reported only once the restarted core says it
 * applied that restore (`GET /system/backups` `last_restore`). Otherwise (core down, `--local`, a backup file path, or
 * `--no-start`) it runs on the box as root or the opentruffle user: core is stopped, the current
 * database is kept as `db/opentruffle.sqlite.pre-restore-<ts>` (with its WAL), the snapshot is
 * decompressed into place, and core is started again. `--extras` also restores the adapters and
 * the vault from the matching `.extras.tar.zst`.
 *
 * Either way, access revoked since the backup was taken stays revoked (`keepRevokedAccess`).
 */

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const CORE_UNIT = 'opentruffle-core.service';
const SERVICE_USER_RE = /^[a-z_][a-z0-9_-]*$/;
const ALLOWED_EXTRAS_ROOTS = new Set(['adapters', 'vault']);

let gnuTarCache: boolean | null = null;
function isGnuTar(): boolean {
  if (gnuTarCache === null) {
    const v = spawnSync('tar', ['--version'], { encoding: 'utf8', timeout: 5_000 });
    gnuTarCache = /GNU tar/i.test(`${v.stdout ?? ''}\n${v.stderr ?? ''}`);
  }
  return gnuTarCache;
}

/** Validate `OT_SERVICE_USER` before passing it to `chown` or `runuser`. */
export function validateServiceUser(raw: string | undefined): string {
  const user = raw || SERVICE_USER;
  if (!SERVICE_USER_RE.test(user)) {
    throw new CliError(`invalid OT_SERVICE_USER "${user}"`, EXIT.usage);
  }
  return user;
}

function assertNotSymlink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      throw new CliError(`refusing symlink path during restore: ${path}`);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/**
 * Validate `tar -tvf` (and optional `tar -tf`) output for an extras archive:
 * - Regular files (`-`) and directories (`d`) ONLY — rejects symlinks, hardlinks, devices, FIFOs.
 * - Paths strictly under `adapters/` or `vault/` — rejects leading `/`, `..`, `.`, `\`, and NUL.
 */
export function validateExtrasListing(tvfStdout: string, tfStdout?: string): void {
  const tvfLines = tvfStdout.split('\n').filter((l) => l.length > 0);
  const tfLines = tfStdout !== undefined ? tfStdout.split('\n').filter((l) => l.length > 0) : null;
  if (tfLines && tfLines.length > 0 && tvfLines.length !== tfLines.length) {
    throw new CliError('extras archive has mismatched member listing (possible embedded newline)');
  }
  for (let i = 0; i < tvfLines.length; i++) {
    const verbose = tvfLines[i]!;
    if (!/^[-d][rwxstST-]{9}[.+@]?\s/.test(verbose)) {
      throw new CliError(`disallowed member type in extras archive: ${verbose.slice(0, 120)}`);
    }
    let rawPath: string;
    if (tfLines && tfLines.length === tvfLines.length) {
      rawPath = tfLines[i]!;
      // Symlinks append ` -> <target>` and hardlinks append ` link to <target>` in `-tvf`.
      if (!verbose.endsWith(rawPath)) {
        throw new CliError(`disallowed link member in extras archive: ${verbose.slice(0, 120)}`);
      }
    } else {
      if (verbose.includes(' -> ') || verbose.includes(' link to ')) {
        throw new CliError(`disallowed link member in extras archive: ${verbose.slice(0, 120)}`);
      }
      const m = /\s(\S.*)$/.exec(verbose);
      rawPath = m?.[1] ?? '';
    }
    if (!rawPath || rawPath.startsWith('/') || rawPath.includes('\\') || rawPath.includes('\0')) {
      throw new CliError(`disallowed member path in extras archive: ${rawPath}`);
    }
    const trimmed = rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
    const parts = trimmed.split('/');
    if (parts.length === 0 || !ALLOWED_EXTRAS_ROOTS.has(parts[0]!)) {
      throw new CliError(`extras archive member outside adapters/ and vault/: ${rawPath}`);
    }
    for (const seg of parts) {
      if (!seg || seg === '.' || seg === '..') {
        throw new CliError(`path traversal segment in extras archive: ${rawPath}`);
      }
    }
  }
}

async function inspectExtrasArchive(ctx: Ctx, archive: string): Promise<void> {
  if (!existsSync(archive) || !lstatSync(archive).isFile()) {
    throw new CliError(`extras archive is not a regular file: ${archive}`);
  }
  const localFlag = isGnuTar() ? ['--force-local'] : [];
  if (!isGnuTar() && archive.includes(':')) {
    throw new CliError(`refusing archive path containing ':' without GNU tar --force-local: ${archive}`);
  }
  const tvf = await ctx.deps.run('tar', ['--zstd', ...localFlag, '-tvf', archive], { timeoutMs: 5 * 60_000 });
  if (tvf.code !== 0) {
    throw new CliError(`cannot inspect extras archive: ${tvf.stderr.trim() || `tar exit ${tvf.code}`}`);
  }
  const tf = await ctx.deps.run('tar', ['--zstd', ...localFlag, '-tf', archive], { timeoutMs: 5 * 60_000 });
  if (tf.code !== 0) {
    throw new CliError(`cannot list extras archive: ${tf.stderr.trim() || `tar exit ${tf.code}`}`);
  }
  validateExtrasListing(tvf.stdout, tf.stdout);
}

function cancelled(ctx: Ctx): number {
  if (ctx.json) {
    ctx.printJson({
      ok: false,
      exit_code: EXIT.error,
      cancelled: true,
      error: { code: 'cancelled', message: 'cancelled' },
    });
  } else {
    ctx.err('cancelled');
  }
  return EXIT.error;
}

export interface BackupFile {
  path: string;
  name: string;
  bytes: number;
  mtime: number;
  extras: string | null;
}

export function listBackups(dataDir: string): BackupFile[] {
  const dir = join(dataDir, DATA_SUBDIRS.backups);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /\.sqlite(\.zst)?$/.test(f) && !f.startsWith('.'))
    .map((name) => {
      const path = join(dir, name);
      const st = statSync(path);
      const extrasName = name.replace(/\.sqlite(\.zst)?$/, '.extras.tar.zst');
      return {
        path,
        name,
        bytes: st.size,
        mtime: st.mtimeMs,
        extras: existsSync(join(dir, extrasName)) ? join(dir, extrasName) : null,
      };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

/** A path, a date (`2026-12-01`), a file name in backups/, or `latest`. */
export function resolveBackup(dataDir: string, ref: string, cwd: string): BackupFile {
  const all = listBackups(dataDir);
  if (ref === 'latest') {
    const latest = all.find((b) => b.name.startsWith('opentruffle-'));
    if (!latest) throw new CliError(`no backups in ${join(dataDir, DATA_SUBDIRS.backups)}`);
    return latest;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(ref)) {
    const hit = all.find((b) => b.name === `opentruffle-${ref}.sqlite.zst` || b.name === `opentruffle-${ref}.sqlite`);
    if (!hit) throw new CliError(`no backup from ${ref} (see: ot restore --list)`);
    return hit;
  }
  const byName = all.find((b) => b.name === ref);
  if (byName) return byName;
  const path = resolve(cwd, ref);
  if (!existsSync(path) || !statSync(path).isFile()) throw new CliError(`backup not found: ${ref}`, EXIT.usage);
  const extras = path.replace(/\.sqlite(\.zst)?$/, '.extras.tar.zst');
  return {
    path,
    name: basename(path),
    bytes: statSync(path).size,
    mtime: statSync(path).mtimeMs,
    extras: extras !== path && existsSync(extras) ? extras : null,
  };
}

async function decompress(ctx: Ctx, src: string, dest: string): Promise<void> {
  assertNotSymlink(dirname(dest));
  assertNotSymlink(dest);
  rmSync(dest, { force: true });
  if (!src.endsWith('.zst')) {
    copyFileSync(src, dest, fsConstants.COPYFILE_EXCL);
    chmodSync(dest, 0o600);
    return;
  }
  const z = zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream };
  if (typeof z.createZstdDecompress === 'function') {
    await pipeline(
      createReadStream(src),
      z.createZstdDecompress(),
      createWriteStream(dest, { flags: 'wx', mode: 0o600 }),
    );
    return;
  }
  const r = await ctx.deps.run('zstd', ['-q', '-d', '-f', '-o', dest, src], { timeoutMs: 30 * 60_000 });
  if (r.code !== 0) throw new CliError(`zstd failed: ${r.stderr.trim() || `exit ${r.code}`}`);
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

/**
 * A backup holds the sign-in state of its day. Before the decompressed `copy` replaces the
 * database at `livePath`, apply the rule core applies to its own restores (`keepRevocations`): a
 * session, API key, passkey or push subscription from the backup survives only if the database
 * being replaced still has it. A database that cannot be read vouches for nothing, so all of them
 * are revoked (`all`) and the owner signs in again with the passphrase; one nobody has set up yet
 * (a fresh install the backup is being moved onto) has revoked nothing, and the backup is taken as
 * it is (`as_is`). The passphrase and the recovery codes are always the backup's. Throws when the
 * copy itself cannot be opened.
 */
async function keepRevokedAccess(
  copy: string,
  livePath: string,
  now: number,
): Promise<'since_backup' | 'all' | 'as_is'> {
  const { keepRevocations, openDb } = await import('@opentruffle/db');
  try {
    const live = openDb(livePath, { readonly: true, vec: false });
    try {
      return keepRevocations(copy, live, now);
    } finally {
      live.close();
    }
  } catch {
    return keepRevocations(copy, null, now);
  }
}

async function waitCore(ctx: Ctx, timeoutMs: number): Promise<boolean> {
  const c = ctx.configLenient();
  const url = `http://127.0.0.1:${c.server.port}/api/auth/status`;
  const deadline = ctx.deps.now() + timeoutMs;
  while (ctx.deps.now() < deadline) {
    try {
      const r = await ctx.deps.fetch(url, { signal: AbortSignal.timeout(5000) });
      if (r.ok) return true;
    } catch {
      // not up yet
    }
    await ctx.deps.sleep(2000);
  }
  return false;
}

/** `latest`, a date or a backup name → a name from `GET /system/backups`; null for a file path. */
function remoteBackupName(ref: string, names: string[]): string | null {
  if (ref === 'latest') return 'latest';
  if (/^\d{4}-\d{2}-\d{2}$/.test(ref)) {
    const hit = names.find((n) => n === `opentruffle-${ref}.sqlite.zst` || n === `opentruffle-${ref}.sqlite`);
    if (!hit) throw new CliError(`no backup from ${ref} (see: ot restore --list)`);
    return hit;
  }
  return names.includes(ref) ? ref : null;
}

async function restoreViaCore(ctx: Ctx, client: ApiClient, ref: string, extras: boolean, yes: boolean) {
  let backups: RouteResponse<'GET /system/backups'>['backups'];
  try {
    backups = (await client.call('GET /system/backups')).backups;
  } catch (err) {
    // An older core without the restore routes: restore locally.
    if (err instanceof ApiCallError && err.status === 404) return null;
    throw err;
  }
  const name = remoteBackupName(
    ref,
    backups.map((b) => b.name),
  );
  if (name === null) return null;
  const shown =
    name === 'latest' ? backups.find((b) => b.name.startsWith('opentruffle-')) : backups.find((b) => b.name === name);
  if (!shown) throw new CliError('no backups on the box');
  if (extras && !shown.extras) throw new CliError(`no extras archive next to ${shown.name}`, EXIT.usage);
  if (!yes) {
    const answer = await ctx.io.prompt(
      `Replace the database with ${shown.name} (${formatTime(shown.created_at)})? Changes since then are set aside. [y/N] `,
    );
    if (answer === null) throw new UsageError('this needs confirmation: pass --yes');
    if (!/^y(es)?$/i.test(answer.trim())) return cancelled(ctx);
  }
  const r = await client.call('POST /system/restore', { body: { backup: shown.name, extras, confirm: 'RESTORE' } });
  let applied: AppliedCheck = { state: 'pending' };
  if (r.restarting) {
    if (!ctx.json) ctx.err('core is restarting with the restored database…');
    applied = await waitForApplied(ctx, client, r.staged_at);
  }
  const ok = !r.restarting || applied.state === 'applied' || applied.state === 'reauth';
  const result = {
    ok,
    restored: r.backup.name,
    extras: r.extras ? r.backup.extras : null,
    via: 'core' as const,
    restarting: r.restarting,
    /** Whether the restarted core reports the database replaced (null: core did not restart or reauth needed). */
    applied: r.restarting ? (applied.state === 'reauth' ? null : applied.state === 'applied') : null,
    core_healthy: r.restarting
      ? applied.state === 'applied' || applied.state === 'refused' || applied.state === 'reauth'
      : null,
    ...(applied.state === 'reauth' ? { reauth_required: true } : {}),
    error: applied.state === 'refused' || applied.state === 'timeout' ? applied.error : null,
    previous_database: applied.state === 'applied' ? applied.previous : null,
  };
  if (ctx.json) ctx.printJson(result);
  else if (!r.restarting) {
    ctx.out(`staged ${r.backup.name}${r.extras ? ' with adapters and vault' : ''}`);
    ctx.out('the restore is applied the next time core starts');
  } else if (applied.state === 'applied') {
    ctx.out(`restored ${r.backup.name}${r.extras ? ' with adapters and vault' : ''}`);
    if (applied.previous) ctx.out(`the previous database is at ${applied.previous}`);
    if (applied.error) ctx.out(`! ${applied.error}`);
  } else if (applied.state === 'reauth') {
    ctx.out(`restored ${r.backup.name}${r.extras ? ' with adapters and vault' : ''}`);
    ctx.out('core is back up, but the restored database does not include your current CLI API key; run `ot login`');
  } else if (applied.state === 'refused') {
    ctx.out(`! ${r.backup.name} was not restored: ${applied.error}`);
  } else {
    const why = applied.state === 'timeout' ? applied.error : 'the restore could not be confirmed';
    ctx.out(`! ${why} (check: ot restore --list, ot doctor)`);
  }
  return ok ? EXIT.ok : EXIT.error;
}

type AppliedCheck =
  | { state: 'pending' }
  | { state: 'applied'; previous: string | null; error: string | null }
  | { state: 'reauth' }
  | { state: 'refused'; error: string }
  | { state: 'timeout'; error: string };

/** How long the restarted core may take to come back (decompressing extras included). */
const RESTORE_WAIT_MS = 180_000;
/** Without an outcome record (older core): how long to wait for the old process to go away. */
const OLD_CORE_GONE_MS = 60_000;

const isDown = (err: unknown) =>
  err instanceof ConnectError || (err instanceof ApiCallError && (err.exitCode === EXIT.tempfail || err.status >= 502));

/**
 * After the 202: confirm that a *new* core started and applied the restore. A current core
 * records the outcome of each staged restore (`GET /system/backups` `last_restore`, matched by
 * `staged_at`), so the answer is exact: the old core keeps answering with an older record until
 * it exits. If restoring an older backup drops the current CLI API key (HTTP 401), checks
 * unauthenticated `GET /auth/status` so the operator is told cleanly to run `ot login`.
 */
async function waitForApplied(ctx: Ctx, client: ApiClient, stagedAt: number | undefined): Promise<AppliedCheck> {
  const deadline = ctx.deps.now() + RESTORE_WAIT_MS;
  const anon = ctx.client({
    auth: false,
    baseUrl: client.options.baseUrl,
    ...(client.options.ca ? { ca: String(client.options.ca) } : {}),
  });
  if (stagedAt !== undefined) {
    while (ctx.deps.now() < deadline) {
      try {
        const { last_restore: last } = await client.call('GET /system/backups', { timeoutMs: 5000 });
        if (last && last.staged_at === stagedAt) {
          return last.ok
            ? { state: 'applied', previous: last.previous_database, error: last.error }
            : { state: 'refused', error: last.error ?? 'the restarted core kept the previous database' };
        }
      } catch (err) {
        if (err instanceof ApiCallError && err.status === 401) {
          try {
            await anon.call('GET /auth/status', { timeoutMs: 5000 });
            return { state: 'reauth' };
          } catch (statusErr) {
            if (!isDown(statusErr)) throw err;
          }
        } else if (!isDown(err)) {
          throw err;
        }
      }
      await ctx.deps.sleep(2000);
    }
    return { state: 'timeout', error: 'core did not report the restore as applied in time' };
  }
  // Older core: first see the old process go, then the new one answer.
  let wentDown = false;
  const goneBy = Math.min(deadline, ctx.deps.now() + OLD_CORE_GONE_MS);
  while (ctx.deps.now() < goneBy) {
    try {
      await anon.call('GET /auth/status', { timeoutMs: 5000 });
    } catch (err) {
      if (!isDown(err)) throw err;
      wentDown = true;
      break;
    }
    await ctx.deps.sleep(500);
  }
  if (!wentDown) return { state: 'timeout', error: 'core did not restart, so the restore was not applied yet' };
  while (ctx.deps.now() < deadline) {
    try {
      await anon.call('GET /auth/status', { timeoutMs: 5000 });
      // An older core cannot say whether the swap succeeded; it is back, which is all we know.
      return { state: 'applied', previous: null, error: null };
    } catch (err) {
      if (!isDown(err)) throw err;
      await ctx.deps.sleep(2000);
    }
  }
  return { state: 'timeout', error: 'core is not answering yet after the restart' };
}

function listLocal(ctx: Ctx): number {
  const config = ctx.config();
  const all = listBackups(config.data_dir);
  if (ctx.json) ctx.printJson({ backups: all });
  else if (!all.length) ctx.out(`no backups in ${join(config.data_dir, DATA_SUBDIRS.backups)}`);
  else
    ctx.out(
      table(
        all.map((b) => [b.name, formatBytes(b.bytes), formatTime(b.mtime), b.extras ? 'extras' : '']),
        ['BACKUP', 'SIZE', 'TAKEN', ''],
      ),
    );
  return EXIT.ok;
}

export const restoreCommand: Command = {
  name: 'restore',
  summary: 'restore a backup (through core when it is reachable, else on the box)',
  usage: '<backup|date|latest>',
  maxPositionals: 1,
  description: `Backups live in <data>/backups/ (nightly at 03:30, and \`ot backup\`). The current database
is kept next to it as db/opentruffle.sqlite.pre-restore-<timestamp>.

Examples:
  ot restore --list
  sudo ot restore latest
  sudo ot restore 2026-12-01 --extras`,
  options: {
    list: { type: 'boolean', short: 'l', description: 'list the backups on this box' },
    extras: { type: 'boolean', description: 'also restore adapters/ and vault/ from the .extras.tar.zst' },
    'no-start': { type: 'boolean', description: 'leave core stopped afterwards (local restore)' },
    local: { type: 'boolean', description: 'restore on the box directly even when core is reachable' },
    yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' },
  },
  async run(ctx, a) {
    const local = bool(a, 'local') || bool(a, 'no-start');
    const ref0 = a.positionals[0];
    if (!local && (bool(a, 'list') || ref0)) {
      const client = await reachableCore(ctx);
      if (client) {
        if (bool(a, 'list')) {
          const backups = await client
            .call('GET /system/backups')
            .then((r) => r.backups)
            .catch((err: unknown) => {
              if (err instanceof ApiCallError && err.status === 404) return null;
              throw err;
            });
          if (backups === null) return listLocal(ctx);
          if (ctx.json) ctx.printJson({ backups });
          else if (!backups.length) ctx.out('no backups on the box');
          else
            ctx.out(
              table(
                backups.map((b) => [b.name, formatBytes(b.bytes), formatTime(b.created_at), b.extras ? 'extras' : '']),
                ['BACKUP', 'SIZE', 'TAKEN', ''],
              ),
            );
          return EXIT.ok;
        }
        const code = await restoreViaCore(ctx, client, ref0!, bool(a, 'extras'), bool(a, 'yes'));
        if (code !== null) return code;
      }
    }
    const config = ctx.config();
    if (bool(a, 'list')) return listLocal(ctx);
    const ref = a.positionals[0];
    if (!ref) throw new UsageError('missing backup (a path, a date like 2026-12-01, or latest); see --list');
    const backup = resolveBackup(config.data_dir, ref, ctx.deps.cwd);
    if (bool(a, 'extras') && !backup.extras) throw new CliError(`no extras archive next to ${backup.name}`, EXIT.usage);
    const root = ctx.deps.uid === 0;
    const serviceUser = root ? validateServiceUser(ctx.env.OT_SERVICE_USER) : SERVICE_USER;
    const dbDir = join(config.data_dir, 'db');
    const dbPath = join(config.data_dir, DATA_SUBDIRS.db);
    assertNotSymlink(config.data_dir);
    assertNotSymlink(dbDir);
    for (const suffix of ['', '-wal', '-shm']) assertNotSymlink(dbPath + suffix);
    if (bool(a, 'extras') && backup.extras) {
      for (const sub of ['adapters', 'vault']) assertNotSymlink(join(config.data_dir, sub));
      await inspectExtrasArchive(ctx, backup.extras);
    }
    if (!bool(a, 'yes')) {
      const answer = await ctx.io.prompt(
        `Replace the database with ${backup.name} (${formatTime(backup.mtime)})? Changes since then are set aside. [y/N] `,
      );
      if (answer === null) throw new UsageError('this needs confirmation: pass --yes');
      if (!/^y(es)?$/i.test(answer.trim())) return cancelled(ctx);
    }

    mkdirSync(dbDir, { recursive: true });
    const tmp = `${dbPath}.restore.${randomBytes(6).toString('hex')}`;
    if (!ctx.json) ctx.err(`decompressing ${backup.name}…`);
    try {
      await decompress(ctx, backup.path, tmp);
      if (!isSqlite(tmp)) throw new CliError(`${backup.name} is not an SQLite database`);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err instanceof CliError ? err : new CliError(`cannot read ${backup.name}: ${errorMessage(err)}`);
    }

    const wasActive = await unitActive(ctx, CORE_UNIT);
    if (wasActive) {
      if (!ctx.json) ctx.err('stopping core…');
      const r = await userSystemctl(ctx, ['stop', CORE_UNIT]);
      if (r.code !== 0) {
        rmSync(tmp, { force: true });
        throw new CliError(`cannot stop core: ${r.stderr.trim() || `systemctl exit ${r.code}`}`);
      }
    }

    const stamp = new Date(ctx.deps.now()).toISOString().replace(/[:.]/g, '-');
    const kept = `${dbPath}.pre-restore-${stamp}`;
    const moved: [string, string][] = [];
    // On a box with no database yet, or one nobody has set up, there is nothing to compare with:
    // the backup is taken as it is.
    let revoked: 'since_backup' | 'all' | null = null;
    try {
      assertNotSymlink(dbDir);
      for (const suffix of ['', '-wal', '-shm']) assertNotSymlink(dbPath + suffix);
      if (existsSync(dbPath)) {
        const applied = await keepRevokedAccess(tmp, dbPath, ctx.deps.now());
        revoked = applied === 'as_is' ? null : applied;
        if (revoked === 'all') {
          ctx.err(
            '! the current database could not be read: every device is signed out, and the API keys and passkeys in the backup are revoked. Sign in with the passphrase.',
          );
        }
      }
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(dbPath + suffix)) {
          renameSync(dbPath + suffix, kept + suffix);
          moved.push([dbPath + suffix, kept + suffix]);
        }
      }
      renameSync(tmp, dbPath);
      assertNotSymlink(dbPath);
      chmodSync(dbPath, 0o600);
      if (root) {
        // `-h` never follows symlinks.
        const c = await ctx.deps.run('chown', ['-h', `${serviceUser}:${serviceUser}`, dbPath]);
        if (c.code !== 0) throw new CliError(`chown failed: ${c.stderr.trim()}`);
      }
      if (bool(a, 'extras') && backup.extras) {
        if (!ctx.json) ctx.err('restoring adapters and vault…');
        for (const sub of ['adapters', 'vault']) assertNotSymlink(join(config.data_dir, sub));
        const gnuFlags = isGnuTar() ? ['--force-local', '--no-overwrite-dir'] : [];
        const tarArgs = [
          '--zstd',
          ...gnuFlags,
          '--no-same-owner',
          '--no-same-permissions',
          '-xf',
          backup.extras,
          '-C',
          config.data_dir,
        ];
        // Drop root privileges before running `tar` so untrusted archives never extract as root.
        const t = root
          ? await ctx.deps.run('runuser', ['-u', serviceUser, '--', 'tar', ...tarArgs], { timeoutMs: 30 * 60_000 })
          : await ctx.deps.run('tar', tarArgs, { timeoutMs: 30 * 60_000 });
        if (t.code !== 0) throw new CliError(`tar failed: ${t.stderr.trim() || `exit ${t.code}`}`);
      }
    } catch (err) {
      // Put the previous database back.
      rmSync(tmp, { force: true });
      if (moved.length) {
        rmSync(dbPath, { force: true });
        for (const [from, to] of moved) if (existsSync(to)) renameSync(to, from);
      }
      if (wasActive) await userSystemctl(ctx, ['start', CORE_UNIT]);
      throw err instanceof CliError ? err : new CliError(`restore failed: ${errorMessage(err)}`);
    }

    let started = false;
    let healthy: boolean | null = null;
    if (wasActive && !bool(a, 'no-start')) {
      if (!ctx.json) ctx.err('starting core…');
      const r = await userSystemctl(ctx, ['start', CORE_UNIT]);
      started = r.code === 0;
      if (!started) ctx.err(`! core did not start: ${r.stderr.trim()}`);
      else healthy = await waitCore(ctx, 120_000);
    }
    const result = {
      ok: !wasActive || bool(a, 'no-start') || (started && healthy === true),
      restored: backup.path,
      extras: bool(a, 'extras') ? backup.extras : null,
      previous_database: moved.length ? kept : null,
      /** Which access from the backup was revoked: what the replaced database no longer had, all of it, or none (no set-up database to compare). */
      access_revoked: revoked,
      core_started: started,
      core_healthy: healthy,
    };
    if (ctx.json) ctx.printJson(result);
    else {
      ctx.out(`restored ${backup.name}${result.extras ? ' with adapters and vault' : ''}`);
      if (result.previous_database) ctx.out(`the previous database is at ${result.previous_database}`);
      if (started && !healthy) ctx.out('! core started but is not answering yet (check: ot doctor)');
      if (!wasActive)
        ctx.out(
          `core was not running; start it with: systemctl --user${root ? ' -M opentruffle@' : ''} start ${CORE_UNIT}`,
        );
    }
    return result.ok ? EXIT.ok : EXIT.error;
  },
};
