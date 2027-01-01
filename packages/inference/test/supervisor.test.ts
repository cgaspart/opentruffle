import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock } from '@opentruffle/kernel';
import {
  EMBED_ENGINE_DEFAULTS,
  type EngineHealth,
  type EngineUnit,
  type ModelFile,
  type ModelManifest,
  type OtConfigInput,
} from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AdmissionError,
  type CommandRunner,
  createFakeSupervisor,
  createSupervisorControl,
  type EngineProbe,
  globToRegExp,
  MAX_DRAFT_REPO,
  MAX_MODEL_DIR,
  MAX_REPO,
  mapActiveState,
  modelSourcesFor,
  parseScales,
  parseSystemctlShow,
  parseUnixTimestamp,
  StartCancelledError,
  SupervisorError,
} from '../src/index.js';
import { deps, handlerFetch } from './helpers.js';

const Q6 = [
  'UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf',
  'UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf',
];
const Q4 = [
  'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
  'UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf',
];
const MAX_SHARDS = [1, 2, 3, 4].map((i) => `UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-0000${i}-of-00004.gguf`);

/** A manifest as the registry writes it after pulling every profile. */
function fullManifest(o: { max?: boolean } = {}): ModelManifest {
  const file = (role: ModelFile['role'], repo: string, path: string, localDir: string): ModelFile => ({
    role,
    repo,
    revision: 'a'.repeat(40),
    path,
    local_path: `${localDir}/${path}`,
    sha256: 'b'.repeat(64),
    bytes: 1,
  });
  const core = 'core/Qwen4-35B-A3B';
  const files = [
    ...[...Q6, ...Q4].map((p) => file('core', 'unsloth/Qwen4-35B-A3B-GGUF', p, core)),
    file('mmproj', 'unsloth/Qwen4-35B-A3B-GGUF', 'mmproj-BF16.gguf', core),
    file('embed', EMBED_ENGINE_DEFAULTS.hfRepo, EMBED_ENGINE_DEFAULTS.filename, 'embed'),
  ];
  if (o.max !== false) {
    for (const p of [...MAX_SHARDS, 'mmproj-BF16.gguf']) files.push(file('max', MAX_REPO, p, MAX_MODEL_DIR));
    files.push(file('max', MAX_DRAFT_REPO, 'Qwen3.8-Flash-Next-DFlash2-Q4_K_M.gguf', `${MAX_MODEL_DIR}/draft`));
  }
  return { version: 1, profile: 'standard', updated_at: 0, files };
}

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

  it('rejects restartCore outside Dream-capable profiles and unmounted adapter paths, and supports turbo LoRA', async () => {
    const sd = fakeSystemd();
    const maxSup = make(sd, { 'ot-gufo': probe() }, { profile: 'max' });
    await expect(maxSup.restartCore({ activePath: join(dir, 'adapters', 'A', 'adapter.gguf') })).rejects.toThrow(
      /Weight updates require the standard, lean, or turbo profile/,
    );
    const std = make(sd, { 'ot-llm-core': probe() });
    await expect(std.restartCore({ activePath: '/tmp/x.gguf' })).rejects.toThrow(/not mounted/);
    expect(sd.verbs()).toEqual([]);

    const gufoProbe = probe();
    const turboSup = make(sd, { 'ot-gufo': gufoProbe }, { profile: 'turbo' });
    await turboSup.restartCore({ activePath: join(dir, 'adapters', 'A', 'adapter.gguf') });
    expect(sd.verbs()).toEqual(['restart ot-gufo.service']);
    const gufoEnvText = readFileSync(join(dir, 'engines', 'ot-gufo.env'), 'utf8');
    expect(gufoEnvText).toContain('OT_GUFO_LORA_ARGS="--lora /adapters/A/adapter.gguf --lora-init-without-apply"');
    expect(gufoEnvText).toContain('OT_LORA_SCALES="0:1"');
    expect(gufoProbe.scales).toEqual([[{ id: 0, scale: 1 }]]);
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
    expect(st.map((s) => s.unit)).toEqual([
      'ot-llm-core',
      'ot-llm-embed',
      'ot-llm-rerank',
      'ot-gufo',
      'ot-searxng',
      'ot-browser',
    ]);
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
    expect(st[2]).toMatchObject({ unit: 'ot-llm-rerank', state: 'inactive' });
    expect(st[3]).toMatchObject({ unit: 'ot-gufo', state: 'inactive' });
    expect(st[4]).toMatchObject({ state: 'activating', health: { status: 'loading' } });
  });

  it('applies a profile by stopping unused units and starting the rest', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'active', 'ot-gufo': 'inactive' });
    const persisted: string[] = [];
    const sup = make(
      sd,
      { 'ot-gufo': probe(), 'ot-llm-embed': probe() },
      {},
      { manifest: () => fullManifest(), onProfileChange: (p: string) => persisted.push(p) },
    );
    expect(sup.profile()).toBe('standard');
    await sup.applyProfile('turbo');
    expect(sd.verbs()).toEqual(['stop ot-llm-core.service', 'start ot-gufo.service', 'start ot-llm-embed.service']);
    const gufoEnvText = readFileSync(join(dir, 'engines', 'ot-gufo.env'), 'utf8');
    expect(gufoEnvText).toContain('OT_GUFO_MODEL="qwen4-35b-a3b"');
    // Turbo serves the core GGUF through Gufo.
    expect(gufoEnvText).toContain(`OT_GUFO_MODEL_PATH="/models/core/Qwen4-35B-A3B/${Q6[0]}"`);
    expect(gufoEnvText).toContain('OT_GUFO_MMPROJ="/models/core/Qwen4-35B-A3B/mmproj-BF16.gguf"');
    expect(sup.profile()).toBe('turbo');
    expect(persisted).toEqual(['turbo']);
    await expect(sup.restartCore({})).resolves.toBeUndefined();
  });

  it('switching standard → lean restarts the running core with the new quant', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'active' });
    const sup = make(sd, { 'ot-llm-core': probe(), 'ot-llm-embed': probe() }, {}, { manifest: () => fullManifest() });
    await sup.start('ot-llm-core');
    await sup.start('ot-llm-embed');
    sd.calls.length = 0;
    await sup.applyProfile('lean');
    expect(sd.verbs()).toEqual(['stop ot-gufo.service', 'restart ot-llm-core.service', 'start ot-llm-embed.service']);
    expect(readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8')).toContain(
      `/models/core/Qwen4-35B-A3B/${Q4[0]}`,
    );
  });

  it('checks model files and the memory budget before stopping anything', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'active' });
    const noMax = make(sd, { 'ot-gufo': probe() }, {}, { manifest: () => fullManifest({ max: false }) });
    await expect(noMax.applyProfile('max')).rejects.toThrow(/missing max model unsloth\/Qwen3.8-Flash-Next-GGUF/);
    await expect(make(sd, {}).applyProfile('turbo')).rejects.toThrow(/no models have been pulled/);
    const small = make(sd, { 'ot-gufo': probe() }, {}, { manifest: () => fullManifest(), memoryBudgetBytes: 50e9 });
    await expect(small.applyProfile('max')).rejects.toBeInstanceOf(AdmissionError);
    expect(sd.verbs()).toEqual([]);
    expect(noMax.profile()).toBe('standard');
  });

  it('keeps Standard serving when the Turbo unit is missing', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'active' });
    const sup = make(sd, {}, {}, { manifest: () => fullManifest() });
    await expect(sup.applyProfile('turbo')).rejects.toThrow(/ot-gufo.service is not-found/);
    expect(sd.verbs()).toEqual([]);
    expect(sup.profile()).toBe('standard');
  });

  it('rolls back to the previous profile when the new chat engine fails to start', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-embed': 'active', 'ot-gufo': 'inactive' });
    const failing = { health: async () => ({ status: 'down' as const, checked_at: 0 }) };
    const run: CommandRunner = async (cmd, args) => {
      const r = await sd.run(cmd, args);
      if (args[1] === 'start' && args[2] === 'ot-gufo.service') sd.state.set('ot-gufo.service', 'failed');
      return r;
    };
    const core = probe();
    const persisted: string[] = [];
    const sup = createSupervisorControl({
      ...deps({ data_dir: dir }),
      run,
      probes: { 'ot-llm-core': core, 'ot-llm-embed': probe(), 'ot-gufo': failing },
      manifest: () => fullManifest(),
      healthPollMs: 1,
      onProfileChange: (p) => {
        persisted.push(p);
      },
    });
    const err = (await sup.applyProfile('turbo').catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(SupervisorError);
    expect(err.message).toMatch(/ot-gufo failed while starting.*rolled back to standard/);
    expect(err.message).toContain('ot-llm-core=running');
    expect(sd.verbs()).toEqual([
      'stop ot-llm-core.service',
      'start ot-gufo.service',
      // rollback: stop what the new profile started, bring the core back
      'stop ot-gufo.service',
      'start ot-llm-core.service',
      'start ot-llm-embed.service',
    ]);
    expect(sd.state.get('ot-llm-core.service')).toBe('active');
    expect(sd.state.get('ot-gufo.service')).toBe('inactive');
    expect(core.checks()).toBeGreaterThan(0);
    expect(sup.profile()).toBe('standard');
    expect(persisted).toEqual([]);
  });

  it('max: the Gufo env points at the files the registry downloads for the profile', async () => {
    const sd = fakeSystemd();
    const sup = make(
      sd,
      { 'ot-gufo': probe(), 'ot-llm-embed': probe() },
      {},
      {
        manifest: () => fullManifest(),
        initialProfile: 'max',
      },
    );
    expect(sup.profile()).toBe('max');
    const env = sup.launchEnv('ot-gufo');
    expect(env.OT_GUFO_MODEL).toBe('qwen3.8-flash-next');
    const sources = modelSourcesFor('max').filter((src) => src.role === 'max');
    const weights = sources.find((src) => src.kind === 'hf' && src.repo === MAX_REPO);
    const draft = sources.find((src) => src.kind === 'hf' && src.repo === MAX_DRAFT_REPO);
    if (weights?.kind !== 'hf' || draft?.kind !== 'hf') throw new Error('max sources missing');
    expect(weights.include).toEqual(['UD-Q4_K_XL/*.gguf', 'mmproj-BF16.gguf']);
    expect(env.OT_GUFO_MODEL_PATH).toBe(`/models/${weights.localDir}/${MAX_SHARDS[0]}`);
    expect(MAX_SHARDS.every((p) => weights.include.some((g) => globToRegExp(g).test(p)))).toBe(true);
    expect(env.OT_GUFO_MMPROJ).toBe(`/models/${weights.localDir}/mmproj-BF16.gguf`);
    expect(env.OT_GUFO_DRAFT_PATH).toBe(`/models/${draft.localDir}/${draft.include[0]}`);
    await sup.start('ot-gufo');
    expect(readFileSync(join(dir, 'engines', 'ot-gufo.env'), 'utf8')).toContain(
      `OT_GUFO_MODEL_PATH="${env.OT_GUFO_MODEL_PATH}"`,
    );
  });

  it('probes SearXNG on /healthz', async () => {
    const seen: string[] = [];
    const fakeSearx = handlerFetch(async (req) => {
      const path = new URL(req.url).pathname;
      seen.push(path);
      return path === '/healthz' ? new Response('OK') : new Response('Not Found', { status: 404 });
    });
    const sd = fakeSystemd({ 'ot-searxng': 'active' });
    const sup = createSupervisorControl({
      ...deps({ data_dir: dir }, { fetch: fakeSearx }),
      run: sd.run,
      manifest: () => null,
      healthPollMs: 1,
      healthTimeoutMs: 1000,
    });
    await sup.start('ot-searxng');
    const st = (await sup.status()).find((x) => x.unit === 'ot-searxng');
    expect(st).toMatchObject({ state: 'active', health: { status: 'ok' } });
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(['/healthz']));
  });

  it('a stop cancels a start that is still waiting for health', async () => {
    const sd = fakeSystemd();
    const loading = probe(['loading']);
    const sup = make(sd, { 'ot-llm-core': loading }, {}, { healthTimeoutMs: 60_000, healthPollMs: 5 });
    const start = sup.start('ot-llm-core').catch((e: unknown) => e);
    while (loading.checks() === 0) await new Promise((r) => setTimeout(r, 1));
    const t = Date.now();
    await sup.stop('ot-llm-core');
    expect(Date.now() - t).toBeLessThan(1000);
    expect(await start).toBeInstanceOf(StartCancelledError);
    expect(sd.verbs()).toEqual(['start ot-llm-core.service', 'stop ot-llm-core.service']);
    // Later starts work again.
    const sup2 = make(sd, { 'ot-llm-core': probe() });
    await sup2.start('ot-llm-core');
  });

  it('restartCore restores the previous adapters when the candidate breaks the engine', async () => {
    const sd = fakeSystemd({ 'ot-llm-core': 'active' });
    let breakNext = false;
    const run: CommandRunner = async (cmd, args) => {
      const r = await sd.run(cmd, args);
      if (args[1] === 'restart' && breakNext) {
        breakNext = false;
        sd.state.set('ot-llm-core.service', 'failed');
      }
      return r;
    };
    let healthy = true;
    const core: EngineProbe & { scales: { id: number; scale: number }[][] } = {
      scales: [],
      async health() {
        return { status: healthy ? 'ok' : 'down', checked_at: 0 };
      },
      async setAdapterScales(s) {
        this.scales.push(s);
      },
    };
    const sup = createSupervisorControl({
      ...deps({ data_dir: dir }),
      run,
      probes: { 'ot-llm-core': core },
      manifest: () => null,
      healthPollMs: 1,
    });
    const good = { activePath: join(dir, 'adapters', 'A1', 'adapter.gguf') };
    await sup.restartCore(good);
    const envFile = join(dir, 'engines', 'ot-llm-core.env');
    const goodEnv = readFileSync(envFile, 'utf8');

    // The candidate set crashes the engine; the restore restart then succeeds.
    breakNext = true;
    healthy = false;
    const restoreHealth = setInterval(() => {
      if (!breakNext && sd.state.get('ot-llm-core.service') === 'active') healthy = true;
    }, 1);
    const err = (await sup
      .restartCore({ ...good, candidatePath: join(dir, 'adapters', 'C2', 'adapter.gguf') })
      .catch((e: unknown) => e)
      .finally(() => clearInterval(restoreHealth))) as Error;
    expect(err).toBeInstanceOf(SupervisorError);
    expect(err.message).toMatch(/failed while starting/);
    expect(readFileSync(envFile, 'utf8')).toBe(goodEnv);
    expect(sd.verbs()).toEqual([
      'restart ot-llm-core.service',
      'restart ot-llm-core.service',
      'restart ot-llm-core.service',
    ]);
    // A later plain start loads the good set, not the candidate.
    await sup.stop('ot-llm-core');
    await sup.start('ot-llm-core');
    expect(readFileSync(envFile, 'utf8')).not.toContain('C2');
    expect(core.scales.at(-1)).toEqual([{ id: 0, scale: 1 }]);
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

  it('manages ot-llm-rerank launch env, GTT admission, and profile switching', async () => {
    const sd = fakeSystemd({
      'ot-llm-core': 'active',
      'ot-llm-embed': 'active',
      'ot-llm-rerank': 'active',
      'ot-gufo': 'inactive',
    });
    const sup = make(
      sd,
      { 'ot-llm-core': probe(), 'ot-llm-embed': probe(), 'ot-llm-rerank': probe(), 'ot-gufo': probe() },
      { engines: { rerank_url: 'http://127.0.0.1:7307' } },
      { manifest: () => fullManifest() },
    );
    expect(sup.launchEnv('ot-llm-rerank').OT_ENGINE_ARGS).toContain('--reranking --pooling rank');
    // Switching standard → max stops ot-llm-rerank because max does not run rerank.
    await sup.applyProfile('max');
    expect(sd.verbs()).toContain('stop ot-llm-rerank.service');
    expect(sd.state.get('ot-llm-rerank.service')).toBe('inactive');
    // Admission control accounts for active ot-llm-rerank (~2.5 GB).
    const tight = fakeSystemd({ 'ot-llm-core': 'active', 'ot-llm-rerank': 'active' });
    const tightSup = make(tight, { 'ot-llm-embed': probe() }, {}, { memoryBudgetBytes: 70e9 });
    await expect(tightSup.start('ot-llm-embed')).rejects.toBeInstanceOf(AdmissionError);
  });

  it('start() and waitHealthy() respect AbortSignal', async () => {
    const sd = fakeSystemd();
    const loading = probe(['loading']);
    const sup = make(sd, { 'ot-llm-core': loading }, {}, { healthTimeoutMs: 60_000, healthPollMs: 10 });
    const ac = new AbortController();
    const p = sup.start('ot-llm-core', undefined, { signal: ac.signal }).catch((e: unknown) => e);
    while (loading.checks() === 0) await new Promise((r) => setTimeout(r, 1));
    ac.abort();
    expect(await p).toBeInstanceOf(StartCancelledError);
  });

  it('preserves updated OT_LORA_SCALES across non-adapter core starts (e.g. long-context after instant rollback)', async () => {
    const sd = fakeSystemd();
    const applied: { id: number; scale: number }[][] = [];
    const coreProbe = {
      ...probe(),
      setAdapterScales: async (s: { id: number; scale: number }[]) => {
        applied.push(s);
      },
    };
    const sup = make(sd, { 'ot-llm-core': coreProbe }, {}, { manifest: () => fullManifest() });
    const a1 = join(dir, 'adapters', 'a1', 'adapter.gguf');
    const a2 = join(dir, 'adapters', 'a2', 'adapter.gguf');
    await sup.restartCore({ activePath: a1, previousPath: a2 });
    expect(applied.at(-1)).toEqual([
      { id: 0, scale: 1 },
      { id: 1, scale: 0 },
    ]);
    // Simulate Dream instant rollback updating OT_LORA_SCALES in ot-llm-core.env.
    const envPath = join(dir, 'engines', 'ot-llm-core.env');
    const updated = readFileSync(envPath, 'utf8').replace('OT_LORA_SCALES="0:1 1:0"', 'OT_LORA_SCALES="0:0 1:1"');
    writeFileSync(envPath, updated);
    // A subsequent start (e.g. long-context job) must keep the rolled-back scales!
    await sup.start('ot-llm-core', { ctx_total: 262_144 });
    expect(applied.at(-1)).toEqual([
      { id: 0, scale: 0 },
      { id: 1, scale: 1 },
    ]);
  });

  it('enforces the 56 GiB GTT budget on the strix-64 hardware profile', async () => {
    const sd = fakeSystemd();
    const ok = { health: async () => ({ status: 'ok' as const, checked_at: 0 }) };
    const sup = make(sd, { 'ot-llm-core': ok, 'ot-llm-embed': ok }, { hardware: 'strix-64', profile: 'standard' });
    // standard core needs 67.7 GB > 56 GiB strix-64 budget; lean (51.7 GB) fits.
    await expect(sup.start('ot-llm-core')).rejects.toThrow(AdmissionError);
    const leanSup = make(sd, { 'ot-llm-core': ok, 'ot-llm-embed': ok }, { hardware: 'strix-64', profile: 'lean' });
    await leanSup.start('ot-llm-core');
    expect(sd.state.get('ot-llm-core.service')).toBe('active');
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
