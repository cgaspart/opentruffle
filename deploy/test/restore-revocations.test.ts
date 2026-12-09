/**
 * A restore must not bring back access that was revoked after the backup was taken. Core applies
 * that rule in TypeScript (`keepRevocations`, packages/db/src/revocations.ts: `POST /system/restore`
 * and `ot restore`); the installer's update rollback applies it in shell with the sqlite3 command
 * (`ot_restore_db`, deploy/lib/backup.sh). Both run here on the same database, built by the real
 * migrations, and must leave the same sessions, credentials and push subscriptions.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Db, dbMigrationSource, keepRevocations, migrate, openDb } from '@opentruffle/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const deployDir = fileURLToPath(new URL('..', import.meta.url));
const serverMigrations = fileURLToPath(new URL('../../packages/server/migrations', import.meta.url));
const has = (cmd: string) => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;
const tools = has('sqlite3') && has('zstd');
/** The zstd command (the one the installer uses; node:zlib has zstd only from Node 22.15). */
const zstd = (...args: string[]) => {
  const r = spawnSync('zstd', ['-q', '-f', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`zstd ${args.join(' ')} failed: ${r.stderr}`);
};

const HOUR = 3600_000;

interface Access {
  sessions: { id: string; device_id: string | null }[];
  credentials: { id: string; kind: string; secret_hash: string | null; revoked: number }[];
  devices: { id: string; push_endpoint: string | null; push_p256dh: string | null; push_auth: string | null }[];
}

/** What a restore decides: who is signed in, which credentials work, who gets notifications. */
function access(db: Db): Access {
  return {
    sessions: db.prepare('SELECT id, device_id FROM sessions ORDER BY id').all() as Access['sessions'],
    credentials: db
      .prepare('SELECT id, kind, secret_hash, revoked_at IS NOT NULL AS revoked FROM credentials ORDER BY id')
      .all() as Access['credentials'],
    devices: db
      .prepare('SELECT id, push_endpoint, push_p256dh, push_auth FROM devices ORDER BY id')
      .all() as Access['devices'],
  };
}

const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe.skipIf(!tools)('installer restore and core restore revoke the same access', () => {
  let dir: string;
  let dbPath: string;
  let backup: string;
  let now: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-restore-parity-'));
    dbPath = join(dir, 'db', 'opentruffle.sqlite');
    backup = join(dir, 'backups', 'before.sqlite.zst');
    mkdirSync(join(dir, 'backups'), { recursive: true });
    now = Date.now();
    const db = openDb(dbPath);
    try {
      migrate(db, { sources: [dbMigrationSource(), { owner: 'server', dir: serverMigrations }] });
      const device = db.prepare(
        'INSERT INTO devices(id, name, push_endpoint, push_p256dh, push_auth, created_at) VALUES (?, ?, ?, ?, ?, 1)',
      );
      device.run('phone', 'Phone', 'https://push.example/phone', 'p256', 'auth');
      device.run('laptop', 'Lost laptop', 'https://push.example/laptop', 'p256', 'auth');
      device.run('tablet', 'Tablet', 'https://push.example/tablet-old', 'p256', 'auth');
      device.run('tv', 'No notifications', null, null, null);
      const session = db.prepare('INSERT INTO sessions(id, device_id, created_at, expires_at) VALUES (?, ?, 1, ?)');
      session.run('s-phone', 'phone', now + 24 * HOUR);
      session.run('s-laptop', 'laptop', now + 24 * HOUR);
      session.run('s-tablet', 'tablet', now + 24 * HOUR);
      // Still in the database being replaced, but expired there: not a session any more.
      session.run('s-stale', 'tv', now + 24 * HOUR);
      const credential = db.prepare(
        'INSERT INTO credentials(id, kind, label, secret_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, 1, ?)',
      );
      credential.run('pass', 'passphrase', null, 'hash-at-backup', null);
      credential.run('rec-1', 'recovery', null, 'r1', null);
      credential.run('rec-used', 'recovery', null, 'r2', 5);
      credential.run('key-kept', 'api_key', 'home automation', 'k1', null);
      credential.run('key-leaked', 'api_key', 'leaked', 'k2', null);
      credential.run('key-old', 'api_key', 'revoked before the backup', 'k3', 5);
      credential.run('passkey-kept', 'passkey', 'phone', null, null);
      credential.run('passkey-removed', 'passkey', 'laptop', null, null);
      db.exec(`VACUUM INTO '${join(dir, 'before.sqlite')}'`);
      zstd(join(dir, 'before.sqlite'), '-o', backup);

      // After the backup: the laptop is removed, a key and a passkey are revoked, the tablet
      // subscribes again from a new endpoint, a session runs out, and the passphrase changes.
      db.exec(`
        DELETE FROM sessions WHERE id = 's-laptop';
        UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL WHERE id = 'laptop';
        UPDATE devices SET push_endpoint = 'https://push.example/tablet-new' WHERE id = 'tablet';
        UPDATE credentials SET revoked_at = ${now} WHERE id IN ('key-leaked', 'passkey-removed');
        UPDATE credentials SET secret_hash = 'hash-now' WHERE id = 'pass';
        UPDATE sessions SET expires_at = ${now - HOUR} WHERE id = 's-stale';
        INSERT INTO sessions(id, device_id, created_at, expires_at) VALUES ('s-new', 'phone', 2, ${now + 24 * HOUR});
        INSERT INTO credentials(id, kind, label, secret_hash, created_at) VALUES ('key-new', 'api_key', 'new', 'k4', 2);
      `);
    } finally {
      db.close();
    }
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** The copy core would put in place: the backup with `keepRevocations` applied. */
  const coreRestore = (readable: boolean) => {
    const copy = join(dir, 'core-copy.sqlite');
    zstd('-d', backup, '-o', copy);
    const live = readable ? openDb(dbPath, { readonly: true, vec: false }) : null;
    try {
      keepRevocations(copy, live, now);
    } finally {
      live?.close();
    }
    const db = openDb(copy, { readonly: true, vec: false });
    try {
      return access(db);
    } finally {
      db.close();
    }
  };

  /** The database the installer leaves in place after `ot_restore_db`. */
  const installerRestore = () => {
    const r = spawnSync(
      'bash',
      ['-c', 'source lib/common.sh; source lib/backup.sh; ot_restore_db "$1"', 'restore', backup],
      {
        encoding: 'utf8',
        cwd: deployDir,
        env: { ...process.env, OT_DATA: dir, OT_USER: userInfo().username, NO_COLOR: '1' },
      },
    );
    if (r.status !== 0) throw new Error(`ot_restore_db failed (${r.status}): ${r.stderr}`);
    const db = openDb(dbPath, { readonly: true, vec: false });
    try {
      return { access: access(db), stderr: r.stderr };
    } finally {
      db.close();
    }
  };

  it('with the database being replaced readable: only what it still has survives', () => {
    const core = coreRestore(true);
    const installer = installerRestore();
    expect(installer.access).toEqual(core);
    // The rule itself, so that two implementations wrong in the same way do not pass.
    expect(ids(core.sessions)).toEqual(['s-phone', 's-tablet']);
    expect(ids(core.credentials.filter((c) => !c.revoked))).toEqual(['key-kept', 'pass', 'passkey-kept', 'rec-1']);
    expect(core.credentials.find((c) => c.id === 'pass')?.secret_hash).toBe('hash-at-backup');
    expect(ids(core.devices.filter((d) => d.push_endpoint))).toEqual(['phone']);
    expect(installer.stderr).not.toContain('could not be read');
  });

  it('with a database nobody has set up (a fresh install): the backup is taken as it is', () => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
    const fresh = openDb(dbPath);
    try {
      migrate(fresh, { sources: [dbMigrationSource(), { owner: 'server', dir: serverMigrations }] });
    } finally {
      fresh.close();
    }
    const core = coreRestore(true);
    const installer = installerRestore();
    expect(installer.access).toEqual(core);
    expect(ids(core.sessions)).toEqual(['s-laptop', 's-phone', 's-stale', 's-tablet']);
    expect(ids(core.credentials.filter((c) => !c.revoked))).toEqual([
      'key-kept',
      'key-leaked',
      'pass',
      'passkey-kept',
      'passkey-removed',
      'rec-1',
    ]);
    expect(ids(core.devices.filter((d) => d.push_endpoint))).toEqual(['laptop', 'phone', 'tablet']);
    expect(installer.stderr).not.toContain('could not be read');
  });

  it('with the database being replaced unreadable: every session, key, passkey and subscription goes', () => {
    const core = coreRestore(false);
    for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
    writeFileSync(dbPath, 'not a database');
    const installer = installerRestore();
    expect(installer.access).toEqual(core);
    expect(core.sessions).toEqual([]);
    expect(ids(core.credentials.filter((c) => !c.revoked))).toEqual(['pass', 'rec-1']);
    expect(core.devices.filter((d) => d.push_endpoint || d.push_p256dh || d.push_auth)).toEqual([]);
    expect(installer.stderr).toContain('could not be read');
  });
});
