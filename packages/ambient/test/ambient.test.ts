import { type Db, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  type EventBusControl,
  type FakeClock,
  flushPromises,
  systemClock,
} from '@opentruffle/kernel';
import {
  type Approval,
  type BusEvent,
  type Clock,
  OtConfig,
  type SettingsRepo,
  type ToolCtx,
} from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  type AmbientModule,
  type AmbientOptions,
  createAmbient,
  HA_VAULT_REF,
  http,
  MAX_WAKE_MS,
  RENDER_RETRY_MS,
  TOOL_DEFAULT_HOLD_MS,
  tools,
} from '../src/index.js';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(handler: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const call = {
      url: String(input),
      method: init.method ?? 'GET',
      headers,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return Object.assign(fn, { calls });
}

const ok = () => new Response(JSON.stringify({ success: true }), { headers: { 'content-type': 'application/json' } });

interface H {
  db: Db;
  bus: EventBusControl;
  clock: FakeClock;
  settings: SettingsRepo;
  events: BusEvent<'ambient.state'>[];
  ambient: AmbientModule;
  deps: Parameters<typeof createAmbient>[0];
}

function setup(o: AmbientOptions & { start?: number; provider?: 'wled' | 'none' } = {}): H {
  const db = openDb();
  migrate(db);
  const clock = createFakeClock(o.start ?? Date.UTC(2026, 11, 8, 12, 0));
  const { log } = createMemoryLogger('silent');
  const bus = createEventBus({ db, clock });
  const settings = createSettings({ db, clock });
  if ((o.provider ?? 'wled') === 'wled') {
    settings.set('ambient', { ...settings.get('ambient'), provider: 'wled', wled_url: 'wled.test' });
  }
  const events: BusEvent<'ambient.state'>[] = [];
  bus.on('ambient.state', (e) => events.push(e));
  const deps = {
    db,
    bus,
    clock,
    settings,
    log,
    jobs: createJobQueue({ db, clock, log }),
    config: OtConfig.parse({}),
    ...o,
  };
  const ambient = createAmbient(deps);
  return { db, bus, clock, settings, events, ambient, deps };
}

const lastWled = (f: { calls: Call[] }) =>
  f.calls.filter((c) => c.url.endsWith('/json/state')).at(-1)?.body as
    | { on: boolean; bri?: number; seg?: { fx: number; col: number[][] } }
    | undefined;

const running = (h: H, run_id: string, trigger: 'user' | 'worker' | 'proactive' = 'user') =>
  h.bus.emit('run.status', { run_id, thread_id: 0, trigger, status: 'running' });
const finished = (h: H, run_id: string, status: 'ok' | 'interaction_required' = 'ok') =>
  h.bus.emit('run.status', { run_id, thread_id: 0, trigger: 'user', status });

const approval = (id: string, state: Approval['state']): Approval => ({
  id,
  run_id: 'r1',
  thread_id: 0,
  node_id: null,
  card_id: null,
  tool: 'gmail.work.send',
  args: {},
  connection_id: null,
  reason: null,
  reviewer_verdict: null,
  state,
  created_at: 1,
  decided_at: null,
});

describe('ambient follows the agent (WLED)', () => {
  it('renders idle → thinking → attention → idle → dreaming from bus events', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    await h.ambient.settled();
    expect(f.calls[0]!.url).toBe('http://wled.test/json/state');
    expect(f.calls[0]!.method).toBe('POST');
    expect(lastWled(f)).toMatchObject({
      on: true,
      bri: 90,
      seg: {
        fx: 0,
        col: [
          [124, 58, 237],
          [0, 0, 0],
          [0, 0, 0],
        ],
      },
    });
    expect(h.ambient.state()).toBe('idle');

    running(h, 'r1');
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('thinking');
    expect(lastWled(f)).toMatchObject({ bri: 160, seg: { fx: 2 } });

    // The run parks on an approval: attention until it is decided.
    h.bus.emit('approval.created', { approval: approval('a1', 'pending') });
    finished(h, 'r1', 'interaction_required');
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('attention');
    expect(lastWled(f)).toMatchObject({ seg: { fx: 1 } });

    h.bus.emit('approval.decided', { approval: approval('a1', 'approved') });
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('idle');

    h.bus.emit('dream.progress', { dream_id: 'd1', phase: 'training', pct: 10 });
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('dreaming');
    expect(lastWled(f)).toMatchObject({ bri: 40, seg: { fx: 2 } });
    h.bus.emit('dream.finished', { dream_id: 'd1', status: 'promoted' });
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('idle');

    expect(h.events.map((e) => e.payload.state)).toEqual(['idle', 'thinking', 'attention', 'idle', 'dreaming', 'idle']);
    // Ambient events are not written to the replay log.
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'ambient.state'").get()).toEqual({ n: 0 });
  });

  it('ignores housekeeping runs, skips redundant updates and expires stale runs', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    await h.ambient.settled();
    running(h, 'w1', 'worker');
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('idle');
    expect(f.calls).toHaveLength(1);

    running(h, 'p1', 'proactive');
    running(h, 'p1', 'proactive');
    await h.ambient.settled();
    expect(f.calls).toHaveLength(2);
    // A run that never reports back stops counting after the wall clock limit.
    await h.clock.advanceAsync(11 * 60_000);
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('idle');
    expect(f.calls).toHaveLength(3);
  });

  it('urgent notifications draw attention for a few minutes', async () => {
    const h = setup({ fetch: fakeFetch(ok) });
    h.bus.emit('notification', { title: 'x', body: '', urgency: 'normal' });
    expect(h.ambient.state()).toBe('idle');
    h.bus.emit('notification', { title: 'x', body: '', urgency: 'urgent' });
    expect(h.ambient.state()).toBe('attention');
    await h.clock.advanceAsync(5 * 60_000);
    expect(h.ambient.state()).toBe('idle');
  });

  it('dims inside the scheduled window and switches at the boundary', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f, start: Date.UTC(2026, 11, 8, 19, 59) });
    h.settings.set('ambient', { ...h.settings.get('ambient'), dim: { enabled: true, from: '20:00', to: '06:00' } });
    await h.ambient.settled();
    expect(lastWled(f)?.bri).toBe(90);
    await h.clock.advanceAsync(60_000);
    await h.ambient.settled();
    expect(lastWled(f)?.bri).toBe(23);
    await h.clock.advanceAsync(10 * 3600_000);
    await h.ambient.settled();
    expect(lastWled(f)?.bri).toBe(90);
  });
});

describe('overrides and themes', () => {
  it('holds a manual state until `until`, then returns to automatic', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    const until = h.clock.now() + 60_000;
    await h.ambient.set({ state: 'attention', until });
    expect(h.ambient.status()).toEqual({ state: 'attention', theme: 'default', until });
    running(h, 'r1');
    expect(h.ambient.state()).toBe('attention');
    await h.clock.advanceAsync(60_000);
    await h.ambient.settled();
    expect(h.ambient.status()).toEqual({ state: 'thinking', theme: 'default', until: null });
    expect(lastWled(f)).toMatchObject({ seg: { fx: 2 } });
  });

  it('"LEDs off" holds indefinitely; idle returns to automatic', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    await h.ambient.set({ state: 'off' });
    expect(lastWled(f)).toEqual({ on: false, transition: 7 });
    running(h, 'r1');
    await h.clock.advanceAsync(3600_000);
    expect(h.ambient.state()).toBe('off');
    await h.ambient.set({ state: 'idle' });
    expect(h.ambient.state()).toBe('idle');
    expect(lastWled(f)?.on).toBe(true);
  });

  it('persists a theme, or applies it temporarily with until', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    await h.ambient.set({ theme: 'tron' });
    expect(h.settings.get('ambient').theme).toBe('tron');
    expect(lastWled(f)?.seg?.col[0]).toEqual([0, 200, 255]);
    await h.ambient.set({ theme: 'warm', until: h.clock.now() + 1000 });
    expect(h.settings.get('ambient').theme).toBe('tron');
    expect(h.ambient.status().theme).toBe('warm');
    await h.clock.advanceAsync(1000);
    expect(h.ambient.status()).toEqual({ state: 'idle', theme: 'tron', until: null });
    await expect(h.ambient.set({ theme: 'disco' })).rejects.toThrow(/unknown theme "disco"/);
    await expect(h.ambient.set({})).rejects.toThrow(/state, a theme/);
    await expect(h.ambient.set({ state: 'off', until: h.clock.now() - 1 })).rejects.toThrow(/past/);
  });
});

describe('Home Assistant provider', () => {
  function haFetch(effectList: string[] | undefined) {
    return fakeFetch((c) => {
      if (c.url.endsWith('/api/states/light.office')) {
        return new Response(
          JSON.stringify({
            entity_id: 'light.office',
            state: 'on',
            attributes: effectList ? { effect_list: effectList } : {},
          }),
        );
      }
      if (c.url.includes('/api/services/light/')) return new Response('[]');
      return new Response('nope', { status: 404 });
    });
  }

  it('calls light services with the token and the entity’s own effect names', async () => {
    const f = haFetch(['Solid', 'Breathe', 'Blink', 'Rainbow']);
    const h = setup({
      fetch: f,
      provider: 'none',
      homeAssistant: async () => ({ url: 'http://ha.test:8123/', token: 'LLAT' }),
    });
    h.settings.set('ambient', {
      ...h.settings.get('ambient'),
      provider: 'homeassistant',
      ha_entity_id: 'light.office',
    });
    await h.ambient.settled();
    running(h, 'r1');
    await h.ambient.settled();
    await h.ambient.set({ state: 'off' });

    const services = f.calls.filter((c) => c.url.includes('/api/services/'));
    expect(services.map((c) => [c.url, c.body])).toEqual([
      [
        'http://ha.test:8123/api/services/light/turn_on',
        { entity_id: 'light.office', rgb_color: [124, 58, 237], brightness: 90, transition: 0.7, effect: 'Solid' },
      ],
      [
        'http://ha.test:8123/api/services/light/turn_on',
        { entity_id: 'light.office', rgb_color: [217, 70, 239], brightness: 160, transition: 0.7, effect: 'Breathe' },
      ],
      ['http://ha.test:8123/api/services/light/turn_off', { entity_id: 'light.office', transition: 0.7 }],
    ]);
    expect(services.every((c) => c.headers.authorization === 'Bearer LLAT')).toBe(true);
    // The entity's effect list is fetched once and cached.
    expect(f.calls.filter((c) => c.url.includes('/api/states/'))).toHaveLength(1);
  });

  it('omits effects on plain RGB lights and finds credentials in the vault', async () => {
    const f = haFetch(undefined);
    const data = new Map<string, Record<string, unknown>>([[HA_VAULT_REF, { url: 'http://ha.test:8123', token: 'V' }]]);
    const vault = {
      get: async (r: string) => data.get(r) ?? null,
      put: async () => {},
      delete: async () => {},
    };
    const h = setup({ fetch: f, provider: 'none', vault });
    h.settings.set('ambient', {
      ...h.settings.get('ambient'),
      provider: 'homeassistant',
      ha_entity_id: 'light.office',
    });
    running(h, 'r1');
    await h.ambient.settled();
    const call = f.calls.filter((c) => c.url.includes('/api/services/')).at(-1)!;
    expect(call.body).toEqual({
      entity_id: 'light.office',
      rgb_color: [217, 70, 239],
      brightness: 160,
      transition: 0.7,
    });
    expect(call.headers.authorization).toBe('Bearer V');
  });

  it('reports a missing connection without throwing', async () => {
    const h = setup({ fetch: haFetch([]), provider: 'none' });
    h.settings.set('ambient', {
      ...h.settings.get('ambient'),
      provider: 'homeassistant',
      ha_entity_id: 'light.office',
    });
    await h.ambient.settled();
    expect(h.ambient.lastError()).toMatch(/not connected/);
    expect(h.ambient.state()).toBe('idle');
  });
});

describe('resilience', () => {
  it('retries an unreachable light and recovers', async () => {
    let up = false;
    const f = fakeFetch(() => (up ? ok() : Promise.reject(new TypeError('fetch failed'))));
    const h = setup({ fetch: f });
    await h.ambient.settled();
    expect(h.ambient.lastError()).toBe('fetch failed');
    up = true;
    await h.clock.advanceAsync(RENDER_RETRY_MS);
    await h.ambient.settled();
    expect(h.ambient.lastError()).toBeNull();
    expect(f.calls).toHaveLength(2);
  });

  it('switches the old light off when the provider changes', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    await h.ambient.settled();
    h.settings.set('ambient', { ...h.settings.get('ambient'), wled_url: 'http://other.test' });
    await h.ambient.settled();
    expect(f.calls.map((c) => [c.url, (c.body as { on: boolean }).on])).toEqual([
      ['http://wled.test/json/state', true],
      ['http://wled.test/json/state', false],
      ['http://other.test/json/state', true],
    ]);
  });

  it('switches the old light off when the provider is set to none', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    h.bus.emit('notification', { title: 'x', body: '', urgency: 'urgent' });
    await h.ambient.settled();
    expect(lastWled(f)?.on).toBe(true);
    h.settings.set('ambient', { ...h.settings.get('ambient'), provider: 'none' });
    await h.ambient.settled();
    expect(f.calls.map((c) => (c.body as { on: boolean }).on)).toEqual([true, true, false]);
    // Nothing further once the old light is off.
    running(h, 'r1');
    await h.ambient.settled();
    expect(f.calls).toHaveLength(3);
  });

  it('switches the old light off when the new one cannot be resolved', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f, homeAssistant: async () => null });
    await h.ambient.settled();
    h.settings.set('ambient', { ...h.settings.get('ambient'), provider: 'homeassistant', ha_entity_id: 'light.desk' });
    await h.ambient.settled();
    expect(h.ambient.lastError()).toContain(HA_VAULT_REF);
    expect(f.calls.map((c) => [c.url, (c.body as { on: boolean }).on])).toEqual([
      ['http://wled.test/json/state', true],
      ['http://wled.test/json/state', false],
    ]);
  });

  it('warns once when the selected provider is incomplete', async () => {
    const db = openDb();
    migrate(db);
    const clock = createFakeClock(Date.UTC(2026, 11, 8, 12, 0));
    const { log, records } = createMemoryLogger('warn');
    const settings = createSettings({ db, clock });
    settings.set('ambient', { ...settings.get('ambient'), provider: 'homeassistant', ha_entity_id: null });
    const bus = createEventBus({ db, clock });
    const ambient = createAmbient({
      db,
      bus,
      clock,
      settings,
      log,
      jobs: createJobQueue({ db, clock, log }),
      config: OtConfig.parse({}),
      fetch: fakeFetch(ok),
    });
    await ambient.settled();
    bus.emit('run.status', { run_id: 'r', thread_id: 0, trigger: 'user', status: 'running' });
    await ambient.settled();
    expect(records.filter((r) => String(r.msg).includes('ha_entity_id is not set'))).toHaveLength(1);
    ambient.stop();
  });

  it('caps the wake timer when `until` is weeks away', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    await h.ambient.settled();
    h.ambient.stop();
    // Real timers: an uncapped 40-day delay overflows setTimeout and fires every millisecond.
    const delays: number[] = [];
    const clock: Clock = {
      now: () => Date.now(),
      setTimeout(fn, ms) {
        delays.push(ms);
        return systemClock.setTimeout(fn, ms);
      },
    };
    const bus = createEventBus({ db: h.db, clock });
    const ambient = createAmbient({ ...h.deps, bus, clock });
    try {
      await ambient.set({ state: 'thinking', until: Date.now() + 40 * 86_400_000 });
      await new Promise((r) => setTimeout(r, 100));
      await ambient.settled();
      expect(delays.length).toBeLessThanOrEqual(3);
      expect(Math.max(...delays)).toBe(MAX_WAKE_MS);
      expect(ambient.state()).toBe('thinking');
    } finally {
      ambient.stop();
    }
  });

  it('a far `until` still expires on time', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    const until = h.clock.now() + 40 * 86_400_000;
    await h.ambient.set({ state: 'off', until });
    await h.clock.advanceAsync(until - h.clock.now() - 1);
    expect(h.ambient.state()).toBe('off');
    await h.clock.advanceAsync(1);
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('idle');
    expect(lastWled(f)?.on).toBe(true);
  });

  it('does nothing without a provider', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f, provider: 'none' });
    running(h, 'r1');
    await h.ambient.settled();
    expect(h.ambient.state()).toBe('thinking');
    expect(f.calls).toHaveLength(0);
    expect(h.ambient.lastError()).toBeNull();
  });

  it('stop() detaches from the bus', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    await h.ambient.settled();
    h.ambient.stop();
    running(h, 'r1');
    await flushPromises();
    expect(f.calls).toHaveLength(1);
  });
});

describe('ambient_set tool and POST /ambient', () => {
  const ctx: ToolCtx = {
    runId: 'r',
    threadId: 0,
    trigger: 'user',
    signal: new AbortController().signal,
    progress: () => {},
  };

  it('sets a state with a default 30-minute hold', async () => {
    const h = setup({ fetch: fakeFetch(ok) });
    const [tool] = tools(h.deps).tools({ threadKind: 'main' });
    expect(tool!.name).toBe('ambient_set');
    const res = await tool!.execute({ state: 'attention' }, ctx);
    const until = h.clock.now() + TOOL_DEFAULT_HOLD_MS;
    expect(res).toEqual({
      content: `Lights: attention, theme default until ${new Date(until).toISOString()}.`,
      data: { state: 'attention', theme: 'default', until },
    });
    expect((await tool!.execute({ theme: 'nope' }, ctx)).isError).toBe(true);
    expect((await tool!.execute({ state: 'blue' }, ctx)).isError).toBe(true);
    expect((await tool!.execute({ state: 'off' }, ctx)).data).toEqual({ state: 'off', theme: 'default', until: null });
  });

  it('POST /ambient applies and returns the status', async () => {
    const f = fakeFetch(ok);
    const h = setup({ fetch: f });
    const app = http(h.deps);
    const res = await app.request('/ambient', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ state: 'off' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ state: 'off', theme: 'default', until: null });
    expect(lastWled(f)?.on).toBe(false);

    const bad = await app.request('/ambient', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ theme: 'disco' }),
    });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: 'invalid_ambient' } });
    const invalid = await app.request('/ambient', { method: 'POST', body: JSON.stringify({ state: 'purple' }) });
    expect(await invalid.json()).toMatchObject({ error: { code: 'validation_error' } });
  });
});
