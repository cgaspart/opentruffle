import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BuiltinApp, CycleResult } from '@opentruffle/shared';
import { JOB_TYPES } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type AppsModule, createProcessRunner, executeCycle, signInCardKey } from '../src/index.js';
import { apps, type Harness, harness, toolCtx } from './helpers.js';

/** A built-in app whose cycle behaviour each test controls. */
function weatherApp(cycle: NonNullable<BuiltinApp['background']>['cycle']): BuiltinApp {
  return {
    manifest: {
      manifest_version: 1,
      bundle_id: 'dev.opentruffle.test.weather',
      connections: 'multi',
      name: 'Weather',
      background: { command: ['builtin'], default_schedule: { kind: 'interval', every: '15m' } },
      requires_internet: true,
    },
    foreground: (conn) => [
      {
        name: 'forecast',
        description: 'Forecast for a city',
        inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
        annotations: { readOnlyHint: true },
        async execute(args) {
          const key = await conn.secret('api_key');
          return { content: `sunny in ${(args as { city: string }).city} (key ${key ?? 'none'})` };
        },
      },
    ],
    background: { defaultSchedule: { kind: 'interval', every: '15m' }, cycle },
    installSteps: [{ type: 'secret', id: 'api_key', label: 'API key' }],
  };
}

async function installBuiltin(m: AppsModule, label = 'Home'): Promise<string> {
  const s = await m.install({ source: 'dev.opentruffle.test.weather', label });
  const asking = (await m.installer.settled(s.id))!;
  expect(asking.prompt).toEqual({ type: 'form', fields: [{ id: 'api_key', label: 'API key', secret: true }] });
  await m.installer.answer(s.id, { api_key: 'k-1' });
  const done = (await m.installer.settled(s.id))!;
  expect(done.status).toBe('done');
  return done.connection_id!;
}

describe('built-in app cycles', () => {
  let h: Harness;
  let m: AppsModule;
  let behaviour: (n: number) => Promise<CycleResult> | CycleResult;
  let runs = 0;

  beforeEach(() => {
    runs = 0;
    behaviour = () => ({ items: 0 });
    h = harness({
      builtinApps: [
        weatherApp(async (conn, sink) => {
          runs++;
          if (runs === 1) {
            expect(await conn.secret('api_key')).toBe('k-1');
            expect(conn.cursor.get()).toBeUndefined();
            await sink.submit({ app_id: 'spoofed.app', content: 'Rain at 5pm', external_id: 'w-1', uris: [] });
            return { items: 1, cursor: 'c-1' };
          }
          return behaviour(runs);
        }),
      ],
    });
    m = apps(h);
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
  });

  it('installs with a secret step, schedules and runs the cycle into the sink', async () => {
    const id = await installBuiltin(m);
    expect(m.repo.connection(id)).toMatchObject({ permission: 'default', status: 'ok' });
    expect([...h.scheduler.schedules.values()].find((x) => x.owner === 'app')).toMatchObject({
      owner: 'app',
      spec: { every: '15m' },
      action: { type: 'app_cycle', connection_id: id },
    });
    // The first cycle is queued right away.
    expect(h.db.prepare('SELECT type, payload FROM jobs').all()).toEqual([
      { type: JOB_TYPES.appCycle, payload: expect.stringContaining(id) },
    ]);
    expect(await m.runCycle(id)).toEqual({ items: 1, auth_failure: false, cursor: 'c-1' });
    // The sink stamps the real app and connection: an app cannot impersonate another.
    expect(h.sink.items).toEqual([
      expect.objectContaining({ app_id: 'dev.opentruffle.test.weather', connection_id: id, content: 'Rain at 5pm' }),
    ]);
    expect(m.repo.state(id)).toMatchObject({ cursor: 'c-1', last_cycle_status: 'ok' });

    const forecast = m.repo.tools({ connectionId: id })[0]!;
    expect(forecast.qualified_name).toBe('weather.home.forecast');
    expect(await m.callTool(forecast.qualified_name, { city: 'Oslo' }, toolCtx())).toEqual({
      content: 'sunny in Oslo (key k-1)',
    });
  });

  it('three auth failures in a row flip the connection to needs_auth exactly once', async () => {
    const id = await installBuiltin(m);
    await m.runCycle(id);
    behaviour = () => ({ items: 0, auth_failure: true, error: 'token revoked' });
    expect(await m.runCycle(id)).toMatchObject({ auth_failure: true });
    expect(await m.runCycle(id)).toMatchObject({ auth_failure: true });
    expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 2 });
    expect(h.cards.active()).toEqual([]);
    await m.runCycle(id);
    expect(m.repo.connection(id)).toMatchObject({ status: 'needs_auth', consecutive_auth_failures: 3 });
    expect(h.cards.active()).toEqual([
      expect.objectContaining({
        kind: 'action',
        dedupe_key: signInCardKey(id),
        title: 'Sign in to Weather again',
        body: 'Home: token revoked. I paused it until you reconnect.',
      }),
    ]);
    expect(h.notifications).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'app.needs_auth')).toEqual([
      expect.objectContaining({
        payload: { app_id: 'dev.opentruffle.test.weather', connection_id: id, detail: 'token revoked' },
      }),
    ]);
    const audit = h.db.prepare("SELECT action FROM audit_log WHERE action = 'app.needs_auth'").all();
    expect(audit).toHaveLength(1);
    // Paused: the cycle is skipped and nothing new is sent.
    const before = runs;
    expect(await m.runCycle(id)).toMatchObject({
      items: 0,
      auth_failure: true,
      error: expect.stringMatching(/needs_auth/),
    });
    expect(runs).toBe(before);
    expect(h.notifications).toHaveLength(1);
  });

  it('a successful cycle resets the failure counter', async () => {
    const id = await installBuiltin(m);
    await m.runCycle(id);
    behaviour = (n) => (n < 4 ? { items: 0, auth_failure: true } : { items: 0 });
    await m.runCycle(id);
    await m.runCycle(id);
    expect(m.repo.connection(id)!.consecutive_auth_failures).toBe(2);
    await m.runCycle(id);
    expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 0 });
  });

  it('skips cycles in air-gap mode for internet apps', async () => {
    const id = await installBuiltin(m);
    h.settings.set('airgap', true);
    expect(await m.runCycle(id)).toEqual({ items: 0, auth_failure: false, error: 'air-gap mode' });
    expect(runs).toBe(0);
    expect(await m.callTool('weather.home.forecast', { city: 'x' }, toolCtx())).toMatchObject({ isError: true });
  });

  it('records a thrown cycle as an error', async () => {
    const id = await installBuiltin(m);
    await m.runCycle(id);
    behaviour = () => {
      throw new Error('upstream 500');
    };
    expect(await m.runCycle(id)).toEqual({ items: 0, auth_failure: false, error: 'upstream 500' });
    expect(m.repo.state(id)).toMatchObject({ last_cycle_status: 'error', last_error: 'upstream 500' });
  });

  it('the app_cycle job runs every ok connection of an app', async () => {
    const a = await installBuiltin(m, 'Home');
    behaviour = () => ({ items: 0 });
    const s = await m.installer.addConnection('dev.opentruffle.test.weather', 'Cabin');
    await m.installer.settled(s.id);
    await m.installer.answer(s.id, { api_key: 'k-2' });
    const b = (await m.installer.settled(s.id))!.connection_id!;
    expect(m.repo.connections('dev.opentruffle.test.weather').map((c) => c.label)).toEqual(['Home', 'Cabin']);
    h.db.prepare('DELETE FROM jobs').run();
    h.jobs.enqueue(JOB_TYPES.appCycle, { app_id: 'dev.opentruffle.test.weather' });
    h.jobs.start();
    await h.jobs.drain();
    expect(runs).toBe(2);
    expect(m.repo.state(a)!.last_cycle_status).toBe('ok');
    expect(m.repo.state(b)!.last_cycle_status).toBe('ok');
  });

  it('does not increment auth failures or flip needs_auth on repeated throttle errors, while real auth errors still trigger 3-strikes', async () => {
    const id = await installBuiltin(m);
    await m.runCycle(id);
    behaviour = () => ({
      items: 0,
      error:
        'connecting to imap.gmail.com: the IMAP server is throttling connections (Too many simultaneous connections. (Failure))',
    });
    for (let i = 0; i < 5; i++) {
      const r = await m.runCycle(id);
      expect(r.auth_failure).toBe(false);
      expect(r.error).toContain('Too many simultaneous connections');
    }
    expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 0 });
    expect(m.repo.state(id)!.last_cycle_status).toBe('error');
    expect(h.cards.active()).toEqual([]);
    expect(h.notifications).toHaveLength(0);

    // Real credential rejections still count toward the 3-strikes rule.
    behaviour = () => ({ items: 0, auth_failure: true, error: 'Invalid credentials' });
    await m.runCycle(id);
    await m.runCycle(id);
    expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 2 });
    await m.runCycle(id);
    expect(m.repo.connection(id)).toMatchObject({ status: 'needs_auth', consecutive_auth_failures: 3 });
    expect(h.cards.active()).toHaveLength(1);
    expect(h.notifications).toHaveLength(1);
  });
});

describe('built-in {kind: always} cycles', () => {
  it('resets prior consecutive_auth_failures when a healthy always cycle commits cursor or submits context', async () => {
    let mode: 'cursor' | 'context' | 'after_auth_fail' = 'cursor';
    let onHealthy!: () => void;
    const alwaysApp: BuiltinApp = {
      manifest: {
        manifest_version: 1,
        bundle_id: 'dev.opentruffle.test.imap-always',
        connections: 'multi',
        name: 'AlwaysMail',
        requires_internet: true,
      },
      background: {
        defaultSchedule: { kind: 'always', restart_backoff: '30s' },
        async cycle(conn, sink, signal) {
          if (mode === 'cursor') {
            conn.cursor.set(JSON.stringify({ v: 1, last: 0 }));
            onHealthy();
          } else if (mode === 'context') {
            await sink.submit({ app_id: conn.appId, content: 'New mail', external_id: 'm-1', uris: [] });
            onHealthy();
          } else {
            conn.authFailed('bad password');
            conn.cursor.set(JSON.stringify({ v: 1, last: 1 }));
            await sink.submit({ app_id: conn.appId, content: 'Ignored reset', external_id: 'm-2', uris: [] });
            onHealthy();
          }
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { items: 0, error: 'connection closed' };
        },
      },
    };
    const h = harness({ builtinApps: [alwaysApp] });
    const m = apps(h);
    try {
      const s = await m.install({ source: 'dev.opentruffle.test.imap-always', label: 'Work' });
      const id = (await m.installer.settled(s.id))!.connection_id!;

      // 1. Healthy cursor commit (0 new items, like an empty IMAP IDLE catch-up) clears stale strikes while still running.
      await m.runtime.authFailed(id, 'prior error 1');
      await m.runtime.authFailed(id, 'prior error 2');
      expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 2 });

      mode = 'cursor';
      const ac1 = new AbortController();
      const healthy1 = new Promise<void>((resolve) => {
        onHealthy = resolve;
      });
      const run1 = executeCycle(m.runtime, id, { signal: ac1.signal, timeoutMs: null });
      await healthy1;
      expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 0 });
      ac1.abort();
      await run1;
      // Dropping later with a non-auth connection error keeps strikes at 0.
      expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 0 });

      // 2. Submitting context in an always cycle also clears stale strikes immediately.
      await m.runtime.authFailed(id, 'prior error 1');
      await m.runtime.authFailed(id, 'prior error 2');
      expect(m.repo.connection(id)!.consecutive_auth_failures).toBe(2);

      mode = 'context';
      const ac2 = new AbortController();
      const healthy2 = new Promise<void>((resolve) => {
        onHealthy = resolve;
      });
      const run2 = executeCycle(m.runtime, id, { signal: ac2.signal, timeoutMs: null });
      await healthy2;
      expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 0 });
      ac2.abort();
      await run2;

      // 3. If an auth failure occurred in the same run, neither cursor.set nor sink.submit clears it.
      await m.runtime.authFailed(id, 'prior error 1');
      mode = 'after_auth_fail';
      const ac3 = new AbortController();
      const healthy3 = new Promise<void>((resolve) => {
        onHealthy = resolve;
      });
      const run3 = executeCycle(m.runtime, id, { signal: ac3.signal, timeoutMs: null });
      await healthy3;
      ac3.abort();
      await run3;
      expect(m.repo.connection(id)).toMatchObject({ status: 'ok', consecutive_auth_failures: 2 });
    } finally {
      await m.close();
      h.cleanup();
    }
  });
});

describe('process-runner cycles (JSONL)', () => {
  let h: Harness;
  let m: AppsModule;
  let dir: string;

  const writeApp = (script: string) => {
    writeFileSync(
      join(dir, 'opentruffle.app.yaml'),
      [
        'manifest_version: 1',
        'bundle_id: dev.example.shell',
        'name: Shell',
        'requires_internet: false',
        'background:',
        `  command: ["sh", "cycle.sh"]`,
        '  default_schedule: { kind: interval, every: 5m }',
      ].join('\n'),
    );
    writeFileSync(join(dir, 'cycle.sh'), script);
  };

  beforeEach(() => {
    h = harness();
    m = apps(h, { processRunner: createProcessRunner({ log: h.log }) });
    dir = mkdtempSync(join(tmpdir(), 'ot-shell-app-'));
    mkdirSync(dir, { recursive: true });
  });
  afterEach(async () => {
    await m.close();
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  async function install(): Promise<string> {
    const s = await m.install({ source: dir });
    const done = (await m.installer.settled(s.id))!;
    expect(done).toMatchObject({ status: 'done', error: null });
    return done.connection_id!;
  }

  it('ingests context lines, ignores noise and passes the app environment', async () => {
    writeApp(
      [
        'echo "starting up"',
        'printf \'{"type":"context","content":"conn %s at %s","external_id":"e1","priority":"high"}\\n\' "$OT_CONNECTION_LABEL" "$OT_CORE_URL"',
        'echo \'{"type":"log","level":"warn","msg":"slow api"}\'',
        'echo \'{"type":"context","content":"data dir ok"}\' ; test -d "$OT_DATA_DIR" || exit 3',
        'test -z "$OT_SECRET_LEAK" || exit 4',
        'echo "secret: $OT_APP_TOKEN" >&2',
      ].join('\n'),
    );
    process.env.OT_SECRET_LEAK = 'host env must not leak';
    try {
      const id = await install();
      expect(await m.runCycle(id)).toEqual({ items: 2, auth_failure: false });
      expect(h.sink.items.map((i) => [i.content, i.priority, i.external_id])).toEqual([
        ['conn default at http://127.0.0.1:8443', 'high', 'e1'],
        ['data dir ok', 'normal', undefined],
      ]);
    } finally {
      delete process.env.OT_SECRET_LEAK;
    }
  });

  it('reports a failing command with its stderr tail', async () => {
    writeApp('echo \'{"type":"context","content":"partial"}\'\necho "Traceback: boom" >&2\nexit 2');
    const id = await install();
    expect(await m.runCycle(id)).toEqual({
      items: 1,
      auth_failure: false,
      error: 'cycle exited with 2: Traceback: boom',
    });
    expect(m.repo.state(id)!.last_cycle_status).toBe('error');
  });

  it('counts auth_failure lines and stops ingesting once the connection needs auth', async () => {
    writeApp('echo \'{"type":"auth_failure","detail":"401 from api"}\'\necho \'{"type":"context","content":"after"}\'');
    const id = await install();
    await m.runCycle(id);
    await m.runCycle(id);
    expect(h.sink.items).toHaveLength(2);
    const third = await m.runCycle(id);
    expect(third).toMatchObject({ items: 0, auth_failure: true });
    expect(h.sink.items).toHaveLength(2);
    expect(m.repo.connection(id)!.status).toBe('needs_auth');
    expect(h.cards.active()[0]!.body).toContain('401 from api');
  });

  it('kills a cycle that is aborted', async () => {
    writeApp('echo \'{"type":"context","content":"first"}\'\nsleep 30');
    const id = await install();
    const ac = new AbortController();
    const p = m.runCycle(id, ac.signal);
    setTimeout(() => ac.abort(), 300);
    const started = Date.now();
    expect(await p).toEqual({ items: 1, auth_failure: false, error: 'cycle aborted' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
