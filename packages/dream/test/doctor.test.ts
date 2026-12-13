import { afterEach, describe, expect, it } from 'vitest';
import { type Harness, harness, MIN } from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe('unattended Dream smoke tests', () => {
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
