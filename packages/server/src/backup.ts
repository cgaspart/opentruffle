import { randomBytes } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdCompress, constants as zc } from 'node:zlib';
import { openDb } from '@opentruffle/db';
import {
  type BackupResult,
  type Clock,
  DATA_SUBDIRS,
  type ExportResult,
  type Logger,
  routes,
  type SqlDb,
  THREAD_IDS,
} from '@opentruffle/shared';
import { filesUnder, partialPath, type TarEntry, writeTarZst } from './tar.js';

/** Backups kept per kind (§6.4: keep 7). */
export const BACKUP_KEEP = 7;
const EXPORT_KEEP = 3;
const DOWNLOAD_TTL_MS = 3600_000;

export interface BackupDeps {
  db: SqlDb;
  dataDir: string;
  clock: Clock;
  log: Logger;
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const stamp = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

/** `VACUUM INTO` a consistent copy of the live database (safe while core keeps writing), minus any private chat. */
function snapshot(db: SqlDb, path: string) {
  rmSync(path, { force: true });
  db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  // A private chat that is open now must not live on in the copy.
  const copy = openDb(path);
  try {
    if (tableExists(copy, 'nodes')) copy.prepare('DELETE FROM nodes WHERE thread_id = ?').run(THREAD_IDS.private);
    copy.pragma('journal_mode = DELETE');
  } finally {
    copy.close();
  }
}

const tableExists = (db: SqlDb, name: string) =>
  db.prepare<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
    ?.n === 1;

/**
 * Credential material removed from a data export's database copy. Exports are meant to leave the
 * box, so they carry no way to sign in or to impersonate it: the passphrase hash (crackable
 * offline), API-key and recovery-code hashes, passkeys and the WebAuthn user handle, sign-in
 * sessions, Web Push subscriptions (endpoint + keys are enough to push to the owner's phones),
 * app connection tokens, pending OAuth exchanges and the dev-mode VAPID keys.
 */
const EXPORT_SCRUB: { table: string; sql: string }[] = [
  { table: 'credentials', sql: 'DELETE FROM credentials' },
  { table: 'sessions', sql: 'DELETE FROM sessions' },
  { table: 'devices', sql: 'UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL' },
  { table: 'server_state', sql: "DELETE FROM server_state WHERE key LIKE 'webauthn.%'" },
  { table: 'app_connection_state', sql: 'UPDATE app_connection_state SET token_hash = NULL' },
  { table: 'app_oauth_pending', sql: 'DELETE FROM app_oauth_pending' },
  { table: 'notify_keys', sql: 'DELETE FROM notify_keys' },
];

/**
 * Strip credentials from a database snapshot, then VACUUM so the deleted rows leave no trace in
 * free pages, and leave it as a self-contained rollback-journal file.
 */
export function scrubExportDb(path: string): void {
  const db = openDb(path);
  try {
    db.pragma('secure_delete = ON');
    db.transaction(() => {
      for (const s of EXPORT_SCRUB) if (tableExists(db, s.table)) db.exec(s.sql);
    })();
    db.exec('VACUUM');
    db.pragma('journal_mode = DELETE');
  } finally {
    db.close();
  }
  for (const ext of ['-wal', '-shm']) rmSync(`${path}${ext}`, { force: true });
}

/** Keep the newest `keep` files in `dir` whose names match `re`. */
function rotate(dir: string, re: RegExp, keep: number) {
  const files = readdirSync(dir)
    .filter((f) => re.test(f))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t || b.f.localeCompare(a.f));
  for (const { f } of files.slice(keep)) rmSync(join(dir, f), { force: true });
}

/**
 * The nightly backup (JOB_TYPES.backup, 03:30) and `POST /system/backup`, in the installer's
 * layout (deploy/lib/backup.sh) so `install.sh restore` reads either:
 *   backups/opentruffle-<date>.sqlite.zst        VACUUM INTO snapshot
 *   backups/opentruffle-<date>.extras.tar.zst    adapters/ and vault/
 */
export async function runBackup(d: BackupDeps): Promise<BackupResult> {
  const dir = join(d.dataDir, DATA_SUBDIRS.backups);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = d.clock.now();
  const name = `opentruffle-${day(now)}`;
  const tmp = join(dir, `.${name}.${randomBytes(4).toString('hex')}.sqlite`);
  const dbOut = join(dir, `${name}.sqlite.zst`);
  const extrasOut = join(dir, `${name}.extras.tar.zst`);
  const partial = partialPath(dbOut);
  try {
    snapshot(d.db, tmp);
    await pipeline(
      createReadStream(tmp),
      createZstdCompress({ params: { [zc.ZSTD_c_compressionLevel]: 6 } }),
      createWriteStream(partial, { mode: 0o600 }),
    );
    renameSync(partial, dbOut);
  } finally {
    rmSync(tmp, { force: true });
    rmSync(partial, { force: true });
  }
  await writeTarZst(extrasOut, [
    ...filesUnder(join(d.dataDir, DATA_SUBDIRS.adapters), 'adapters'),
    ...filesUnder(join(d.dataDir, 'vault'), 'vault'),
  ]);
  rotate(dir, /^opentruffle-\d{4}-\d{2}-\d{2}\.sqlite\.zst$/, BACKUP_KEEP);
  rotate(dir, /^opentruffle-\d{4}-\d{2}-\d{2}\.extras\.tar\.zst$/, BACKUP_KEEP);
  const bytes = statSync(dbOut).size + statSync(extrasOut).size;
  d.log.info('backup written', { path: dbOut, bytes });
  return { path: dbOut, bytes, created_at: now };
}

/** One-time download links for data exports. */
export class ExportDownloads {
  private readonly links = new Map<string, { path: string; expiresAt: number }>();
  constructor(private readonly clock: Clock) {}

  issue(path: string): string {
    const now = this.clock.now();
    for (const [k, v] of this.links) if (v.expiresAt <= now) this.links.delete(k);
    const token = randomBytes(24).toString('base64url');
    this.links.set(token, { path, expiresAt: now + DOWNLOAD_TTL_MS });
    return token;
  }

  /** The file for a token (consumed). */
  take(token: string): string | null {
    const hit = this.links.get(token);
    this.links.delete(token);
    if (!hit || hit.expiresAt <= this.clock.now() || !existsSync(hit.path)) return null;
    return hit.path;
  }
}

/** `GET /system/exports/:token` without the token: `download_url` is relative to /api like every route path. */
export const EXPORT_DOWNLOAD_PREFIX = routes['GET /system/exports/:token'].path.replace(':token', '');

/** Regular files under the shared workspace, refusing symlinks and anything escaping the root. */
function workspaceExportEntries(dir: string, under: string): TarEntry[] {
  if (!existsSync(dir)) return [];
  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(dir);
  } catch {
    return [];
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];
  const realRoot = realpathSync(dir);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  return filesUnder(dir, under, {
    skip: (rel) => {
      try {
        const full = join(dir, rel);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) return true;
        if (st.isDirectory()) {
          const real = realpathSync(full);
          return real !== realRoot && !real.startsWith(rootPrefix);
        }
        if (!st.isFile()) return true;
        const real = realpathSync(full);
        return !real.startsWith(rootPrefix);
      } catch {
        return true;
      }
    },
  });
}

/**
 * `POST /system/export` (Settings → Privacy): the user's data as one tarball. It holds a database
 * snapshot, attachments, workspace files, Dream lessons and adapters, self-authored tools and
 * skills. Secrets (the vault), models and app installs are left out, and the snapshot is scrubbed
 * of credentials (scrubExportDb).
 */
export async function runExport(d: BackupDeps & { downloads: ExportDownloads }): Promise<ExportResult> {
  const dir = join(d.dataDir, 'exports');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const now = d.clock.now();
  const out = join(dir, `opentruffle-export-${stamp(now)}.tar.zst`);
  const tmp = join(dir, `.export-${randomBytes(4).toString('hex')}.sqlite`);
  try {
    snapshot(d.db, tmp);
    scrubExportDb(tmp);
    const st = statSync(tmp);
    await writeTarZst(out, [
      { name: 'opentruffle-export/db/opentruffle.sqlite', path: tmp, size: st.size, mtime: now },
      ...filesUnder(join(d.dataDir, DATA_SUBDIRS.blobs), 'opentruffle-export/blobs/sha256'),
      ...workspaceExportEntries(join(d.dataDir, DATA_SUBDIRS.workspace), 'opentruffle-export/workspace'),
      ...filesUnder(join(d.dataDir, DATA_SUBDIRS.dream), 'opentruffle-export/dream'),
      ...filesUnder(join(d.dataDir, DATA_SUBDIRS.adapters), 'opentruffle-export/adapters'),
      ...filesUnder(join(d.dataDir, DATA_SUBDIRS.tools), 'opentruffle-export/tools'),
      ...filesUnder(join(d.dataDir, DATA_SUBDIRS.skills), 'opentruffle-export/skills'),
      {
        name: 'opentruffle-export/README.txt',
        data: Buffer.from(
          'opentruffle data export\n\ndb/opentruffle.sqlite  the SQLite database (conversations, memory, cards, settings)\nblobs/sha256/           attachments by content hash\nworkspace/              persistent shared workspace files\ndream/, adapters/       Dream lessons, datasets and LoRA adapters\ntools/, skills/         self-authored tools and skills\n\nSecrets (the vault) and model weights are not included. The database copy has no sign-in\nmaterial: passphrase, API keys, recovery codes, passkeys, sessions, push subscriptions and app\ntokens are removed.\n',
        ),
        mtime: now,
      },
    ]);
  } finally {
    for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`]) rmSync(f, { force: true });
  }
  rotate(dir, /^opentruffle-export-.*\.tar\.zst$/, EXPORT_KEEP);
  const bytes = statSync(out).size;
  d.log.info('data export written', { path: out, bytes });
  return {
    path: out,
    bytes,
    created_at: now,
    download_url: `${EXPORT_DOWNLOAD_PREFIX}${d.downloads.issue(out)}`,
  };
}
