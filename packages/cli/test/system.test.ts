import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import type { AirgapVerify, SystemStatus } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { EXIT } from '../src/exit.js';
import { type FakeCore, ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

let core: FakeCore | undefined;
let t: TestEnv | undefined;
afterEach(async () => {
  await core?.close();
  t?.cleanup();
  core = undefined;
  t = undefined;
});

const status = (
  profile: SystemStatus['profile'],
  state: 'active' | 'activating' | 'failed',
  health: 'ok' | 'loading',
): SystemStatus => ({
  version: '1.0.0',
  uptime_s: 10,
  profile,
  engines: [
    {
      unit: profile === 'turbo' || profile === 'max' ? 'ot-gufo' : 'ot-llm-core',
      state,
      health: { status: health, checked_at: 1 },
    },
  ],
  slots: [],
  tok_s: { prefill: 1000, decode: 50 },
  memory: { total_bytes: 128e9, used_bytes: 70e9, gtt_total_bytes: null, gtt_used_bytes: null },
  dream_mode: 'weights',
  airgap: false,
  remote: { on: false, url: null },
  latency: {},
  jobs: { queued: 0, running: 0, failed_24h: 0 },
});

const verify = (on: boolean, blocked = true): AirgapVerify => ({
  on,
  nft_loaded: on,
  drop_packets: 3,
  drop_bytes: 180,
  test_connect: { target: '1.1.1.1:443', blocked: on ? blocked : false },
  disabled_features: on ? ['web search', 'remote access'] : [],
});

describe('ot profile', () => {
  it('shows the profile and switches through the control channel, waiting for the engine', async () => {
    let polls = 0;
    core = await startFakeCore({
      handlers: {
        'GET /system/profile': () => ({ json: { profile: 'standard' } }),
        'PUT /system/profile': (r) => ({ status: 202, json: r.body }),
        'GET /system/status': () => {
          polls++;
          return {
            json:
              polls < 2
                ? status('standard', 'active', 'ok')
                : polls < 3
                  ? status('turbo', 'activating', 'loading')
                  : status('turbo', 'active', 'ok'),
          };
        },
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const show = await ot(t, 'profile');
    expect(show.out.trim()).toBe('standard');
    const r = await ot(t, 'profile', 'turbo', '--wait', '--json');
    expect(r.code).toBe(0);
    expect(core.callsTo('PUT /system/profile')[0]!.body).toEqual({ profile: 'turbo' });
    expect(r.json()).toMatchObject({ ok: true, profile: 'turbo', ready: true });
    expect((await ot(t, 'profile', 'huge')).code).toBe(EXIT.usage);
  });

  it('reports a failed engine during the switch (exit 1)', async () => {
    core = await startFakeCore({
      handlers: {
        'PUT /system/profile': (r) => ({ status: 202, json: r.body }),
        'GET /system/status': () => ({ json: status('lean', 'failed', 'loading') }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const r = await ot(t, 'profile', 'set', 'lean', '--wait');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/rolls back/);
  });
});

describe('ot airgap', () => {
  it('turns air-gap on and verifies it', async () => {
    core = await startFakeCore({
      handlers: {
        'POST /system/airgap': (r) => ({ json: verify((r.body as { on: boolean }).on) }),
        'GET /system/airgap/verify': () => ({ json: verify(true, false) }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
    const on = await ot(t, 'airgap', 'on', '--json');
    expect(on.code).toBe(0);
    expect(core.callsTo('POST /system/airgap')[0]!.body).toEqual({ on: true });
    expect(on.json()).toMatchObject({ ok: true, on: true });
    // On, but the test connection got out: exit 1.
    const leak = await ot(t, 'airgap', 'verify');
    expect(leak.code).toBe(EXIT.error);
    expect(leak.out).toMatch(/NOT blocked/);
    expect((await ot(t, 'airgap', 'off')).code).toBe(0);
  });
});

describe('ot backup / reset / status', () => {
  it('backs up, resets with confirmation, and shows status', async () => {
    core = await startFakeCore({
      handlers: {
        'POST /system/backup': () => ({
          json: { path: '/var/lib/opentruffle/backups/opentruffle-2026-12-08.sqlite.zst', bytes: 2048, created_at: 1 },
        }),
        'POST /system/factory-reset': () => ({ status: 202, json: { ok: true } }),
        'GET /system/status': () => ({ json: status('standard', 'active', 'ok') }),
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: false, device_id: null } }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' }, answers: ['nope'] });
    const b = await ot(t, 'backup');
    expect(b.code).toBe(0);
    expect(b.out).toMatch(/opentruffle-2026-12-08\.sqlite\.zst/);

    // Wrong confirmation word: nothing happens.
    expect((await ot(t, 'reset')).code).toBe(EXIT.error);
    expect(core.callsTo('POST /system/factory-reset')).toHaveLength(0);
    const r = await ot(t, 'reset', '--all', '--yes', '--json');
    expect(r.code).toBe(0);
    expect(core.callsTo('POST /system/factory-reset')[0]!.body).toEqual({ keep_models: false, confirm: 'RESET' });

    const s = await ot(t, 'status', '--json');
    expect(s.json()).toMatchObject({ reachable: true, status: { profile: 'standard' } });

    // Without a key, status still answers from /auth/status.
    const anon = testEnv({ env: { OT_URL: core.url } });
    const a = await ot(anon, 'status');
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/core is up/);
    anon.cleanup();
  });
});

describe('ot restore', () => {
  function seed(env: TestEnv) {
    const data = join(env.dir, 'data');
    mkdirSync(join(data, 'db'), { recursive: true });
    mkdirSync(join(data, 'backups'), { recursive: true });
    const sqlite = Buffer.concat([Buffer.from('SQLite format 3\0', 'latin1'), Buffer.alloc(100, 7)]);
    writeFileSync(join(data, 'backups', 'opentruffle-2026-12-07.sqlite.zst'), zstdCompressSync(sqlite));
    writeFileSync(join(data, 'backups', 'opentruffle-2026-12-07.extras.tar.zst'), 'tar');
    writeFileSync(join(data, 'db', 'opentruffle.sqlite'), 'current db');
    writeFileSync(join(data, 'db', 'opentruffle.sqlite-wal'), 'wal');
    return { data, sqlite };
  }

  it('lists backups', async () => {
    t = testEnv();
    seed(t);
    const r = await ot(t, 'restore', '--list', '--json');
    expect(r.json<{ backups: { name: string; extras: string | null }[] }>().backups).toEqual([
      expect.objectContaining({
        name: 'opentruffle-2026-12-07.sqlite.zst',
        extras: expect.stringContaining('extras.tar.zst'),
      }),
    ]);
  });

  it('stops core, swaps the database in, keeps the old one and starts core again', async () => {
    core = await startFakeCore({
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: false, device_id: null } }),
      },
    });
    const port = new URL(core.url).port;
    const systemctl: string[][] = [];
    t = testEnv({
      toml: `[server]\nport = ${port}\n`,
      run: (cmd, args) => {
        if (cmd === 'systemctl') systemctl.push(args);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const { data, sqlite } = seed(t);
    const r = await ot(t, 'restore', '2026-12-07', '--extras', '--yes', '--json');
    expect(r.code).toBe(0);
    const doc = r.json<{ previous_database: string; core_started: boolean; core_healthy: boolean }>();
    expect(doc).toMatchObject({ core_started: true, core_healthy: true });
    expect(readFileSync(join(data, 'db', 'opentruffle.sqlite'))).toEqual(sqlite);
    expect(readFileSync(doc.previous_database, 'utf8')).toBe('current db');
    expect(readFileSync(`${doc.previous_database}-wal`, 'utf8')).toBe('wal');
    expect(existsSync(join(data, 'db', 'opentruffle.sqlite-wal'))).toBe(false);
    expect(systemctl.map((a) => a.filter((x) => !x.startsWith('-')))).toEqual([
      ['is-active', 'opentruffle-core.service'],
      ['stop', 'opentruffle-core.service'],
      ['start', 'opentruffle-core.service'],
    ]);
    const tarCalls = t.ran.filter((x) => x.cmd === 'tar');
    expect(tarCalls.some((x) => x.args.includes('-tvf'))).toBe(true);
    expect(tarCalls.some((x) => x.args.includes('-tf'))).toBe(true);
    const extract = tarCalls.find((x) => x.args.includes('-xf'));
    expect(extract?.args).toEqual(
      expect.arrayContaining([
        '--zstd',
        '--no-same-owner',
        '--no-same-permissions',
        '-xf',
        expect.stringContaining('extras.tar.zst'),
        '-C',
        data,
      ]),
    );
  });

  it('refuses a file that is not a database and leaves everything in place', async () => {
    t = testEnv();
    const { data } = seed(t);
    writeFileSync(join(data, 'backups', 'opentruffle-2026-12-08.sqlite.zst'), zstdCompressSync(Buffer.from('garbage')));
    const r = await ot(t, 'restore', '2026-12-08', '--yes');
    expect(r.code).toBe(EXIT.error);
    expect(r.err).toMatch(/not an SQLite database/);
    expect(readFileSync(join(data, 'db', 'opentruffle.sqlite'), 'utf8')).toBe('current db');
    expect(t.ran.some((x) => x.cmd === 'systemctl' && x.args.includes('stop'))).toBe(false);
  });

  it('needs --yes without a terminal', async () => {
    t = testEnv();
    seed(t);
    expect((await ot(t, 'restore', 'latest')).code).toBe(EXIT.usage);
  });

  it('restores through core when it is reachable and logged in', async () => {
    const backup = { name: 'opentruffle-2026-12-07.sqlite.zst', bytes: 10, created_at: 1, extras: null };
    core = await startFakeCore({
      apiKey: 'k',
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: true, device_id: null } }),
        'GET /system/backups': () => ({ json: { backups: [backup] } }),
        'POST /system/restore': () => ({ status: 202, json: { backup, extras: false, restarting: false } }),
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'k' } });
    const list = await ot(t, 'restore', '--list', '--json');
    expect(list.json<{ backups: unknown[] }>().backups).toEqual([backup]);
    const r = await ot(t, 'restore', '2026-12-07', '--yes', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ via: 'core', restored: backup.name, restarting: false });
    expect(core.callsTo('POST /system/restore')[0]!.body).toEqual({
      backup: backup.name,
      extras: false,
      confirm: 'RESTORE',
    });
    expect(t.ran.some((x) => x.cmd === 'systemctl')).toBe(false);
  });

  const backup7 = { name: 'opentruffle-2026-12-07.sqlite.zst', bytes: 10, created_at: 1, extras: null };
  const outcome = (o: { staged_at: number; ok: boolean; error?: string | null }) => ({
    backup: backup7.name,
    staged_at: o.staged_at,
    ok: o.ok,
    error: o.error ?? null,
    applied_at: 5,
    previous_database: o.ok ? '/data/db/opentruffle.sqlite.pre-restore-x' : null,
    extras_ok: null,
  });

  /** A core that restarts after the 202: the old process answers `polls` more times before the new one. */
  async function restartingCore(final: ReturnType<typeof outcome>, polls = 2) {
    let restored = false;
    let seen = 0;
    core = await startFakeCore({
      apiKey: 'k',
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: true, device_id: null } }),
        'GET /system/backups': () => {
          if (!restored) return { json: { backups: [backup7], last_restore: null } };
          seen++;
          if (seen <= polls) return { json: { backups: [backup7], last_restore: outcome({ staged_at: 1, ok: true }) } };
          if (seen === polls + 1)
            return { status: 503, json: { error: { code: 'unavailable', message: 'restarting' } } };
          return { json: { backups: [backup7], last_restore: final } };
        },
        'POST /system/restore': () => {
          restored = true;
          return { status: 202, json: { backup: backup7, extras: false, restarting: true, staged_at: 1234 } };
        },
      },
    });
    return core;
  }

  it('reports success only once the restarted core says it applied this restore', async () => {
    const c = await restartingCore(outcome({ staged_at: 1234, ok: true }));
    t = testEnv({ env: { OT_URL: c.url, OT_API_KEY: 'k' } });
    const r = await ot(t, 'restore', '2026-12-07', '--yes', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, applied: true, restarting: true, error: null });
    // The old core's answers (an older record) did not count as success.
    expect(c.callsTo('GET /system/backups').length).toBeGreaterThanOrEqual(5);
  });

  it('fails when the restarted core kept the previous database', async () => {
    const c = await restartingCore(outcome({ staged_at: 1234, ok: false, error: 'the staged copy was missing' }));
    t = testEnv({ env: { OT_URL: c.url, OT_API_KEY: 'k' } });
    const r = await ot(t, 'restore', '2026-12-07', '--yes');
    expect(r.code).toBe(EXIT.error);
    expect(r.out).toContain('was not restored: the staged copy was missing');
    expect(r.out).not.toMatch(/^restored /m);
  });

  it('against an older core, waits for the old process to go before trusting an answer', async () => {
    let restored = false;
    let status = 0;
    core = await startFakeCore({
      apiKey: 'k',
      handlers: {
        'GET /auth/status': () => {
          if (restored && ++status === 3) return { status: 503, json: { error: { code: 'down', message: 'down' } } };
          return { json: { setup_complete: true, authenticated: true, device_id: null } };
        },
        'GET /system/backups': () => ({ json: { backups: [backup7] } }),
        'POST /system/restore': () => {
          restored = true;
          return { status: 202, json: { backup: backup7, extras: false, restarting: true } };
        },
      },
    });
    t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'k' } });
    const r = await ot(t, 'restore', '2026-12-07', '--yes', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ ok: true, applied: true });
    // Two answers from the old core, the outage, then the new core.
    expect(status).toBe(4);
  });
});
