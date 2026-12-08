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
import { DATA_SUBDIRS } from '@opentruffle/shared';
import { bool, type Command } from '../command.js';
import { type Ctx, SERVICE_USER } from '../context.js';
import { CliError, EXIT, errorMessage, UsageError } from '../exit.js';
import { unitActive, userSystemctl } from '../local.js';
import { formatBytes, formatTime, table } from '../output.js';

/**
 * `ot restore` (§6.4 Backups): put a nightly or manual backup back. Runs on the box as root or
 * the opentruffle user, because core cannot replace its own open database: core is stopped, the
 * current database is kept as `db/opentruffle.sqlite.pre-restore-<ts>` (with its WAL), the
 * snapshot is decompressed into place, and core is started again. `--extras` also restores the
 * adapters and the vault from the matching `.extras.tar.zst`.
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

export const restoreCommand: Command = {
  name: 'restore',
  summary: 'restore a backup (runs on the box; stops and restarts core)',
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
    'no-start': { type: 'boolean', description: 'leave core stopped afterwards' },
    yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' },
  },
  async run(ctx, a) {
    const config = ctx.config();
    if (bool(a, 'list')) {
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
