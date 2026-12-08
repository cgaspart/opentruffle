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

function setup(o: { failCheck?: string; mode?: 'weights' | 'insights_only' } = {}) {
  const systemctl: string[][] = [];
  t = testEnv({
    run: (cmd, args) => {
      if (cmd === 'systemctl') systemctl.push(args);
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

describe('ot dream doctor', () => {
  it('passes, enables weight updates and restarts core to pick up the mode', async () => {
    const { t, dbPath, systemctl, supervisor } = setup();
    const r = await ot(t, 'dream', 'doctor', '--json');
    expect(r.code).toBe(EXIT.ok);
    const doc = r.json<DreamDoctorResult & { core_restarted: boolean }>();
    expect(doc).toMatchObject({ ok: true, mode: 'weights', previous_mode: 'insights_only', core_restarted: true });
    expect(dreamSetting(dbPath)).toMatchObject({ mode: 'weights', mode_reason: null });
    expect(systemctl.some((a) => a.includes('try-restart') && a.includes('opentruffle-core.service'))).toBe(true);
    // The engines are back afterwards.
    expect(supervisor.running.has('ot-llm-core')).toBe(true);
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
    expect(systemctl.some((a) => a.includes('try-restart'))).toBe(false);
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

  it('skips Gufo profiles and refuses to run as root', async () => {
    t = testEnv({ env: { OT_PROFILE: 'turbo' } });
    const r = await ot(t, 'dream', 'doctor', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ skipped: true });
    const root = testEnv({ uid: 0 });
    expect((await ot(root, 'dream', 'doctor')).code).toBe(EXIT.usage);
    root.cleanup();
  });
});
