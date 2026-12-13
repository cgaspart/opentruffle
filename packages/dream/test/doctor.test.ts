import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, harness, MIN } from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe('unattended Dream smoke tests', () => {
  const train = { name: 'train', ok: true };
  const convert = { name: 'convert', ok: true };
  it.each([
    { problem: 'missing training', checks: [convert], reason: 'train' },
    { problem: 'missing conversion', checks: [train], reason: 'convert' },
    { problem: 'skipped training', checks: [{ ...train, status: 'skipped' }, convert], reason: 'train' },
    { problem: 'failed conversion', checks: [train, { ...convert, ok: false, status: 'failed' }], reason: 'convert' },
    {
      problem: 'contradictory serving evidence',
      checks: [train, convert, { name: 'llama_server', status: 'skipped', ok: false }],
      reason: 'llama_server',
    },
  ])('rejects a successful exit with $problem', async ({ checks, reason }) => {
    h = harness();
    h.trainer.doctor = async ({ workDir }) => {
      writeFileSync(join(workDir, 'doctor.json'), JSON.stringify({ ok: true, served: true, checks }));
      return { code: 0 };
    };
    const result = await h.dream.doctor();
    expect(result).toMatchObject({ ok: false, mode: 'insights_only', serveCheck: null });
    expect(result.reason).toContain(reason);
    expect(h.settings.get('dream').mode).toBe('insights_only');
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
  });

  it.each(['missing core', 'inactive core', 'missing list', 'wrong path', 'wrong ID'])(
    'rejects an unverified adapter before chat (%s)',
    async (problem) => {
      h = harness();
      const status = h.supervisor.status;
      h.supervisor.status = async () => {
        const engines = await status();
        const core = engines.find((s) => s.unit === 'ot-llm-core');
        const adapter = core?.adapters?.[0];
        if (!core || !adapter) return engines;
        if (problem === 'missing core') return [];
        if (problem === 'inactive core') core.state = 'inactive';
        if (problem === 'missing list') delete core.adapters;
        if (problem === 'wrong path') adapter.path = '/adapters/other/adapter.gguf';
        if (problem === 'wrong ID') adapter.id = 1;
        return engines;
      };
      const result = await h.dream.doctor();
      expect(result).toMatchObject({ ok: false, mode: 'insights_only', serveCheck: { ok: false } });
      expect(h.chat.calls).toHaveLength(0);
      expect(h.dream.registry.loaded()).toEqual([]);
      expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
    },
  );

  it('uses the correct ID alongside the active adapter when the trainer skips serving', async () => {
    h = harness();
    h.dream.store.insertAdapter({
      id: 'current',
      dream_id: null,
      parent_id: null,
      base_model: h.dream.ctx.baseModel,
      rank: 16,
      path: join(h.dream.ctx.paths.adapters, 'current'),
      status: 'active',
      created_at: h.clock.now(),
    });
    const result = await h.dream.doctor();
    expect(result.report?.checks).toContainEqual(expect.objectContaining({ name: 'llama_server', status: 'skipped' }));
    expect(result).toMatchObject({ ok: true, mode: 'weights', serveCheck: { ok: true } });
    expect(h.chat.calls[0]?.req.lora).toEqual([
      { id: 0, scale: 0 },
      { id: 1, scale: 1 },
    ]);
    expect(h.dream.registry.loaded()).toEqual(['current']);
  });

  it('keeps unmanaged engines online and declines the real trainer before checking the pack', async () => {
    h = harness({ requireEvalPack: true });
    h.dream.ctx.config.engines.supervisor = 'none';
    const result = await h.dream.doctor();
    expect(result).toMatchObject({ ok: false, mode: 'insights_only', report: null });
    expect(result.reason).toContain('stop and restart');
    expect(h.settings.get('dream').mode_reason).toBe(result.reason);
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('stops a stalled trainer, waits for its exit and restores chat and embeddings', async () => {
    h = harness();
    const pending = h.clock.pendingTimers();
    let aborted = false;
    h.trainer.doctor = async (_o, signal) => {
      h.clock.advance(46 * MIN);
      aborted = signal.aborted;
      expect(h.supervisor.running.has('ot-llm-core')).toBe(false);
      return { code: 143 };
    };
    const result = await h.dream.doctor();
    expect(aborted).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no progress.*45 minutes/);
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
    expect(h.clock.pendingTimers()).toBe(pending);
    expect(h.dream.orchestrator.busy()).toBe(false);
  });

  it('allows long custom runs while progress continues and disarms the timer on success', async () => {
    h = harness();
    const pending = h.clock.pendingTimers();
    const run = h.trainer.doctor;
    h.trainer.doctor = async (options, signal, onLine) => {
      h.clock.advance(40 * MIN);
      onLine({ type: 'progress', phase: 'training', pct: 50 });
      h.clock.advance(40 * MIN);
      return run(options, signal, onLine);
    };
    expect((await h.dream.doctor({ steps: 20 })).ok).toBe(true);
    expect(h.clock.pendingTimers()).toBe(pending);
  });

  it('cancels a stalled live adapter check and reloads the normal model', async () => {
    h = harness();
    h.chat.complete = async (_req, options) => {
      h.clock.advance(46 * MIN);
      options?.signal?.throwIfAborted();
      return { text: 'late answer', tool_calls: [], finish_reason: 'stop' };
    };
    const result = await h.dream.doctor();
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no progress.*45 minutes/);
    expect(h.dream.registry.loaded()).toEqual([]);
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
  });
});
