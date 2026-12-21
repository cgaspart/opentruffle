import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAY, type Harness, HOUR, harness, MIN, seedHistory, T0 } from './helpers.js';

let h: Harness;
const start = Date.UTC(2026, 11, 9, 1);
afterEach(async () => {
  await h?.close();
});

async function idleWindow() {
  h.clock.advance(46 * MIN);
  await h.dream.orchestrator.tick();
  await h.dream.whenIdle();
}

describe('opt-in hardware verification during an existing Dream window', () => {
  it('runs the synthetic doctor once per skipped window without crediting it as personal training', async () => {
    h = harness({ start, verifySkippedNights: true });
    const run = vi.spyOn(h.trainer, 'doctor');
    for (let n = 1; n <= 3; n++) {
      await idleWindow();
      await h.dream.orchestrator.tick();
      expect(run).toHaveBeenCalledTimes(n);
      expect(run.mock.calls.at(-1)?.[0]).toMatchObject({ steps: 5, maxSeqLen: 8192 });
      expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
      expect(h.dream.registry.loaded()).toEqual([]);
      expect(h.dream.store.dreams()[0]?.status).toBe('skipped');
      expect(h.dream.store.trainedDreams(7)).toHaveLength(0);
      h.clock.advance(DAY - 46 * MIN);
    }
    expect(h.dream.store.dreams()).toHaveLength(3);
    expect(h.dream.store.adapters()).toHaveLength(0);
    expect(h.logs.filter((l) => l.msg === 'dream: scheduled smoke test finished' && l.ok === true)).toHaveLength(3);
  });

  it('leaves engine availability unchanged by default', async () => {
    h = harness({ start });
    await idleWindow();
    expect(h.dream.store.dreams()[0]?.status).toBe('skipped');
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('does not run the diagnostic on a manual skip, including inside the night window', async () => {
    h = harness({ start, verifySkippedNights: true });
    h.clock.advance(HOUR);
    await h.dream.runNow();
    await h.dream.whenIdle();
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('respects the review setting and a previous attempt recorded before a restart', async () => {
    h = harness({ start, verifySkippedNights: true, dream: { review_before: true } });
    await idleWindow();
    expect(h.supervisor.calls).toHaveLength(0);
    h.settings.set('dream', { ...h.settings.get('dream'), review_before: false });
    h.clock.advance(DAY - 46 * MIN);
    h.dream.store.setState('verification.last_night', '2026-12-10', h.clock.now());
    await idleWindow();
    expect(h.dream.store.dreams()).toHaveLength(2);
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('leaves a recovery reserve in the window even when the normal minimum training time is shorter', async () => {
    h = harness({
      start: start + 4 * HOUR + MIN,
      verifySkippedNights: true,
      tuning: { minTrainingMs: MIN, postTrainerReserveMs: 35 * MIN },
    });
    h.clock.advance(74 * MIN); // 06:15 UTC, 45 minutes left.
    await h.dream.orchestrator.tick();
    await h.dream.whenIdle();
    expect(h.dream.store.dreams()[0]?.status).toBe('skipped');
    expect(h.supervisor.calls).toHaveLength(0);
  });

  it('prioritises real training when the lessons and held-out items are sufficient', async () => {
    h = harness({ start, verifySkippedNights: true });
    seedHistory(h, { before: T0 });
    const run = vi.spyOn(h.trainer, 'doctor');
    await idleWindow();
    expect(h.dream.store.dreams()[0]?.status).toBe('promoted');
    expect(run).not.toHaveBeenCalled();
  });

  it('records failed verification independently and keeps the configured training mode', async () => {
    h = harness({ start, verifySkippedNights: true });
    h.trainer.doctorResult = { ok: false, served: false, failCheck: 'targets' };
    await idleWindow();
    expect(h.dream.store.dreams()[0]?.status).toBe('skipped');
    expect(h.dream.status().mode).toBe('weights');
    expect(h.logs).toContainEqual(expect.objectContaining({ msg: 'dream: scheduled smoke test finished', ok: false }));
    expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
  });

  it.each(['activity', 'wake', 'deadline'] as const)(
    'restores the engines on %s even with ongoing progress',
    async (stop) => {
      h = harness({ start, verifySkippedNights: true });
      const run = vi.spyOn(h.trainer, 'doctor').mockImplementation(async (_opts, signal, progress) => {
        expect(h.supervisor.running.size).toBe(0);
        expect(h.dream.orchestrator.busy()).toBe(true);
        expect(h.dream.status().back_by).toBe(h.clock.now() + 45 * MIN);
        await expect(h.dream.doctor()).rejects.toThrow(/dream/);
        h.clock.advance(30 * MIN);
        progress({ type: 'progress', phase: 'training', pct: 60 });
        if (stop === 'deadline') h.clock.advance(15 * MIN);
        else if (stop === 'wake') void h.dream.wake();
        else h.dream.noteActivity('user_message');
        return { code: signal.aborted ? 143 : 1 };
      });
      await idleWindow();
      expect(run.mock.calls[0]?.[1].aborted).toBe(true);
      expect(h.dream.status().mode).toBe('weights');
      expect(h.dream.store.dreams()[0]?.status).toBe('skipped');
      expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
      expect(h.clock.pendingTimers()).toBe(0);
    },
  );
});
