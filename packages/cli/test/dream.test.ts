import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { agentMigrationSource } from '@opentruffle/agent';
import { dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import { createFakeTrainer, dreamMigrationSource, dreamPaths } from '@opentruffle/dream';
import { createFakeSupervisor } from '@opentruffle/inference';
import { createSettings, systemClock } from '@opentruffle/kernel';
import { afterEach, describe, expect, it } from 'vitest';
import type { DreamDoctorResult } from '../src/commands/dream.js';
import { EXIT } from '../src/exit.js';
import { ot, startFakeCore, type TestEnv, testEnv } from './helpers.js';

let t: TestEnv | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const checkCore = ['--user', 'is-active', '--quiet', 'opentruffle-core.service', 'opentruffle-local.service'];
function setup(
  o: {
    failCheck?: string;
    mode?: 'weights' | 'insights_only';
    activeUnits?: string[];
    restartError?: string;
    running?: boolean;
  } = {},
) {
  const systemctl: string[][] = [];
  t = testEnv({
    run: (cmd, args) => {
      if (cmd === 'systemctl') {
        systemctl.push(args);
        // A service can start while the installer runs a standalone test.
        if (
          args.includes('is-active') &&
          args.includes('opentruffle-core.service') &&
          args.includes('opentruffle-local.service')
        ) {
          return { code: o.running ? 0 : 3, stdout: '', stderr: '' };
        }
        if (args.includes('is-active') && o.activeUnits && !o.activeUnits.some((unit) => args.includes(unit))) {
          return { code: 3, stdout: 'inactive', stderr: '' };
        }
        if (args.includes('try-restart') && o.restartError) return { code: 1, stdout: '', stderr: o.restartError };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const data = join(t.dir, 'data');
  const dbPath = join(data, 'db', 'opentruffle.sqlite');
  const db = openDb(dbPath);
  migrate(db, { sources: [dbMigrationSource(), agentMigrationSource(), dreamMigrationSource()] });
  const settings = createSettings({ db, clock: systemClock });
  settings.set('dream', { ...settings.get('dream'), mode: o.mode ?? 'insights_only', mode_reason: 'not tested yet' });
  db.close();
  const trainer = createFakeTrainer(dreamPaths(data));
  trainer.doctorResult = { ok: true, served: true, ...(o.failCheck ? { failCheck: o.failCheck } : {}) };
  const supervisor = createFakeSupervisor({ running: ['ot-llm-core', 'ot-llm-embed'] });
  t.deps.hooks = { dreamDoctorDeps: { supervisor, trainer, doctorRunner: trainer } };
  return { t, dbPath, systemctl, supervisor };
}

function dreamSetting(dbPath: string) {
  const db = openDb(dbPath);
  try {
    return createSettings({ db, clock: systemClock }).get('dream');
  } finally {
    db.close();
  }
}

describe('owner-only Dream controls', () => {
  it('uses the local socket even with remote credentials and shares the running doctor', async () => {
    t = testEnv({ env: { OT_URL: 'http://127.0.0.1:1', OT_API_KEY: 'remote-credential' } });
    const dir = join(t.dir, 'data', 'run');
    mkdirSync(dir, { recursive: true });
    const seen: unknown[] = [];
    const status = {
      mode: 'weights',
      mode_reason: null,
      phase: null,
      pct: null,
      current: null,
      active_adapter_id: null,
      previous_adapter_id: null,
      pending_lessons: 7,
      next_window_start: null,
      idle_since: 100,
      back_by: null,
    };
    const local = await startFakeCore({
      socketPath: join(dir, 'control.sock'),
      extra(req, res, body) {
        seen.push([req.method, req.url, req.headers.authorization, req.headers.cookie, body.toString()]);
        const result =
          req.url === '/api/dreams'
            ? { status, dreams: [], adapters: [] }
            : req.url === '/api/dreams/doctor'
              ? {
                  ok: true,
                  mode: 'weights',
                  previous_mode: 'weights',
                  reason: null,
                  report: { served: true },
                  serve_check: null,
                }
              : status;
        res.end(JSON.stringify(result));
        return true;
      },
    });
    try {
      for (const action of ['status', 'run-now', 'wake']) {
        const r = await ot(t, 'dream', action, '--local', '--json');
        expect(r.code).toBe(EXIT.ok);
        expect(r.json()).toMatchObject({ status });
      }
      const doctor = await ot(t, 'dream', 'doctor', '--local', '--steps', '5', '--json');
      expect(doctor.json()).toMatchObject({ ok: true, via: 'core', core_restarted: false });
      expect(seen).toEqual([
        ['GET', '/api/dreams', undefined, undefined, ''],
        ['POST', '/api/dreams/run-now', undefined, undefined, ''],
        ['POST', '/api/dreams/wake', undefined, undefined, ''],
        ['POST', '/api/dreams/doctor', undefined, undefined, '{"steps":5}'],
      ]);
      expect(t.ran).toHaveLength(0);
    } finally {
      await local.close();
    }
  });

  it('never redirects an explicit local start to the network or starts a second core', async () => {
    t = testEnv();
    expect((await ot(t, 'dream', 'run-now')).code).toBe(EXIT.auth);
    const r = await ot(t, 'dream', 'run-now', '--local');
    expect(r.code).toBe(EXIT.tempfail);
    expect(r.err).toContain('control.sock');
    expect(t.ran).toHaveLength(0);
  });
});

describe('ot dream doctor', () => {
  it('refuses standalone training while a running service has no control socket', async () => {
    const { t, supervisor } = setup({ running: true });
    const r = await ot(t, 'dream', 'doctor', '--local');
    expect(r.code).toBe(EXIT.tempfail);
    expect(r.err).toContain('running');
    expect(supervisor.calls).toHaveLength(0);
  });

  it('does not start a second trainer after an older core refuses the doctor route', async () => {
    const { t, supervisor } = setup();
    const dir = join(t.dir, 'data', 'run');
    mkdirSync(dir, { recursive: true });
    const local = await startFakeCore({
      socketPath: join(dir, 'control.sock'),
      extra(_req, res) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'not_found', message: 'unknown control endpoint' } }));
        return true;
      },
    });
    try {
      const r = await ot(t, 'dream', 'doctor', '--local');
      expect(r.code).toBe(EXIT.tempfail);
      expect(r.err).toContain('update');
      expect(supervisor.calls).toHaveLength(0);
    } finally {
      await local.close();
    }
  });

  it('serialises standalone checks without locking the personal database', async () => {
    const { t, dbPath, supervisor } = setup();
    const lock = openDb(join(t.dir, 'data/run/dream-doctor.sqlite'), { vec: false });
    try {
      lock.exec('BEGIN IMMEDIATE');
      const r = await ot(t, 'dream', 'doctor', '--local');
      expect(r.code).toBe(EXIT.tempfail);
      expect(r.err).toContain('already running');
      expect(supervisor.calls).toHaveLength(0);
      expect(dreamSetting(dbPath).mode).toBe('insights_only');
    } finally {
      lock.close();
    }
    expect((await ot(t, 'dream', 'doctor', '--local')).code).toBe(EXIT.ok);
  });

  it('passes, enables weight updates and restarts core to pick up the mode', async () => {
    const { t, dbPath, systemctl, supervisor } = setup();
    const r = await ot(t, 'dream', 'doctor', '--json');
    expect(r.code).toBe(EXIT.ok);
    const doc = r.json<DreamDoctorResult & { core_restarted: boolean }>();
    expect(doc).toMatchObject({ ok: true, mode: 'weights', previous_mode: 'insights_only', core_restarted: true });
    expect(dreamSetting(dbPath)).toMatchObject({ mode: 'weights', mode_reason: null });
    expect(systemctl).toEqual([
      checkCore,
      ['--user', 'is-active', '--quiet', 'opentruffle-core.service'],
      ['--user', 'try-restart', 'opentruffle-core.service'],
    ]);
    // The engines are back afterwards.
    expect(supervisor.running.has('ot-llm-core')).toBe(true);
  });

  it('refreshes the desktop service when it is the only active core', async () => {
    const { t, systemctl } = setup({ activeUnits: ['opentruffle-local.service'] });
    const r = await ot(t, 'dream', 'doctor', '--local', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json()).toMatchObject({ core_restarted: true });
    expect(systemctl).toEqual([
      checkCore,
      ['--user', 'is-active', '--quiet', 'opentruffle-core.service'],
      ['--user', 'is-active', '--quiet', 'opentruffle-local.service'],
      ['--user', 'try-restart', 'opentruffle-local.service'],
    ]);
  });

  it('does not start an inactive service after a mode change', async () => {
    const { t, systemctl } = setup({ activeUnits: [] });
    const r = await ot(t, 'dream', 'doctor', '--local', '--json');
    expect(r.json()).toMatchObject({ mode: 'weights', core_restarted: false });
    expect(systemctl.every((args) => args.includes('is-active'))).toBe(true);
  });

  it('honours --no-restart-core even when the mode changes', async () => {
    const { t, systemctl } = setup();
    const r = await ot(t, 'dream', 'doctor', '--local', '--no-restart-core', '--json');
    expect(r.json()).toMatchObject({ mode: 'weights', core_restarted: false });
    expect(systemctl).toEqual([checkCore]);
  });

  it('reports a failed restart without trying a different service', async () => {
    const { t, systemctl } = setup({ restartError: 'unit failed' });
    const r = await ot(t, 'dream', 'doctor', '--local', '--json');
    expect(r.json()).toMatchObject({ ok: true, core_restarted: false });
    expect(r.err).toContain('opentruffle-core.service');
    expect(r.err).toContain('unit failed');
    expect(systemctl).toHaveLength(3);
  });

  it('fails into insights-only mode (exit 1)', async () => {
    const { t, dbPath } = setup({ failCheck: 'targets', mode: 'weights' });
    const r = await ot(t, 'dream', 'doctor');
    expect(r.code).toBe(EXIT.error);
    expect(r.out).toMatch(/smoke test failed: .*targets/);
    expect(dreamSetting(dbPath).mode).toBe('insights_only');
  });

  it('does not restart core when the mode did not change', async () => {
    const { t, systemctl } = setup({ mode: 'weights' });
    const r = await ot(t, 'dream', 'doctor', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ core_restarted: false });
    expect(systemctl).toEqual([checkCore]);
  });

  it('runs in core through POST /dreams/doctor when core is reachable and logged in', async () => {
    const core = await startFakeCore({
      apiKey: 'k',
      handlers: {
        'GET /auth/status': () => ({ json: { setup_complete: true, authenticated: true, device_id: null } }),
        'POST /dreams/doctor': () => ({
          json: {
            ok: false,
            mode: 'insights_only',
            reason: 'targets check failed',
            previous_mode: 'weights',
            report: null,
            serve_check: null,
          },
        }),
      },
    });
    try {
      t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'k' } });
      const r = await ot(t, 'dream', 'doctor', '--steps', '3', '--json');
      expect(r.code).toBe(EXIT.error);
      expect(r.json()).toMatchObject({ ok: false, via: 'core', reason: 'targets check failed' });
      expect(core.callsTo('POST /dreams/doctor')[0]!.body).toEqual({ steps: 3 });
    } finally {
      await core.close();
    }
  });

  it('skips non-Dream profiles and refuses to run as root', async () => {
    t = testEnv({ env: { OT_PROFILE: 'max' } });
    const r = await ot(t, 'dream', 'doctor', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ skipped: true });
    const root = testEnv({ uid: 0 });
    expect((await ot(root, 'dream', 'doctor')).code).toBe(EXIT.usage);
    root.cleanup();
  });
});
