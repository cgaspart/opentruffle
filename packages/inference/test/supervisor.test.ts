import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock } from '@opentruffle/kernel';
import type { EngineHealth, EngineUnit, OtConfigInput } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AdmissionError,
  type CommandRunner,
  createFakeSupervisor,
  createSupervisorControl,
  type EngineProbe,
  mapActiveState,
  parseScales,
  parseSystemctlShow,
  parseUnixTimestamp,
  SupervisorError,
} from '../src/index.js';
import { deps } from './helpers.js';

/** A fake `systemctl --user` backed by an in-memory unit table. */
function fakeSystemd(initial: Partial<Record<EngineUnit, string>> = {}) {
  const state = new Map<string, string>(Object.entries(initial).map(([u, s]) => [`${u}.service`, s as string]));
  const calls: string[][] = [];
  const failures = new Map<string, { code: number; stderr: string }>();
  const run: CommandRunner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    expect(cmd).toBe('systemctl');
    expect(args[0]).toBe('--user');
    const [verb, unit] = [args[1] as string, args[2] as string];
    const fail = failures.get(`${verb} ${unit}`);
    if (fail) return { code: fail.code, stdout: '', stderr: fail.stderr };
    switch (verb) {
      case 'start':
      case 'restart':
        state.set(unit, 'active');
        return { code: 0, stdout: '', stderr: '' };
      case 'stop':
        state.set(unit, 'inactive');
        return { code: 0, stdout: '', stderr: '' };
      case 'show': {
        const s = state.get(unit);
        const load = s === undefined ? 'not-found' : 'loaded';
        return {
          code: 0,
          stdout: `ActiveState=${s ?? 'inactive'}\nSubState=running\nLoadState=${load}\nActiveEnterTimestamp=${s === 'active' ? '@1765152000' : ''}\n`,
          stderr: '',
        };
      }
      default:
        return { code: 1, stdout: '', stderr: `unknown verb ${verb}` };
    }
  };
  const verbs = () => calls.filter((c) => c[2] !== 'show').map((c) => `${c[2]} ${c[3]}`);
  return { run, state, calls, verbs, failures };
}

function probe(healths: EngineHealth['status'][] = ['ok']) {
  const seen: { id: number; scale: number }[][] = [];
  let i = 0;
  const p: EngineProbe & { scales: typeof seen; checks: () => number } = {
    async health() {
      const status = healths[Math.min(i, healths.length - 1)] as EngineHealth['status'];
      i++;
      return { status, checked_at: 0 };
    },
    async details() {
      return { slots: [{ id: 0, busy: false }], tok_s: { prefill: 900, decode: 50 } };
    },
    async setAdapterScales(s) {
      seen.push(s);
    },
    scales: seen,
    checks: () => i,
  };
  return p;
}

describe('supervisor', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-sup-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const make = (
    sd: ReturnType<typeof fakeSystemd>,
    probes: Partial<Record<EngineUnit, EngineProbe>>,
    config: OtConfigInput = {},
    extra: Record<string, unknown> = {},
  ) =>
    createSupervisorControl({
      ...deps({ data_dir: dir, ...config }),
      run: sd.run,
      probes,
      manifest: () => null,
      healthPollMs: 1,
      healthTimeoutMs: 2_000,
      ...extra,
    });

  it('starts a unit: writes the launch env, runs systemctl and waits for health', async () => {
    const sd = fakeSystemd();
    const core = probe(['loading', 'loading', 'ok']);
    const sup = make(sd, { 'ot-llm-core': core });
    await sup.start('ot-llm-core');
    expect(sd.verbs()).toEqual(['start ot-llm-core.service']);
    expect(core.checks()).toBe(3);
    const env = readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8');
    expect(env).toContain(
      'OT_ENGINE_ARGS="--host 0.0.0.0 --port 7301 --alias core -m /models/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf',
    );
    expect(env).toContain('--reasoning-format deepseek --metrics --slots"');
    expect(env).toContain('OT_LORA_ARGS=""');
    // No adapters → no scales applied.
    expect(core.scales).toEqual([]);
  });

  it('passes EngineArgs extra/env/ctx_total into the env file', async () => {
    const sd = fakeSystemd();
    const sup = make(sd, { 'ot-llm-core': probe() });
    await sup.start('ot-llm-core', { extra: ['--verbose'], ctx_total: 393216, env: { GGML_VK_VISIBLE_DEVICES: '0' } });
    const env = readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8');
    expect(env).toMatch(/-c 393216 -np 4/);
    expect(env).toMatch(/--metrics --slots --verbose"/);
    expect(env).toContain('GGML_VK_VISIBLE_DEVICES="0"');
    expect(sup.launchEnv('ot-llm-embed').OT_ENGINE_ARGS).toContain('--embedding --pooling last');
  });

  it('fails when systemctl fails or the unit fails while loading', async () => {
    const sd = fakeSystemd();
    sd.failures.set('start ot-llm-embed.service', { code: 1, stderr: 'Unit ot-llm-embed.service not found.' });
    const sup = make(sd, { 'ot-llm-embed': probe() });
    await expect(sup.start('ot-llm-embed')).rejects.toThrow(/not found/);

    // The unit crashes right after start.
    const sd2 = fakeSystemd();
    const run = sd2.run;
    const crashing = createSupervisorControl({
      ...deps({ data_dir: dir }),
      run: async (cmd, args) => {
        const r = await run(cmd, args);
        if (args[1] === 'start') sd2.state.set('ot-llm-core.service', 'failed');
        return r;
      },
      probes: { 'ot-llm-core': { health: async () => ({ status: 'down', checked_at: 0 }) } },
      manifest: () => null,
      healthPollMs: 1,
    });
    await expect(crashing.start('ot-llm-core')).rejects.toThrow(/failed while starting/);
  });

  it('times out waiting for health on the injected clock', async () => {
    const clock = createFakeClock();
    const sd = fakeSystemd();
    const sup = createSupervisorControl({
      ...deps({ data_dir: dir }),
      clock,
      run: sd.run,
      probes: { 'ot-llm-embed': { health: async () => ({ status: 'loading', checked_at: 0 }) } },
      manifest: () => null,
      healthPollMs: 1000,
      healthTimeoutMs: 5000,
    });
    const p = sup.start('ot-llm-embed');
    const assertion = expect(p).rejects.toThrow(/did not become healthy within 5 s/);
    for (let i = 0; i < 10; i++) await clock.advanceAsync(1000);
    await assertion;
  });

  it('refuses to start engines beyond the GTT budget', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'active' });
    const sup = make(sd, { 'ot-gufo': probe() }, { profile: 'max' });
    const err = await sup.start('ot-gufo').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdmissionError);
    expect((err as AdmissionError).unit).toBe('ot-gufo');
    expect(sd.verbs()).toEqual([]);
    // With the core stopped it fits.
    await sup.stop('ot-llm-core');
    await sup.start('ot-gufo');
    expect(sd.verbs()).toEqual(['stop ot-llm-core.service', 'start ot-gufo.service']);
    expect(readFileSync(join(dir, 'engines', 'ot-gufo.env'), 'utf8')).toContain('OT_GUFO_MODEL="qwen3.8-flash-next"');
  });

  it('restartCore writes OT_LORA_ARGS, restarts and applies scales', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active' });
    const core = probe();
    const sup = make(sd, { 'ot-llm-core': core });
    await sup.restartCore({
      activePath: join(dir, 'adapters', 'A2', 'adapter.gguf'),
      previousPath: join(dir, 'adapters', 'A1', 'adapter.gguf'),
      candidatePath: join(dir, 'adapters', 'C3', 'adapter.gguf'),
    });
    expect(sd.verbs()).toEqual(['restart ot-llm-core.service']);
    const env = readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8');
    const lora =
      '--lora /adapters/A2/adapter.gguf --lora /adapters/A1/adapter.gguf --lora /adapters/C3/adapter.gguf --lora-init-without-apply';
    expect(env).toContain(`OT_LORA_ARGS="${lora}"`);
    expect(env).toContain(`--metrics --slots ${lora}"`);
    expect(core.scales).toEqual([
      [
        { id: 0, scale: 1 },
        { id: 1, scale: 0 },
        { id: 2, scale: 0 },
      ],
    ]);

    // A later plain start (e.g. after Dream stopped the core) keeps the adapters and scales,
    // even from a fresh process that only has the env file.
    const core2 = probe();
    const fresh = make(sd, { 'ot-llm-core': core2 });
    await fresh.stop('ot-llm-core');
    await fresh.start('ot-llm-core');
    expect(readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8')).toContain(`OT_LORA_ARGS="${lora}"`);
    expect(core2.scales).toHaveLength(1);

    // Reset to the base model clears the adapters.
    await fresh.restartCore({});
    expect(readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8')).toContain('OT_LORA_ARGS=""');
  });

  it('rejects restartCore outside llama.cpp profiles and unmounted adapter paths', async () => {
    const sd = fakeSystemd();
    const turbo = make(sd, { 'ot-llm-core': probe() }, { profile: 'turbo' });
    await expect(turbo.restartCore({ activePath: join(dir, 'adapters', 'A', 'adapter.gguf') })).rejects.toThrow(
      /Weight updates require the standard profile/,
    );
    const std = make(sd, { 'ot-llm-core': probe() });
    await expect(std.restartCore({ activePath: '/tmp/x.gguf' })).rejects.toThrow(/not mounted/);
    expect(sd.verbs()).toEqual([]);
  });

  it('stop tolerates units that are not installed', async () => {
    const sd = fakeSystemd();
    sd.failures.set('stop ot-gufo.service', { code: 5, stderr: 'Unit ot-gufo.service not loaded.' });
    sd.failures.set('stop ot-browser.service', { code: 1, stderr: 'Access denied' });
    const sup = make(sd, {});
    await sup.stop('ot-gufo');
    await expect(sup.stop('ot-browser')).rejects.toBeInstanceOf(SupervisorError);
  });

  it('reports status from systemd plus engine probes', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'failed', 'ot-searxng': 'activating' });
    const core = probe();
    const sup = make(sd, { 'ot-llm-core': core, 'ot-searxng': probe(['loading']) });
    const st = await sup.status();
    expect(st.map((s) => s.unit)).toEqual(['ot-llm-core', 'ot-llm-embed', 'ot-gufo', 'ot-searxng', 'ot-browser']);
    const c = st[0]!;
    expect(c).toMatchObject({
      state: 'active',
      since: 1765152000000,
      health: { status: 'ok' },
      tok_s: { prefill: 900, decode: 50 },
      slots: [{ id: 0, busy: false }],
    });
    expect(st[1]).toMatchObject({ unit: 'ot-llm-embed', state: 'failed' });
    expect(st[1]!.health).toBeUndefined();
    expect(st[2]).toMatchObject({ unit: 'ot-gufo', state: 'inactive' });
    expect(st[3]).toMatchObject({ state: 'activating', health: { status: 'loading' } });
  });

  it('applies a profile by stopping unused units and starting the rest', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'active' });
    const sup = make(sd, { 'ot-gufo': probe(), 'ot-llm-embed': probe() });
    await sup.applyProfile('turbo');
    expect(sd.verbs()).toEqual(['stop ot-llm-core.service', 'start ot-gufo.service', 'start ot-llm-embed.service']);
    expect(readFileSync(join(dir, 'engines', 'ot-gufo.env'), 'utf8')).toContain('OT_GUFO_MODEL="qwen4-35b-a3b"');
    await expect(sup.restartCore({})).rejects.toThrow(/standard profile/);
  });

  it('with supervisor=none only waits for externally managed engines', async () => {
    const sd = fakeSystemd();
    const down = { health: async () => ({ status: 'down' as const, checked_at: 0 }) };
    const sup = make(
      sd,
      { 'ot-llm-core': probe(['loading', 'ok']), 'ot-llm-embed': down, 'ot-gufo': down, 'ot-searxng': down },
      { engines: { supervisor: 'none' } },
    );
    await sup.start('ot-llm-core');
    await sup.stop('ot-llm-core');
    expect(sd.calls).toEqual([]);
    const st = await sup.status();
    expect(st[0]).toMatchObject({ unit: 'ot-llm-core', state: 'active', health: { status: 'ok' } });
    expect(st[1]).toMatchObject({ unit: 'ot-llm-embed', state: 'inactive', health: { status: 'down' } });
    // Units without a probe cannot be observed without systemd.
    expect(st.find((s) => s.unit === 'ot-browser')).toMatchObject({ state: 'unknown' });
  });

  it('serialises concurrent operations', async () => {
    const order: string[] = [];
    const sd = fakeSystemd();
    const slowRun: CommandRunner = async (cmd, args) => {
      if (args[1] !== 'show') order.push(`begin ${args[1]} ${args[2]}`);
      await new Promise((r) => setTimeout(r, 5));
      const r = await sd.run(cmd, args);
      if (args[1] !== 'show') order.push(`end ${args[1]} ${args[2]}`);
      return r;
    };
    const sup = createSupervisorControl({ ...deps({ data_dir: dir }), run: slowRun, probes: {}, manifest: () => null });
    await Promise.all([sup.stop('ot-llm-core'), sup.stop('ot-llm-embed')]);
    expect(order).toEqual([
      'begin stop ot-llm-core.service',
      'end stop ot-llm-core.service',
      'begin stop ot-llm-embed.service',
      'end stop ot-llm-embed.service',
    ]);
  });
});

describe('supervisor helpers', () => {
  it('parse systemctl output, states, timestamps and scales', () => {
    expect(parseSystemctlShow('ActiveState=active\nSubState=running\n\nbad')).toEqual({
      ActiveState: 'active',
      SubState: 'running',
    });
    expect(mapActiveState('reloading')).toBe('active');
    expect(mapActiveState('deactivating')).toBe('inactive');
    expect(mapActiveState('active', 'not-found')).toBe('inactive');
    expect(mapActiveState('weird')).toBe('unknown');
    expect(parseUnixTimestamp('@1765152000')).toBe(1765152000000);
    expect(parseUnixTimestamp('')).toBeUndefined();
    expect(parseUnixTimestamp('@0')).toBeUndefined();
    expect(parseScales('0:1 1:0 x:y')).toEqual([
      { id: 0, scale: 1 },
      { id: 1, scale: 0 },
    ]);
  });
});

describe('FakeSupervisor', () => {
  it('records calls, tracks running units and can fail on demand', async () => {
    const fake = createFakeSupervisor();
    await fake.stop('ot-llm-core');
    await fake.stop('ot-llm-embed');
    await fake.restartCore({ activePath: '/adapters/a/adapter.gguf', candidatePath: '/adapters/c/adapter.gguf' });
    expect(fake.calls.map((c) => c.op)).toEqual(['stop', 'stop', 'restartCore']);
    expect([...fake.running]).toEqual(['ot-llm-core']);
    const st = await fake.status();
    expect(st.find((s) => s.unit === 'ot-llm-core')?.adapters).toEqual([
      { id: 0, path: '/adapters/a/adapter.gguf', scale: 1 },
      { id: 1, path: '/adapters/c/adapter.gguf', scale: 0 },
    ]);
    fake.failNext('start', new Error('boom'));
    await expect(fake.start('ot-llm-embed')).rejects.toThrow('boom');
    await fake.start('ot-llm-embed');
    expect(fake.running.has('ot-llm-embed')).toBe(true);
  });
});
