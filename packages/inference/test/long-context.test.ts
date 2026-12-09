import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OtConfig, type OtConfigInput } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AdmissionError,
  CORE_KV_BYTES_PER_TOKEN,
  type CommandRunner,
  createFakeSupervisor,
  createLongContextEngine,
  createSupervisorControl,
  type EngineProbe,
  extraKvBytes,
  GTT_BUDGET_BYTES,
  LONG_CONTEXT_TOKENS,
  LongContextError,
  type LongContextPhase,
  longContextArgs,
} from '../src/index.js';
import { deps } from './helpers.js';

/** `systemctl --user` over an in-memory unit table; records start/stop/restart. */
function fakeSystemd() {
  const state = new Map<string, string>([['ot-llm-core.service', 'active']]);
  const verbs: string[] = [];
  const failNext = new Set<string>();
  const run: CommandRunner = async (_cmd, args) => {
    const [verb, unit] = [args[1] as string, args[2] as string];
    if (verb === 'show') {
      return { code: 0, stdout: `ActiveState=${state.get(unit) ?? 'inactive'}\nLoadState=loaded\n`, stderr: '' };
    }
    verbs.push(`${verb} ${unit.replace('.service', '')}`);
    if (failNext.delete(`${verb} ${unit}`)) return { code: 1, stdout: '', stderr: 'boom' };
    state.set(unit, verb === 'stop' ? 'inactive' : 'active');
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, state, verbs, failNext };
}

const ok: EngineProbe = { health: async () => ({ status: 'ok', checked_at: 0 }) };

describe('long-context mode (§1.4 L4)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-long-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const setup = (config: OtConfigInput = {}, extra: Record<string, unknown> = {}) => {
    const sd = fakeSystemd();
    const d = deps({ data_dir: dir, ...config });
    const supervisor = createSupervisorControl({
      ...d,
      run: sd.run,
      probes: { 'ot-llm-core': ok, 'ot-llm-embed': ok },
      manifest: () => null,
      healthPollMs: 1,
      healthTimeoutMs: 2000,
      ...extra,
    });
    const engine = createLongContextEngine({ ...d, supervisor });
    const coreEnv = () => readFileSync(join(dir, 'engines', 'ot-llm-core.env'), 'utf8');
    return { sd, supervisor, engine, coreEnv };
  };

  it('gives the job the native 1M context and keeps the other slots at their usual size', () => {
    expect(LONG_CONTEXT_TOKENS).toBe(1_048_576);
    expect(longContextArgs(OtConfig.parse({}))).toEqual({
      ctx_total: 1_048_576 + 3 * 131_072,
      extra: ['--kv-unified'],
    });
    // The reduced install context (393216) gives the other slots 98304 each.
    expect(longContextArgs(OtConfig.parse({ engines: { ctx_total: 393_216 } })).ctx_total).toBe(1_048_576 + 3 * 98_304);
    expect(longContextArgs(OtConfig.parse({ engines: { parallel: 1 } })).ctx_total).toBe(1_048_576);
    // About 24.5 GB more KV cache than the standard launch, within the GTT budget.
    const extra = extraKvBytes(1_441_792, 524_288);
    expect(extra).toBeCloseTo((1_441_792 - 524_288) * CORE_KV_BYTES_PER_TOKEN);
    expect(extra / 1e9).toBeGreaterThan(24);
    expect(extra / 1e9).toBeLessThan(25);
    expect(extraKvBytes(393_216, 524_288)).toBe(0);
  });

  it('restarts core with the long context for the job, then with its normal launch environment', async () => {
    const { sd, supervisor, engine, coreEnv } = setup();
    // An adapter set loaded before the job stays loaded through both restarts.
    await supervisor.restartCore({ activePath: join(dir, 'adapters', 'A1', 'adapter.gguf') });
    sd.verbs.length = 0;
    const phases: LongContextPhase[] = [];
    const seen: string[] = [];
    const out = await engine.run(
      async ({ ctxTotal }) => {
        seen.push(coreEnv());
        expect(engine.active()).toMatchObject({ ctx_total: ctxTotal });
        expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(true);
        return ctxTotal;
      },
      { onPhase: (p) => phases.push(p) },
    );
    expect(out).toBe(1_441_792);
    expect(phases).toEqual(['starting', 'running', 'restoring']);
    expect(sd.verbs).toEqual(['stop ot-llm-core', 'start ot-llm-core', 'stop ot-llm-core', 'start ot-llm-core']);
    expect(seen[0]).toMatch(/-c 1441792 -np 4 /);
    expect(seen[0]).toMatch(/--kv-unified"/);
    expect(seen[0]).toContain('OT_LORA_ARGS="--lora /adapters/A1/adapter.gguf --lora-init-without-apply"');
    expect(coreEnv()).toMatch(/-c 524288 -np 4 /);
    expect(coreEnv()).not.toContain('--kv-unified');
    expect(coreEnv()).toContain('OT_LORA_ARGS="--lora /adapters/A1/adapter.gguf --lora-init-without-apply"');
    expect(engine.active()).toBeNull();
    expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(false);
  });

  it('restores the normal context when the job throws', async () => {
    const { sd, engine, coreEnv } = setup();
    await expect(
      engine.run(async () => {
        throw new Error('prefill failed');
      }),
    ).rejects.toThrow('prefill failed');
    expect(sd.verbs.slice(-2)).toEqual(['stop ot-llm-core', 'start ot-llm-core']);
    expect(coreEnv()).toMatch(/-c 524288 /);
    expect(engine.active()).toBeNull();
  });

  it('leaves core in long-context mode on shutdown; the next start restores it', async () => {
    const { sd, engine, coreEnv } = setup();
    const phases: LongContextPhase[] = [];
    await expect(
      engine.run(
        async () => {
          throw new Error('core is shutting down');
        },
        { onPhase: (p) => phases.push(p), skipRestore: () => true },
      ),
    ).rejects.toThrow('core is shutting down');
    expect(phases).toEqual(['starting', 'running']);
    expect(sd.verbs).toEqual(['stop ot-llm-core', 'start ot-llm-core']);
    expect(coreEnv()).toMatch(/-c 1441792 /);
    expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(true);

    // The next process: recover() puts the normal context back.
    const next = createLongContextEngine({ ...deps({ data_dir: dir }), supervisor: setup().supervisor });
    expect(await next.recover()).toBe(true);
    expect(coreEnv()).toMatch(/-c 524288 /);
    expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(false);
  });

  it('falls back to the normal context when core does not come up with the long one', async () => {
    const { sd, engine, coreEnv } = setup();
    sd.failNext.add('start ot-llm-core.service');
    let ran = false;
    const err = await engine
      .run(async () => {
        ran = true;
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LongContextError);
    expect((err as LongContextError).code).toBe('start_failed');
    expect((err as Error).message).toMatch(/did not start with a 1441792-token context/);
    expect(ran).toBe(false);
    expect(coreEnv()).toMatch(/-c 524288 /);
    expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(false);
  });

  it('is refused by admission control when the extra KV cache does not fit', async () => {
    const { sd, engine } = setup({}, { memoryBudgetBytes: 75e9 });
    sd.state.set('ot-llm-embed.service', 'active');
    const err = await engine.run(async () => 1).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LongContextError);
    expect((err as Error).message).toMatch(/GTT|budget|admit/i);
    // The normal core (67.7 GB + embeddings) still fits and is back.
    expect(sd.state.get('ot-llm-core.service')).toBe('active');
    expect(GTT_BUDGET_BYTES).toBeGreaterThan(67.7e9 + 1.5e9 + extraKvBytes(1_441_792));
    expect(new AdmissionError('ot-llm-core', 1, 1, 1)).toBeInstanceOf(Error);
  });

  it('runs one job at a time and only on the llama.cpp profiles', async () => {
    const { engine } = setup();
    let release!: () => void;
    const first = engine.run(() => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, 20));
    await expect(engine.run(async () => 1)).rejects.toMatchObject({ code: 'busy' });
    release();
    await first;

    const turbo = setup({ profile: 'turbo' }).engine;
    expect(turbo.available()).toEqual({
      ok: false,
      reason: 'long-context jobs need the standard or lean engine profile (the turbo profile runs Gufo)',
    });
    await expect(turbo.run(async () => 1)).rejects.toMatchObject({ code: 'unavailable' });
    expect(setup({ profile: 'lean' }).engine.available()).toEqual({ ok: true });
  });

  it('recovers a core left in long-context mode by a previous process', async () => {
    mkdirSync(join(dir, 'engines'), { recursive: true });
    writeFileSync(join(dir, 'engines', 'long-context.json'), '{"since":1,"ctx_total":1441792}\n');
    const sup = createFakeSupervisor();
    const engine = createLongContextEngine({ ...deps({ data_dir: dir }), supervisor: sup });
    expect(await engine.recover()).toBe(true);
    expect(sup.calls).toEqual([
      { op: 'stop', unit: 'ot-llm-core' },
      { op: 'start', unit: 'ot-llm-core' },
    ]);
    expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(false);
    expect(await engine.recover()).toBe(false);
    expect(sup.calls).toHaveLength(2);
  });

  it('N-CR-4: recover() removes stale marker without starting core on turbo/max profiles', async () => {
    mkdirSync(join(dir, 'engines'), { recursive: true });
    writeFileSync(join(dir, 'engines', 'long-context.json'), '{"since":1,"ctx_total":1441792}\n');
    const sup = createFakeSupervisor();
    const engine = createLongContextEngine({
      ...deps({ data_dir: dir, profile: 'turbo' }),
      supervisor: { ...sup, profile: () => 'turbo' },
    });
    expect(await engine.recover()).toBe(false);
    expect(sup.calls).toEqual([]);
    expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(false);
    expect(engine.active()).toBeNull();
    expect(engine.markerPending?.()).toBe(false);
  });

  it('N-CR-4: failed restore clears active() while keeping markerPending() so profile switches are not locked out', async () => {
    const { sd, engine } = setup();
    const out = await engine.run(async () => {
      // Fail the restore start once the job body runs.
      sd.failNext.add('start ot-llm-core.service');
      return 'done';
    });
    expect(out).toBe('done');
    expect(engine.active()).toBeNull();
    expect(engine.markerPending?.()).toBe(true);
    expect(existsSync(join(dir, 'engines', 'long-context.json'))).toBe(true);
    // Subsequent recover() succeeds and clears the marker.
    expect(await engine.recover()).toBe(true);
    expect(engine.markerPending?.()).toBe(false);
    expect(engine.active()).toBeNull();
  });

  it('N-CR-4: run() honors AbortSignal during slow core startup', async () => {
    const sd = fakeSystemd();
    const d = deps({ data_dir: dir });
    const loading: EngineProbe = { health: async () => ({ status: 'loading', checked_at: 0 }) };
    const supervisor = createSupervisorControl({
      ...d,
      run: sd.run,
      probes: { 'ot-llm-core': loading },
      manifest: () => null,
      healthPollMs: 5,
      healthTimeoutMs: 60_000,
    });
    const engine = createLongContextEngine({ ...d, supervisor });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    await expect(engine.run(async () => 1, { signal: ac.signal, skipRestore: () => true })).rejects.toMatchObject({
      code: 'start_failed',
    });
    expect(engine.active()).toBeNull();
  });
});
