import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate, openDb } from '@opentruffle/db';
import { createFakeClock, createMemoryLogger } from '@opentruffle/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isCredentialRoute } from '../src/auth/middleware.js';
import { EXPORT_DOWNLOAD_PREFIX, runBackup } from '../src/backup.js';
import { migrationSources } from '../src/core.js';
import { applyStagedRestore, listBackups, RestoreError, readLastRestore, stageRestore } from '../src/restore.js';
import { type Booted, boot, Client, PASSPHRASE, signedIn } from './helpers.js';

describe('restore (stage, then apply at start)', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'ot-restore-'));
  });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  const log = createMemoryLogger('error').log;
  const liveDb = () => join(dataDir, 'db', 'opentruffle.sqlite');
  const probe = (path: string) => {
    const db = openDb(path);
    try {
      return (db.prepare('SELECT value FROM server_state WHERE key = ?').get('probe') as { value: string } | undefined)
        ?.value;
    } finally {
      db.close?.();
    }
  };

  it('lists backups, stages one by name and swaps it in before the database opens', async () => {
    const clock = createFakeClock(Date.UTC(2026, 11, 1, 3, 30));
    mkdirSync(join(dataDir, 'db'), { recursive: true });
    const db = openDb(liveDb());
    migrate(db, { sources: migrationSources(), now: () => clock.now() });
    db.prepare("INSERT INTO server_state(key, value, updated_at) VALUES ('probe', '\"old\"', 1)").run();
    await runBackup({ db, dataDir, clock, log });
    db.prepare("UPDATE server_state SET value = '\"new\"' WHERE key = 'probe'").run();
    db.close?.();

    const backups = listBackups(dataDir);
    expect(backups.map((b) => b.name)).toEqual(['opentruffle-2026-12-01.sqlite.zst']);
    expect(backups[0]?.extras).toBe('opentruffle-2026-12-01.extras.tar.zst');

    await expect(
      stageRestore({ dataDir, log, now: () => 1 }, { backup: '../../etc/passwd', confirm: 'RESTORE' }),
    ).rejects.toBeInstanceOf(RestoreError);
    const staged = await stageRestore({ dataDir, log, now: () => 1 }, { backup: 'latest', confirm: 'RESTORE' });
    expect(staged.backup.name).toBe('opentruffle-2026-12-01.sqlite.zst');
    // Nothing live changed yet.
    expect(probe(liveDb())).toBe('"new"');

    expect(staged.staged_at).toBe(1);
    expect(readdirSync(join(dataDir, 'restore')).sort()).toEqual(['pending.json', 'staged.sqlite']);
    expect(applyStagedRestore(dataDir, log, Date.UTC(2026, 11, 2))).toBe('opentruffle-2026-12-01.sqlite.zst');
    expect(probe(liveDb())).toBe('"old"');
    expect(readLastRestore(dataDir)).toMatchObject({
      backup: 'opentruffle-2026-12-01.sqlite.zst',
      staged_at: 1,
      ok: true,
      error: null,
      applied_at: Date.UTC(2026, 11, 2),
      extras_ok: null,
    });
    expect(readLastRestore(dataDir)?.previous_database).toMatch(/opentruffle\.sqlite\.pre-restore-/);
    expect(readdirSync(join(dataDir, 'db')).some((f) => f.startsWith('opentruffle.sqlite.pre-restore-'))).toBe(true);
    // Applied once.
    expect(applyStagedRestore(dataDir, log)).toBeNull();
  });

  it('records a staged restore that could not be applied, and keeps the old database', async () => {
    mkdirSync(join(dataDir, 'db'), { recursive: true });
    const db = openDb(liveDb());
    db.prepare('CREATE TABLE server_state(key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)').run();
    db.prepare("INSERT INTO server_state VALUES ('probe', '\"live\"', 1)").run();
    db.close?.();
    mkdirSync(join(dataDir, 'restore'), { recursive: true });
    writeFileSync(
      join(dataDir, 'restore', 'pending.json'),
      JSON.stringify({ backup: 'opentruffle-2026-12-01.sqlite.zst', extras: null, staged_at: 42 }),
    );
    // No staged.sqlite next to the marker.
    expect(applyStagedRestore(dataDir, log, 99)).toBeNull();
    expect(probe(liveDb())).toBe('"live"');
    expect(readLastRestore(dataDir)).toEqual({
      backup: 'opentruffle-2026-12-01.sqlite.zst',
      staged_at: 42,
      ok: false,
      error: expect.stringMatching(/missing or not an SQLite database/),
      applied_at: 99,
      previous_database: null,
      extras_ok: null,
    });
  });

  it('refuses a backup with an SQLite header but a broken body', async () => {
    mkdirSync(join(dataDir, 'backups'), { recursive: true });
    const torn = Buffer.alloc(8192, 0x5a);
    Buffer.from('SQLite format 3\0', 'latin1').copy(torn);
    writeFileSync(join(dataDir, 'backups', 'opentruffle-2026-12-01.sqlite'), torn);
    await expect(
      stageRestore({ dataDir, log, now: () => 1 }, { backup: 'opentruffle-2026-12-01.sqlite', confirm: 'RESTORE' }),
    ).rejects.toMatchObject({ code: 'corrupt' });
    expect(readdirSync(join(dataDir, 'restore'))).toEqual([]);
    expect(applyStagedRestore(dataDir, log)).toBeNull();
  });

  it('refuses a backup that is not SQLite and leaves nothing staged', async () => {
    mkdirSync(join(dataDir, 'backups'), { recursive: true });
    writeFileSync(join(dataDir, 'backups', 'opentruffle-2026-12-01.sqlite'), 'not a database at all');
    await expect(
      stageRestore({ dataDir, log, now: () => 1 }, { backup: 'opentruffle-2026-12-01.sqlite', confirm: 'RESTORE' }),
    ).rejects.toMatchObject({ code: 'not_sqlite' });
    expect(applyStagedRestore(dataDir, log)).toBeNull();
  });
});

describe('contract routes on the running server', () => {
  let b: Booted;
  beforeEach(async () => {
    b = await boot();
  });
  afterEach(async () => {
    await b.close();
  });

  it('login can return the session token for clients without a cookie jar', async () => {
    await signedIn(b.url);
    const anon = new Client(b.url);
    const plain = await anon.req<{ token?: string }>('POST', '/api/auth/login', { passphrase: PASSPHRASE });
    expect(plain.status).toBe(200);
    expect(plain.body.token).toBeUndefined();
    const cli = new Client(b.url, { origin: null });
    const r = await cli.req<{ token?: string }>('POST', '/api/auth/login', {
      passphrase: PASSPHRASE,
      return_token: true,
    });
    expect(r.status).toBe(200);
    expect(typeof r.body.token).toBe('string');
    const fresh = new Client(b.url);
    fresh.cookie = `ot_session=${r.body.token}`;
    expect((await fresh.req('GET', '/api/system/backups')).status).toBe(200);
  });

  it('serves the LAN CA without a session and lists backups and restores behind one', async () => {
    const anon = new Client(b.url);
    // No CA in this box: 404, not 401.
    expect((await anon.req('GET', '/api/system/lan/ca.crt')).status).toBe(404);
    expect((await anon.req('GET', '/api/system/backups')).status).toBe(401);
    const c = await signedIn(b.url);
    expect((await c.req('GET', '/api/system/backups')).body).toEqual({ backups: [], last_restore: null });
    const missing = await c.req('POST', '/api/system/restore', { backup: 'latest', confirm: 'RESTORE' });
    expect(missing.status).toBe(404);
    const unconfirmed = await c.req('POST', '/api/system/restore', { backup: 'latest' });
    expect(unconfirmed.status).toBe(400);
  });

  it('exposes the last update result and the export download path from the contract', async () => {
    mkdirSync(join(b.dataDir, 'updates'), { recursive: true });
    writeFileSync(
      join(b.dataDir, 'updates', 'last-result.json'),
      JSON.stringify({ ok: true, from: '1.0.0', to: '1.1.0', error: null, dream_doctor: 'passed', finished_at: 5 }),
    );
    const c = await signedIn(b.url);
    const r = await c.req<{ last_result: unknown }>('GET', '/api/system/updates');
    expect(r.body.last_result).toEqual({
      ok: true,
      from: '1.0.0',
      to: '1.1.0',
      error: null,
      dream_doctor: 'passed',
      finished_at: 5,
    });
    expect(EXPORT_DOWNLOAD_PREFIX).toBe('/system/exports/');
    expect(readFileSync(join(b.dataDir, 'updates', 'last-result.json'), 'utf8')).toContain('1.1.0');
  });
});

describe('credential routes', () => {
  it('come from CREDENTIAL_ROUTE_KEYS and cover restore and secrets', () => {
    for (const p of [
      '/api/auth/passphrase',
      '/api/auth/passkeys',
      '/api/auth/passkeys/abc',
      '/api/auth/passkey/register/options',
      '/api/api-keys',
      '/api/api-keys/k1',
      '/api/system/factory-reset',
      '/api/system/restore',
      '/api/secrets',
      '/api/secrets/brave_api_key',
    ]) {
      expect(isCredentialRoute(p), p).toBe(true);
    }
    expect(isCredentialRoute('/api/system/backups')).toBe(false);
    expect(isCredentialRoute('/api/auth/login')).toBe(false);
  });
});

describe('POST /system/restore concurrency', () => {
  let b: Booted;
  let restarts = 0;
  beforeEach(async () => {
    restarts = 0;
    b = await boot({ start: { restart: () => restarts++ } });
  });
  afterEach(async () => {
    await b.close();
  });

  it('stages one restore at a time: a concurrent second request gets 409 before touching anything', async () => {
    mkdirSync(join(b.dataDir, 'backups'), { recursive: true });
    for (const day of ['01', '02']) {
      const db = openDb(join(b.dataDir, 'backups', `opentruffle-2026-12-${day}.sqlite`));
      db.prepare('CREATE TABLE t(x TEXT)').run();
      db.prepare('INSERT INTO t VALUES (?)').run(day.repeat(5000));
      db.close?.();
    }
    const core = b.ot.core;
    const results = await Promise.allSettled([
      core.restore({ backup: 'opentruffle-2026-12-01.sqlite', confirm: 'RESTORE' }),
      core.restore({ backup: 'opentruffle-2026-12-02.sqlite', confirm: 'RESTORE' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ status: 409, code: 'restore_in_progress' });
    const ok = (results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ staged_at?: number }>).value;
    expect(typeof ok.staged_at).toBe('number');
    expect(restarts).toBe(1);
    // Restarting now: further requests are refused too.
    await expect(core.restore({ backup: 'opentruffle-2026-12-02.sqlite', confirm: 'RESTORE' })).rejects.toMatchObject({
      status: 409,
      code: 'restore_pending',
    });
    expect(readdirSync(join(b.dataDir, 'restore')).sort()).toEqual(['pending.json', 'staged.sqlite']);
  });

  it('a failed staging frees the slot for the next request', async () => {
    await expect(core().restore({ backup: 'latest', confirm: 'RESTORE' })).rejects.toMatchObject({ status: 404 });
    mkdirSync(join(b.dataDir, 'backups'), { recursive: true });
    const db = openDb(join(b.dataDir, 'backups', 'opentruffle-2026-12-03.sqlite'));
    db.prepare('CREATE TABLE t(x)').run();
    db.close?.();
    await expect(core().restore({ backup: 'latest', confirm: 'RESTORE' })).resolves.toMatchObject({ restarting: true });
  });

  const core = () => b.ot.core;
});
