import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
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
 */

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const CORE_UNIT = 'opentruffle-core.service';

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
  rmSync(dest, { force: true });
  if (!src.endsWith('.zst')) {
    copyFileSync(src, dest);
    return;
  }
  const z = zlib as unknown as { createZstdDecompress?: () => NodeJS.ReadWriteStream };
  if (typeof z.createZstdDecompress === 'function') {
    await pipeline(createReadStream(src), z.createZstdDecompress(), createWriteStream(dest, { mode: 0o600 }));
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
    if (!/^y(es)?$/i.test(answer.trim())) {
      ctx.err('cancelled');
      return EXIT.error;
    }
  }
  const r = await client.call('POST /system/restore', { body: { backup: shown.name, extras, confirm: 'RESTORE' } });
  let applied: AppliedCheck = { state: 'pending' };
  if (r.restarting) {
    if (!ctx.json) ctx.err('core is restarting with the restored database…');
    applied = await waitForApplied(ctx, client, r.staged_at);
  }
  const ok = !r.restarting || applied.state === 'applied';
  const result = {
    ok,
    restored: r.backup.name,
    extras: r.extras ? r.backup.extras : null,
    via: 'core' as const,
    restarting: r.restarting,
    /** Whether the restarted core reports the database replaced (null: core did not restart). */
    applied: r.restarting ? applied.state === 'applied' : null,
    core_healthy: r.restarting ? applied.state === 'applied' || applied.state === 'refused' : null,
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
 * it exits. An older core has no record: wait until the old process has gone away (a connection
 * error) before taking an answer as the new core, and report what can be known.
 */
async function waitForApplied(ctx: Ctx, client: ApiClient, stagedAt: number | undefined): Promise<AppliedCheck> {
  const deadline = ctx.deps.now() + RESTORE_WAIT_MS;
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
        if (!isDown(err)) throw err;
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
      await client.call('GET /auth/status', { timeoutMs: 5000 });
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
      await client.call('GET /auth/status', { timeoutMs: 5000 });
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
    const dbPath = join(config.data_dir, DATA_SUBDIRS.db);
    if (!bool(a, 'yes')) {
      const answer = await ctx.io.prompt(
        `Replace the database with ${backup.name} (${formatTime(backup.mtime)})? Changes since then are set aside. [y/N] `,
      );
      if (answer === null) throw new UsageError('this needs confirmation: pass --yes');
      if (!/^y(es)?$/i.test(answer.trim())) {
        ctx.err('cancelled');
        return EXIT.error;
      }
    }

    const tmp = `${dbPath}.restore`;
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
    try {
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(dbPath + suffix)) {
          renameSync(dbPath + suffix, kept + suffix);
          moved.push([dbPath + suffix, kept + suffix]);
        }
      }
      renameSync(tmp, dbPath);
      chmodSync(dbPath, 0o600);
      if (root) {
        const user = ctx.env.OT_SERVICE_USER || SERVICE_USER;
        const c = await ctx.deps.run('chown', [`${user}:${user}`, dbPath]);
        if (c.code !== 0) throw new CliError(`chown failed: ${c.stderr.trim()}`);
      }
      if (bool(a, 'extras') && backup.extras) {
        if (!ctx.json) ctx.err('restoring adapters and vault…');
        const t = await ctx.deps.run('tar', ['--zstd', '-xf', backup.extras, '-C', config.data_dir], {
          timeoutMs: 30 * 60_000,
        });
        if (t.code !== 0) throw new CliError(`tar failed: ${t.stderr.trim() || `exit ${t.code}`}`);
        if (root) {
          const user = ctx.env.OT_SERVICE_USER || SERVICE_USER;
          const dirs = ['adapters', 'vault'].map((d) => join(config.data_dir, d)).filter((d) => existsSync(d));
          if (dirs.length) await ctx.deps.run('chown', ['-R', `${user}:${user}`, ...dirs]);
        }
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
