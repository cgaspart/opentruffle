import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENGINES_STOPPED_KEY, type StoppedEnginesMarker } from '../src/index.js';
import { type Harness, harness, MIN, seedHistory, T0 } from './helpers.js';

let h: Harness;
afterEach(async () => {
  vi.unstubAllEnvs();
  await h?.close();
});

const marker = () => h.dream.store.getState<StoppedEnginesMarker | null>(ENGINES_STOPPED_KEY, null);

/** Boot recovery only waits on the fake supervisor. Drain its promises before checking the marker. */
async function boot() {
  h.dream.start();
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.dream.orchestrator.busy()).toBe(false);
}

describe('Dream engine recovery', () => {
  describe.each([
    { dev: true, updateUnit: undefined },
    { dev: false, updateUnit: 'user:opentruffle-local-update.service' },
  ])('supervised desktop with dev=$dev', ({ dev, updateUnit }) => {
    it.each([
      ['standard', 'ot-llm-core'],
      ['lean', 'ot-llm-core'],
      ['turbo', 'ot-gufo'],
      ['max', 'ot-gufo'],
    ] as const)('starts only the saved %s profile and embeddings', async (profile, chat) => {
      vi.stubEnv('OT_UPDATE_UNIT', updateUnit);
      h = harness({ profile, dream: { enabled: false } });
      h.dream.ctx.config.dev = dev;
      h.supervisor.running.clear();
      await boot();
      expect(h.supervisor.running).toEqual(new Set([chat, 'ot-llm-embed']));
      expect(h.supervisor.calls).toEqual([
        { op: 'start', unit: chat },
        { op: 'start', unit: 'ot-llm-embed' },
      ]);
      expect(marker()).toBeNull();
    });
  });

  it('leaves healthy desktop engines and externally managed engines alone', async () => {
    vi.stubEnv('OT_UPDATE_UNIT', 'user:opentruffle-local-update.service');
    h = harness();
    h.dream.ctx.config.dev = false;
    await boot();
    await h.dream.stop();
    h.supervisor.running.clear();
    h.dream.ctx.config.engines.supervisor = 'none';
    await boot();
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it.each([undefined, 'system:opentruffle-update.service'])(
    'leaves appliance startup alone with OT_UPDATE_UNIT=%s',
    async (unit) => {
      vi.stubEnv('OT_UPDATE_UNIT', unit);
      h = harness();
      h.dream.ctx.config.dev = false;
      h.supervisor.running.clear();
      await boot();
      expect(h.supervisor.calls).toHaveLength(0);
    },
  );

  it('fails the doctor if embeddings stay down, attempts rerank and retries on reboot', async () => {
    h = harness();
    h.supervisor.running.add('ot-llm-rerank');
    h.trainer.doctorResult = { ok: true, served: true };
    h.supervisor.failNext('start', new Error('embed timed out'));
    const result = await h.dream.doctor();
    expect(result.ok).toBe(false);
    expect(result.mode).toBe('insights_only');
    expect(result.reason).toContain('embed timed out');
    expect(h.settings.get('dream').mode_reason).toBe(result.reason);
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
    expect(h.supervisor.running.has('ot-llm-embed')).toBe(false);
    expect(h.supervisor.running.has('ot-llm-rerank')).toBe(true);
    expect(marker()).toMatchObject({ by: 'doctor', rerank: true });

    await boot();
    expect(h.supervisor.running.has('ot-llm-embed')).toBe(true);
    expect(marker()).toBeNull();
  });

  it('reports both a failed smoke check and a failure to restore the core', async () => {
    h = harness();
    h.trainer.doctorResult = { ok: false, served: false, failCheck: 'targets' };
    h.supervisor.failNext('restartCore', new Error('core unavailable'));
    const result = await h.dream.doctor();
    expect(result.reason).toContain('targets');
    expect(result.reason).toContain('core unavailable');
    expect(h.supervisor.running.has('ot-llm-embed')).toBe(true);
    expect(marker()).toMatchObject({ by: 'doctor', rerank: false });
  });

  it('remembers a stopped optional reranker when the doctor runs again before reboot', async () => {
    h = harness();
    h.supervisor.running.add('ot-llm-rerank');
    const start = h.supervisor.start;
    h.supervisor.start = async (unit) => {
      if (unit === 'ot-llm-rerank') throw new Error('rerank unavailable');
      await start(unit);
    };
    expect((await h.dream.doctor()).ok).toBe(false);
    expect(h.supervisor.running.has('ot-llm-rerank')).toBe(false);
    expect(marker()).toMatchObject({ by: 'doctor', rerank: true });
    h.supervisor.start = start;
    expect((await h.dream.doctor()).ok).toBe(true);
    expect(h.supervisor.running.has('ot-llm-rerank')).toBe(true);
    expect(marker()).toBeNull();
  });

  it('leaves untouched engines alone when stopping the core fails', async () => {
    h = harness();
    h.supervisor.running.add('ot-llm-rerank');
    h.supervisor.failNext('stop', new Error('core stuck'));
    seedHistory(h);
    await h.dream.runNow();
    await h.dream.whenIdle();
    expect(h.dream.store.dreams()[0]?.error).toBe('core stuck');
    expect(h.supervisor.calls).toEqual([
      { op: 'stop', unit: 'ot-llm-core' },
      { op: 'restartCore', adapters: {} },
    ]);
    expect(marker()).toBeNull();
  });

  it('does not promote with a missing reranker and unloads the candidate before recovery', async () => {
    h = harness();
    h.supervisor.running.add('ot-llm-rerank');
    const start = h.supervisor.start;
    h.supervisor.start = async (unit) => {
      if (unit === 'ot-llm-rerank') throw new Error('rerank unavailable');
      await start(unit);
    };
    seedHistory(h);
    await h.dream.runNow();
    await h.dream.whenIdle();
    expect(h.dream.store.dreams()[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('rerank unavailable'),
    });
    expect(h.dream.registry.active()).toBeNull();
    expect(h.dream.registry.loaded()).toEqual([]);
    expect(h.dream.store.countPending()).toBe(6);
    expect(marker()).toMatchObject({ by: 'dream', rerank: true });
    h.supervisor.start = start;
    await boot();
    expect(h.supervisor.running.has('ot-llm-rerank')).toBe(true);
    expect(marker()).toBeNull();
  });

  it.each(['fail', 'hang'] as const)('records every recovery error after a trainer %s', async (outcome) => {
    h = harness({ outcome });
    seedHistory(h);
    h.supervisor.failNext('restartCore', new Error('core failed'));
    h.supervisor.failNext('start', new Error('embed failed'));
    await h.dream.runNow();
    if (outcome === 'hang') {
      await h.trainer.started();
      await h.dream.wake();
    }
    await h.dream.whenIdle();
    const night = h.dream.store.dreams()[0];
    expect(night?.status).toBe(outcome === 'hang' ? 'aborted' : 'failed');
    expect(night?.error).toContain(outcome === 'hang' ? 'woken' : 'the trainer failed');
    expect(night?.error).toContain('core failed');
    expect(night?.error).toContain('embed failed');
    expect(marker()).toMatchObject({ by: 'dream', rerank: false });
    await boot();
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
    expect(marker()).toBeNull();
  });

  it('retains a boot recovery marker until every required engine is restored', async () => {
    h = harness();
    const prior = { by: 'doctor', rerank: false, at: T0 };
    h.dream.store.setState(ENGINES_STOPPED_KEY, prior, T0);
    h.supervisor.running.clear();
    h.supervisor.failNext('start', new Error('embedding model not ready'));
    await boot();
    expect(marker()).toMatchObject(prior);
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core']));
    await h.dream.stop();
    await boot();
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
    expect(marker()).toBeNull();
  });

  it('retries a failed embedding restore without rebooting, interrupting chat or starting another night', async () => {
    h = harness({ dream: { enabled: false } });
    h.trainer.doctorResult = { ok: true, served: true };
    h.supervisor.failNext('start', new Error('temporarily busy'));
    expect((await h.dream.doctor()).ok).toBe(false);
    const start = h.supervisor.calls.length;
    h.supervisor.failNext('start', new Error('still busy'));
    await h.dream.orchestrator.tick();
    expect(marker()).not.toBeNull();
    await h.dream.orchestrator.tick();
    expect(h.supervisor.calls.length - start).toBe(1);
    h.clock.advance(MIN);
    await h.dream.orchestrator.tick();
    expect(h.supervisor.calls.slice(start)).toEqual([
      { op: 'start', unit: 'ot-llm-embed' },
      { op: 'start', unit: 'ot-llm-embed' },
    ]);
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
    expect(marker()).toBeNull();
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.dream.store.dreams()).toHaveLength(0);
  });

  it('keeps GPU memory free after orphan cleanup fails and serialises recovery with manual operations', async () => {
    h = harness();
    h.dream.ctx.config.dev = true;
    h.dream.store.setState(ENGINES_STOPPED_KEY, { by: 'dream', rerank: false, at: T0 }, T0);
    h.supervisor.running.clear();
    h.trainer.stopOrphans = async () => {
      throw new Error('cannot confirm the old trainer stopped');
    };
    await boot();
    expect(h.supervisor.calls).toHaveLength(0);
    expect(marker()).not.toBeNull();
    await h.dream.stop();
    const cleanup = Promise.withResolvers<void>();
    h.trainer.stopOrphans = () => cleanup.promise;
    h.dream.start();
    await expect(h.dream.runNow()).rejects.toThrow(/busy/);
    expect(h.supervisor.calls).toHaveLength(0);
    cleanup.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    expect(marker()).toBeNull();
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
  });
});
