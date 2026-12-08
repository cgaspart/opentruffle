import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adapterGguf, DreamConflictError, DreamNotFoundError, runDoctor } from '../src/index.js';
import { type Harness, harness, T0 } from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

/** A promoted adapter on disk (status as given). */
function addAdapter(h: Harness, id: string, status: 'active' | 'previous' | 'retired' | 'rejected' | 'candidate') {
  const gguf = adapterGguf(h.dream.ctx, id);
  mkdirSync(dirname(gguf), { recursive: true });
  writeFileSync(gguf, 'GGUF');
  return h.dream.store.insertAdapter({
    id,
    dream_id: null,
    parent_id: null,
    base_model: 'Qwen/Qwen4-35B-A3B',
    rank: 16,
    path: dirname(gguf),
    status,
    created_at: T0,
  });
}

const promoted = (h: Harness, id: string, status: Parameters<typeof addAdapter>[2], at = T0) => {
  addAdapter(h, id, status);
  return h.dream.store.updateAdapter(id, { promoted_at: at });
};

async function loadCore(h: Harness) {
  await h.dream.registry.restartCore(h.dream.registry.coreSet());
  h.supervisor.calls.length = 0;
}

describe('rollback and reset', () => {
  it('rolls back to the previous adapter instantly by swapping scales', async () => {
    h = harness();
    promoted(h, 'b', 'active', T0 + 1);
    promoted(h, 'a', 'previous');
    await loadCore(h);
    expect(h.dream.registry.loaded()).toEqual(['b', 'a']);
    await h.dream.activate('a');
    expect(h.chat.scaleCalls).toEqual([
      [
        { id: 0, scale: 0 },
        { id: 1, scale: 1 },
      ],
    ]);
    expect(h.supervisor.calls).toHaveLength(0);
    expect(h.dream.registry.active()?.id).toBe('a');
    expect(h.dream.registry.previous()?.id).toBe('b');
  });

  it('rolls back to an older adapter with a core restart', async () => {
    h = harness();
    promoted(h, 'c', 'active', T0 + 2);
    promoted(h, 'b', 'previous', T0 + 1);
    promoted(h, 'a', 'retired');
    await loadCore(h);
    await h.dream.activate('a');
    expect(h.supervisor.calls).toEqual([
      {
        op: 'restartCore',
        adapters: { activePath: adapterGguf(h.dream.ctx, 'a'), previousPath: adapterGguf(h.dream.ctx, 'c') },
      },
    ]);
    expect(h.dream.store.adapter('a')?.status).toBe('active');
    expect(h.dream.store.adapter('c')?.status).toBe('previous');
    expect(h.dream.store.adapter('b')?.status).toBe('retired');
    expect(h.dream.registry.loaded()).toEqual(['a', 'c']);
  });

  it('puts the registry back when the restart fails', async () => {
    h = harness();
    promoted(h, 'c', 'active', T0 + 2);
    promoted(h, 'b', 'previous', T0 + 1);
    promoted(h, 'a', 'retired');
    h.supervisor.failNext('restartCore', new Error('no healthy core'));
    await expect(h.dream.activate('a')).rejects.toThrow('no healthy core');
    expect(h.dream.store.adapter('a')?.status).toBe('retired');
    expect(h.dream.store.adapter('b')?.status).toBe('previous');
    expect(h.dream.store.adapter('c')?.status).toBe('active');
  });

  it('resets to the base model: scales to zero now, then a restart without adapters', async () => {
    h = harness();
    promoted(h, 'b', 'active', T0 + 1);
    promoted(h, 'a', 'previous');
    await loadCore(h);
    await h.dream.activate(null);
    expect(h.chat.scaleCalls).toEqual([
      [
        { id: 0, scale: 0 },
        { id: 1, scale: 0 },
      ],
    ]);
    expect(h.supervisor.calls).toEqual([{ op: 'restartCore', adapters: {} }]);
    expect(h.dream.registry.active()).toBeNull();
    expect(h.dream.registry.previous()?.id).toBe('b');
    expect(h.dream.store.adapter('a')?.status).toBe('retired');
    // And back again to the adapter that was active.
    await h.dream.activate('b');
    expect(h.dream.registry.active()?.id).toBe('b');
  });

  it('refuses adapters that were never promoted, are missing, or have no GGUF', async () => {
    h = harness();
    addAdapter(h, 'cand', 'candidate');
    addAdapter(h, 'rej', 'rejected');
    promoted(h, 'gone', 'retired');
    rmSync(adapterGguf(h.dream.ctx, 'gone'));
    await expect(h.dream.activate('cand')).rejects.toBeInstanceOf(DreamConflictError);
    await expect(h.dream.activate('rej')).rejects.toBeInstanceOf(DreamConflictError);
    await expect(h.dream.activate('gone')).rejects.toThrow(/no GGUF on disk/);
    await expect(h.dream.activate('nope')).rejects.toBeInstanceOf(DreamNotFoundError);
  });

  it('reconciles the running engine with the registry at boot', async () => {
    h = harness();
    promoted(h, 'b', 'active', T0 + 1);
    promoted(h, 'a', 'previous');
    // The engine came back (crash restart) with stale scales: previous enabled.
    await h.supervisor.restartCore({
      activePath: adapterGguf(h.dream.ctx, 'a'),
      previousPath: adapterGguf(h.dream.ctx, 'b'),
    });
    h.supervisor.calls.length = 0;
    await h.dream.registry.reconcile();
    expect(h.dream.registry.loaded()).toEqual(['a', 'b']);
    expect(h.chat.scaleCalls).toEqual([
      [
        { id: 0, scale: 0 },
        { id: 1, scale: 1 },
      ],
    ]);
    // An engine without the active adapter is restarted with the right set.
    await h.supervisor.restartCore({ activePath: adapterGguf(h.dream.ctx, 'a') });
    h.supervisor.calls.length = 0;
    await h.dream.registry.reconcile();
    expect(h.supervisor.calls.map((c) => c.op)).toEqual(['restartCore']);
    expect(h.dream.registry.loaded()).toEqual(['b', 'a']);
  });
});

describe('smoke test (doctor)', () => {
  it('runs the serve check itself when the trainer could not, and enables weights', async () => {
    h = harness({ dream: { mode: 'insights_only', mode_reason: 'old failure' } });
    h.trainer.doctorResult = { ok: true, served: false };
    const out = await h.dream.doctor();
    expect(out.ok).toBe(true);
    expect(out.mode).toBe('weights');
    expect(out.serveCheck?.ok).toBe(true);
    // stop core+embed, restart with the doctor adapter as candidate, restore the normal set.
    const ops = h.supervisor.calls.map((c) => c.op);
    expect(ops).toEqual(['stop', 'stop', 'restartCore', 'restartCore', 'start']);
    const withDoctor = h.supervisor.calls[2];
    expect(withDoctor?.op === 'restartCore' && withDoctor.adapters.candidatePath).toMatch(
      /adapters\/doctor-\d+\/adapter\.gguf$/,
    );
    expect(h.supervisor.calls[3]).toEqual({ op: 'restartCore', adapters: {} });
    const chatCall = h.chat.calls.at(-1);
    expect(chatCall?.req.lora).toEqual([{ id: 0, scale: 1 }]);
    expect(h.settings.get('dream')).toMatchObject({ mode: 'weights', mode_reason: null });
    expect(h.dream.status().mode).toBe('weights');
  });

  it('trusts the trainer when it already served the adapter', async () => {
    h = harness();
    h.trainer.doctorResult = { ok: true, served: true };
    const out = await h.dream.doctor();
    expect(out.ok).toBe(true);
    expect(out.serveCheck).toBeNull();
    expect(h.supervisor.calls.map((c) => c.op)).toEqual(['stop', 'stop', 'restartCore', 'start']);
  });

  it('switches to insights-only with the reason when a check fails', async () => {
    h = harness();
    h.trainer.doctorResult = { ok: true, served: false, failCheck: 'targets' };
    const out = await h.dream.doctor();
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('smoke test failed: targets: no shared expert');
    expect(h.settings.get('dream')).toMatchObject({
      mode: 'insights_only',
      mode_reason: 'smoke test failed: targets: no shared expert',
    });
    expect(h.dream.status()).toMatchObject({ mode: 'insights_only' });
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
  });

  it('switches to insights-only when the core cannot serve the adapter', async () => {
    h = harness();
    h.chat.on(
      (c) => c.user === 'Reply with one short friendly sentence.',
      () => {
        throw new Error('lora id out of range');
      },
    );
    const out = await h.dream.doctor();
    expect(out.ok).toBe(false);
    expect(out.serveCheck).toEqual({ ok: false, detail: 'lora id out of range' });
    expect(out.reason).toBe('the core engine could not serve the adapter: lora id out of range');
  });

  it('reports a runner crash and a missing report', async () => {
    h = harness();
    const out = await runDoctor(h.dream.ctx, h.dream.registry, {
      doctor: async () => ({ code: 125 }),
    });
    expect(out.reason).toBe('the smoke test wrote no report (exit 125)');
    const crash = await runDoctor(h.dream.ctx, h.dream.registry, {
      doctor: async () => {
        throw new Error('podman: image not found');
      },
    });
    expect(crash.reason).toBe('smoke test error: podman: image not found');
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
  });
});
