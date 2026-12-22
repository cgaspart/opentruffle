import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { adapterGguf, skippedSummary } from '../src/index.js';
import { addMoment, DAY, type Harness, HOUR, harness, MIN, seedHistory, T0 } from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const ops = (h: Harness) =>
  h.supervisor.calls.map((c) =>
    c.op === 'restartCore'
      ? `restartCore(${['activePath', 'previousPath', 'candidatePath']
          .map((k) => (c.adapters as Record<string, string | undefined>)[k])
          .map((p) => (p ? (/adapters\/([^/]+)\//.exec(p)?.[1] ?? p) : '-'))
          .join(',')})`
      : `${c.op}(${c.unit})`,
  );

async function runNight(h: Harness): Promise<void> {
  await h.dream.runNow();
  await h.dream.whenIdle();
}

/** The candidate and best requests of the first generation eval item (after call index `from`). */
function evalPair(h: Harness, from = 0) {
  const calls = h.chat.calls.slice(from).filter((c) => c.req.lora);
  const first = calls[0];
  return calls.filter((c) => c.user === first?.user && c.req.tools === first?.req.tools);
}

const night = (h: Harness) => h.dream.store.dreams()[0];

describe('a night that promotes', () => {
  it('exports, trains, evaluates, gates and activates the candidate', async () => {
    h = harness();
    const seeded = seedHistory(h);
    await runNight(h);

    const d = night(h);
    expect(d).toBeDefined();
    if (!d) return;
    expect(d.status).toBe('promoted');
    expect(d.night).toBe('2026-12-08');
    expect(d.error).toBeNull();
    expect(d.summary).toBe("I'll keep my answers short and get to the point faster.");
    expect(d.palette).toHaveLength(5);
    expect(d.evals?.decision).toBe('promote');
    expect(d.lessons_count).toBe(6);
    expect(d.ended_at).toBe(T0);

    const cand = h.dream.store.adapter(d.adapter_id as string);
    expect(cand?.status).toBe('active');
    expect(cand?.promoted_at).toBe(T0);
    expect(cand?.parent_id).toBeNull();
    expect(cand?.palette).toEqual(d.palette);
    expect(cand?.metrics?.gate?.decision).toBe('promote');
    expect(cand?.metrics?.steps).toBe(5);
    expect(existsSync(adapterGguf(h.dream.ctx, cand?.id as string))).toBe(true);

    // Engines: core + embed stop for training, core comes back with the candidate for the
    // generation evals, then with the promoted set.
    expect(ops(h)).toEqual([
      'stop(ot-llm-core)',
      'stop(ot-llm-embed)',
      `restartCore(-,-,${cand?.id})`,
      'start(ot-llm-embed)',
      `restartCore(${cand?.id},-,-)`,
    ]);
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
    expect(h.supervisor.running.has('ot-llm-embed')).toBe(true);

    // The trainer saw a first-night config (base model init) and the full dataset.
    expect(h.trainer.calls).toHaveLength(1);
    const cfg = h.trainer.calls[0]?.config;
    expect(cfg?.output_adapter_id).toBe(cand?.id);
    expect(cfg?.init_adapter_dir).toBeNull();
    expect(cfg?.teacher_adapter_dir).toBeNull();
    expect(cfg?.consolidation).toBe(false);
    expect(cfg?.evals.pack_dir).toBe('/evals');
    const dataset = (h.trainer.calls[0]?.dataset ?? []) as {
      type: string;
      kind?: string;
      source?: string;
      teacher_prompt?: unknown;
    }[];
    expect(dataset.filter((r) => r.type === 'lesson')).toHaveLength(6);
    expect(dataset.some((r) => r.type === 'personalization' && r.kind === 'authored')).toBe(true);
    expect(dataset.some((r) => r.type === 'anchor' && r.source === 'user_unchanged')).toBe(true);
    const lessonRec = dataset.find((r) => r.type === 'lesson');
    expect(JSON.stringify(lessonRec?.teacher_prompt)).toContain('<lesson>');
    // Plaintext training dataset is purged once the night reaches a terminal state.
    expect(existsSync(join(h.dataDir, 'dream', d.night, 'dataset.jsonl'))).toBe(false);

    // Lessons are consumed by this night.
    for (const l of seeded.lessons) expect(h.dream.store.lesson(l.id)?.trained_in).toBe(d.id);
    expect(h.dream.store.countPending()).toBe(0);

    // Generation evals compared the candidate and best with per-request LoRA scales.
    const evalCalls = h.chat.calls.filter((c) => c.req.lora);
    expect(evalCalls.length).toBe(2 * 250);
    expect(evalPair(h).map((c) => c.req.lora)).toEqual([[{ id: 0, scale: 1 }], [{ id: 0, scale: 0 }]]);
    const metrics = d.evals?.results.map((r) => r.metric) ?? [];
    expect(metrics).toContain('ifeval');
    expect(metrics).toContain('hermes_fc');
    expect(metrics).toContain('authorship_margin');

    // Status, events, push.
    const st = h.dream.status();
    expect(st.active_adapter_id).toBe(cand?.id);
    expect(st.current).toBeNull();
    expect(st.pending_lessons).toBe(0);
    const finished = h.events.filter((e) => e.type === 'dream.finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]?.payload).toMatchObject({ status: 'promoted', adapter_id: cand?.id });
    const phases = new Set(
      h.events.filter((e) => e.type === 'dream.progress').map((e) => (e.payload as { phase: string }).phase),
    );
    for (const p of ['generating', 'exporting', 'stopping_engines', 'training', 'evals_generation', 'gating']) {
      expect(phases).toContain(p);
    }
    expect(h.notifier.sent).toHaveLength(1);
    expect(h.notifier.sent[0]?.body).toContain("I'll keep my answers short");
  });

  it('continues from the active adapter the next night and keeps it as previous', async () => {
    h = harness();
    seedHistory(h);
    await runNight(h);
    const first = h.dream.registry.active();
    expect(first).not.toBeNull();

    h.clock.set(T0 + DAY);
    seedHistory(h, { lessons: 5 });
    await runNight(h);
    const d = night(h);
    expect(d?.night).toBe('2026-12-09');
    expect(d?.status).toBe('promoted');
    expect(d?.consolidation).toBe(false);
    const second = h.dream.registry.active();
    expect(second?.id).toBe(d?.adapter_id);
    expect(second?.parent_id).toBe(first?.id);
    expect(h.dream.registry.previous()?.id).toBe(first?.id);
    const cfg = h.trainer.calls[1]?.config;
    expect(cfg?.init_adapter_dir).toBe(`/adapters/${first?.id}`);
    expect(cfg?.teacher_adapter_dir).toBe(`/adapters/${first?.id}`);
    expect(cfg?.best_adapter_dir).toBe(`/adapters/${first?.id}`);
    // Evals ran with active, previous and candidate loaded (llama-server ids 0, 1, 2).
    expect(h.supervisor.calls.filter((c) => c.op === 'restartCore').at(-2)?.adapters).toEqual({
      activePath: adapterGguf(h.dream.ctx, first?.id as string),
      candidatePath: adapterGguf(h.dream.ctx, second?.id as string),
    });
    // Night 2 reuses Night 1's cached `best` generation eval outcomes and runs only the 250 candidate calls.
    const evalCall = evalPair(h, h.chat.calls.length - 250);
    expect(evalCall).toHaveLength(1);
    expect(evalCall[0]?.req.lora).toEqual([
      { id: 0, scale: 0 },
      { id: 1, scale: 1 },
    ]);
    // Second palette blends into the first.
    expect(d?.palette).not.toEqual(first?.palette);
  });

  it('runs a monthly consolidation from the base model on the first trained night of a month', async () => {
    h = harness();
    seedHistory(h);
    await runNight(h);
    const first = h.dream.registry.active();

    h.clock.set(Date.UTC(2027, 0, 3, 12));
    seedHistory(h, { lessons: 4 });
    await runNight(h);
    const d = night(h);
    expect(d?.night).toBe('2027-01-03');
    expect(d?.consolidation).toBe(true);
    const cfg = h.trainer.calls[1]?.config;
    expect(cfg?.consolidation).toBe(true);
    expect(cfg?.init_adapter_dir).toBeNull();
    expect(cfg?.teacher_adapter_dir).toBe(`/adapters/${first?.id}`);
    // The pool is every lint-clean lesson (capped), not only the pending ones.
    expect(h.trainer.calls[1]?.config && d?.lessons_count).toBe(10);
    const a = h.dream.store.adapter(d?.adapter_id as string);
    expect(a?.metrics?.consolidation).toBe(true);
  });
});

describe('a night that is rejected', () => {
  it('rejects a perplexity regression and keeps the active adapter', async () => {
    h = harness({ outcome: 'regress' });
    seedHistory(h);
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('rejected');
    expect(d?.error).toMatch(/wikitext_ppl regressed/);
    expect(d?.summary).toMatch(/didn't pass my checks/);
    expect(d?.evals?.decision).toBe('reject');
    const cand = h.dream.store.adapter(d?.adapter_id as string);
    expect(cand?.status).toBe('rejected');
    expect(cand?.promoted_at).toBeNull();
    expect(h.dream.registry.active()).toBeNull();
    // Kept on disk; the core comes back without it.
    expect(existsSync(adapterGguf(h.dream.ctx, cand?.id as string))).toBe(true);
    expect(ops(h).at(-1)).toBe('restartCore(-,-,-)');
    expect(h.dream.status().active_adapter_id).toBeNull();
    expect(h.notifier.sent).toHaveLength(1);
  });

  it('rejects when a metric is missing from evals.json', async () => {
    h = harness({ outcome: 'missing_metric' });
    seedHistory(h);
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('rejected');
    expect(d?.evals?.reasons.join('\n')).toMatch(/missing metric mmlu_pro/);
  });

  it('rejects when metrics.json was never written (incomplete adapter)', async () => {
    h = harness({ outcome: 'no_metrics' });
    seedHistory(h);
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('rejected');
    expect(d?.error).toBe('metrics.json is missing');
  });

  it('rejects a diverged candidate', async () => {
    h = harness({ outcome: 'diverged' });
    seedHistory(h);
    await runNight(h);
    expect(night(h)?.status).toBe('rejected');
    expect(night(h)?.evals?.reasons.join('\n')).toMatch(/wikitext_ppl/);
  });

  it('rejects when nothing personal improved', async () => {
    h = harness({ outcome: 'flat' });
    seedHistory(h);
    await runNight(h);
    expect(night(h)?.status).toBe('rejected');
    expect(night(h)?.error).toBe('no personalization metric improved beyond 2·SE');
  });

  it('rejects a generation regression measured with the candidate adapter (eval pack items)', async () => {
    h = harness();
    seedHistory(h);
    const dir = join(h.dataDir, 'evals', 'generation');
    mkdirSync(dir, { recursive: true });
    const items = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({
        kind: 'ifeval',
        id: `pack-${i}`,
        prompt: `Name a fruit (${i}).`,
        checks: [{ type: 'include', word: 'banana' }],
      }),
    );
    writeFileSync(join(dir, 'ifeval.jsonl'), `${items.join('\n')}\nnot json\n`);
    // The best configuration (base: every scale 0) follows the instruction; the candidate does not.
    h.chat.on(
      (c) => c.req.lora !== undefined && c.user.startsWith('Name a fruit'),
      (c) => (c.req.lora?.some((s) => s.scale === 1) ? 'An apple.' : 'A banana.'),
    );
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('rejected');
    const ifeval = d?.evals?.results.find((r) => r.metric === 'ifeval');
    expect(ifeval?.n).toBe(20);
    expect(ifeval?.best).toBe(100);
    expect(ifeval?.candidate).toBe(0);
    expect(ifeval?.regressed).toBe(true);
    expect(d?.error).toMatch(/^ifeval regressed/);
    expect(h.logs.some((l) => l.msg === 'dream: invalid generation eval item skipped')).toBe(true);
  });

  it('rejects when the engine does not load the candidate', async () => {
    h = harness();
    seedHistory(h);
    const status = h.supervisor.status.bind(h.supervisor);
    h.supervisor.status = async () =>
      (await status()).map((s) => (s.unit === 'ot-llm-core' ? { ...s, adapters: [] } : s));
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('rejected');
    expect(d?.error).toBe('the engine did not load the candidate adapter');
    expect(h.chat.calls.some((c) => c.req.lora)).toBe(false);
  });
});

describe('nights that do not train', () => {
  it('skips while still gathering lessons; they carry over', async () => {
    h = harness();
    seedHistory(h, { lessons: 2 });
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('skipped');
    expect(d?.summary).toBe(skippedSummary(2, 4, d?.scored_tokens ?? 0, h.dream.ctx.tuning.minScoredTokens));
    expect(d?.error).toMatch(/still gathering: 2\/4 lessons/);
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.supervisor.calls).toHaveLength(0);
    expect(h.dream.store.countPending()).toBe(2);
  });

  it('skips when too few tokens would be scored', async () => {
    h = harness({ tuning: { minScoredTokens: 1_000_000 } });
    seedHistory(h);
    await runNight(h);
    expect(night(h)?.status).toBe('skipped');
    expect(night(h)?.error).toMatch(/scored tokens/);
  });

  it('skips when the window has no room left to train', async () => {
    h = harness({ start: Date.UTC(2026, 11, 9, 6, 30), tuning: { postTrainerReserveMs: 20 * MIN } });
    seedHistory(h);
    await runNight(h);
    const d = night(h);
    expect(d?.night).toBe('2026-12-09');
    expect(d?.status).toBe('skipped');
    expect(d?.error).toBe('not enough time left in the dream window to train');
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.dream.store.countPending()).toBe(6);
  });

  it('does not run at all under the turbo and max profiles', async () => {
    for (const profile of ['turbo', 'max'] as const) {
      h = harness({ profile, start: Date.UTC(2026, 11, 9, 1, 0) });
      seedHistory(h, { before: T0 });
      expect(h.dream.status().mode).toBe('disabled_profile');
      await expect(h.dream.runNow()).rejects.toThrow(/standard profile/);
      h.clock.advance(46 * MIN);
      await h.dream.orchestrator.tick();
      expect(h.dream.orchestrator.busy()).toBe(false);
      expect(h.dream.store.dreams()).toHaveLength(0);
      expect(h.chat.calls).toHaveLength(0);
      expect(h.trainer.calls).toHaveLength(0);
      expect(h.supervisor.calls).toHaveLength(0);
      await h.close();
    }
  });
});

describe('failures', () => {
  it('a trainer crash fails the night, releases the lessons and restores the engines', async () => {
    h = harness({ outcome: 'fail' });
    const seeded = seedHistory(h);
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('failed');
    expect(d?.error).toBe('the trainer failed (exit 1): RuntimeError: HIP out of memory');
    expect(h.dream.store.adapter(d?.adapter_id as string)?.status).toBe('rejected');
    for (const l of seeded.lessons) expect(h.dream.store.lesson(l.id)?.trained_in).toBeNull();
    expect(h.dream.store.countPending()).toBe(6);
    expect(ops(h)).toEqual(['stop(ot-llm-core)', 'stop(ot-llm-embed)', 'restartCore(-,-,-)', 'start(ot-llm-embed)']);
    // The fatal line reached the UI.
    expect(
      h.events.some(
        (e) =>
          e.type === 'dream.progress' && (e.payload as { line?: string }).line === 'RuntimeError: HIP out of memory',
      ),
    ).toBe(true);
    expect(h.notifier.sent).toHaveLength(0);
  });

  it('a core restart failure after training fails the night and retries the restore', async () => {
    h = harness();
    seedHistory(h);
    h.supervisor.failNext('restartCore', new Error('llama-server did not become healthy'));
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('failed');
    expect(d?.error).toBe('llama-server did not become healthy');
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
    expect(h.dream.registry.active()).toBeNull();
  });

  it('a missing GGUF rejects without loading the candidate', async () => {
    h = harness();
    seedHistory(h);
    const run = h.trainer.run.bind(h.trainer);
    h.trainer.run = async (configPath, signal, onLine) => {
      const r = await run(configPath, signal, onLine);
      const id = h.trainer.calls.at(-1)?.config.output_adapter_id as string;
      const { rmSync } = await import('node:fs');
      rmSync(adapterGguf(h.dream.ctx, id));
      return r;
    };
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('rejected');
    expect(d?.error).toBe('the candidate has no GGUF adapter to serve');
    expect(ops(h)[2]).toBe('restartCore(-,-,-)');
  });
});

describe('wake and resume', () => {
  it('waking during training stops the trainer, restores the core and aborts; the night resumes later', async () => {
    h = harness({ outcome: 'hang', start: Date.UTC(2026, 11, 9, 1, 0) });
    const seeded = seedHistory(h, { before: T0 });
    await h.dream.orchestrator.tick();
    expect(h.dream.status().current).toBeNull(); // not idle yet: boot counts as activity

    h.clock.advance(46 * MIN);
    await h.dream.orchestrator.tick();
    await h.trainer.started();
    const st = h.dream.status();
    expect(st.current?.status).toBe('training');
    expect(st.current?.night).toBe('2026-12-09');
    expect(st.back_by).not.toBeNull();
    expect(h.supervisor.running.has('ot-llm-core')).toBe(false);

    // A wake over the local socket has no preceding chat message or API-key middleware.
    await h.dream.wake();
    expect(h.dream.status().idle_since).toBe(h.clock.now());
    const d = night(h);
    expect(d?.status).toBe('aborted');
    expect(d?.error).toBe('woken by the user');
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
    expect(h.supervisor.running.has('ot-llm-embed')).toBe(true);
    // Lessons and the candidate stay with the night for the resume.
    const candId = d?.adapter_id as string;
    expect(h.dream.store.adapter(candId)?.status).toBe('candidate');
    for (const l of seeded.lessons) expect(h.dream.store.lesson(l.id)?.trained_in).toBe(d?.id);
    expect(existsSync(join(h.dataDir, 'dream', '2026-12-09', 'checkpoint', 'step.json'))).toBe(true);

    // Still active: no restart.
    h.clock.advance(10 * MIN);
    await h.dream.orchestrator.tick();
    expect(h.dream.orchestrator.busy()).toBe(false);

    // Idle again: the same night resumes from its dataset, config and candidate.
    h.trainer.outcome = 'promote';
    h.clock.advance(40 * MIN);
    await h.dream.orchestrator.tick();
    await h.dream.whenIdle();
    const after = night(h);
    expect(after?.id).toBe(d?.id);
    expect(after?.status).toBe('promoted');
    expect(after?.adapter_id).toBe(candId);
    expect(h.trainer.calls).toHaveLength(2);
    expect(h.trainer.calls[1]?.configPath).toBe(h.trainer.calls[0]?.configPath);
    expect(h.dream.registry.active()?.id).toBe(candId);
    // No second datagen/export pass.
    expect(h.dream.store.adapters()).toHaveLength(1);
  });

  it('wake is a no-op when nothing runs', async () => {
    h = harness();
    await h.dream.wake();
    expect(h.dream.store.dreams()).toHaveLength(0);
  });

  it('shutdown aborts the night the same way', async () => {
    h = harness({ outcome: 'hang' });
    seedHistory(h);
    await h.dream.runNow();
    await h.trainer.started();
    await h.dream.stop();
    expect(night(h)?.status).toBe('aborted');
    expect(night(h)?.error).toBe('stopped by a shutdown');
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
  });

  it('a night left in training by a crash is aborted at boot and the engines restored', async () => {
    h = harness({ outcome: 'hang' });
    seedHistory(h);
    await h.dream.runNow();
    await h.trainer.started();
    // Simulate a process crash: a fresh module on the same database and data dir.
    const db = h.db;
    const dataDir = h.dataDir;
    const h2 = harness({ db, dataDir, autoStart: true });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const d = h2.dream.store.dreams()[0];
    expect(d?.status).toBe('aborted');
    expect(d?.error).toBe('interrupted by a restart');
    expect(h2.supervisor.calls.map((c) => c.op)).toEqual(['restartCore', 'start']);
    await h2.close();
    await h.dream.wake();
  });

  it('a resumed night that then fails leaves no checkpoint behind', async () => {
    h = harness({ outcome: 'hang', start: Date.UTC(2026, 11, 9, 1, 0) });
    seedHistory(h, { before: T0 });
    h.clock.advance(46 * MIN);
    await h.dream.orchestrator.tick();
    await h.trainer.started();
    h.dream.noteActivity('user_message');
    await h.dream.wake();
    const dir = join(h.dataDir, 'dream', '2026-12-09');
    expect(existsSync(join(dir, 'checkpoint', 'step.json'))).toBe(true);

    // The resumed run crashes: the night is over, so its checkpoint (weights and optimizer state
    // trained on the lessons) goes with the dataset.
    h.trainer.outcome = 'fail';
    h.clock.advance(46 * MIN);
    await h.dream.orchestrator.tick();
    await h.dream.whenIdle();
    expect(night(h)?.status).toBe('failed');
    expect(existsSync(join(dir, 'dataset.jsonl'))).toBe(false);
    expect(existsSync(join(dir, 'checkpoint'))).toBe(false);
  });

  it('gives up resuming an aborted night after two attempts', async () => {
    h = harness({ outcome: 'hang', start: Date.UTC(2026, 11, 9, 1, 0) });
    seedHistory(h, { before: T0 });
    h.clock.advance(46 * MIN);
    for (let i = 0; i < 3; i++) {
      await h.dream.orchestrator.tick();
      await h.trainer.started();
      h.dream.noteActivity('pwa');
      await h.dream.wake();
      h.clock.advance(46 * MIN);
    }
    expect(h.trainer.calls).toHaveLength(3);
    await h.dream.orchestrator.tick();
    expect(h.dream.orchestrator.busy()).toBe(false);
    expect(h.trainer.calls).toHaveLength(3);
  });
});

describe('scheduling', () => {
  it('distinguishes a manual check from three subsequent idle windows and restores both engines each morning', async () => {
    h = harness({
      start: Date.UTC(2026, 11, 8, 19, 5),
      dream: { window: ['03:00', '08:00'] },
      autoStart: true,
    });
    h.settings.set('timezone', 'Asia/Manila');
    await new Promise((resolve) => setImmediate(resolve));
    await runNight(h); // 03:05 local, inside the window but explicitly started
    expect(night(h)?.status).toBe('skipped');
    for (const date of ['2026-12-10', '2026-12-11', '2026-12-12']) {
      seedHistory(h);
      await h.clock.advanceAsync(DAY);
      await h.dream.whenIdle();
      expect(night(h)).toMatchObject({ night: date, status: 'promoted' });
      expect(h.supervisor.running).toEqual(new Set(['ot-llm-core', 'ot-llm-embed']));
    }
    expect(h.trainer.calls).toHaveLength(3);
    expect(h.logs.filter((l) => l.msg === 'dream: night started').map((l) => l.trigger)).toEqual([
      'manual',
      'scheduled',
      'scheduled',
      'scheduled',
    ]);
  });

  it('starts only inside the window, when idle and enabled, once per night', async () => {
    h = harness({ start: Date.UTC(2026, 11, 8, 23, 0) });
    seedHistory(h, { before: T0 });
    h.clock.advance(HOUR);
    await h.dream.orchestrator.tick(); // 00:00: outside 01:00–07:00
    expect(h.dream.store.dreams()).toHaveLength(0);
    expect(h.dream.status().next_window_start).toBe(Date.UTC(2026, 11, 9, 1, 0));

    h.settings.set('dream', { ...h.settings.get('dream'), enabled: false });
    h.clock.advance(HOUR + MIN);
    await h.dream.orchestrator.tick();
    expect(h.dream.store.dreams()).toHaveLength(0);
    expect(h.dream.status().mode).toBe('disabled');

    h.settings.set('dream', { ...h.settings.get('dream'), enabled: true });
    await h.dream.orchestrator.tick();
    await h.dream.whenIdle();
    expect(night(h)?.night).toBe('2026-12-09');
    expect(night(h)?.status).toBe('promoted');

    h.clock.advance(2 * HOUR);
    await h.dream.orchestrator.tick();
    expect(h.dream.store.dreams()).toHaveLength(1);
  });

  it('runs from the tick timer once started', async () => {
    h = harness({ start: Date.UTC(2026, 11, 9, 0, 0), autoStart: true });
    seedHistory(h, { before: T0 });
    await new Promise((r) => setImmediate(r));
    await h.clock.advanceAsync(2 * HOUR);
    await h.dream.whenIdle();
    expect(night(h)?.status).toBe('promoted');
  });

  it('run-now refuses a second run of the same night and while running', async () => {
    h = harness({ outcome: 'hang' });
    seedHistory(h);
    await h.dream.runNow();
    await expect(h.dream.runNow()).rejects.toThrow(/already running/);
    await expect(h.dream.activate(null)).rejects.toThrow(/while a dream is running/);
    await h.trainer.started();
    h.trainer.outcome = 'promote';
    await h.dream.wake();
    await runNight(h);
    expect(night(h)?.status).toBe('promoted');
    await expect(h.dream.runNow()).rejects.toThrow(/already dreamed/);
  });

  it('rejects a candidate when the managed engine cannot confirm its adapter list', async () => {
    h = harness();
    seedHistory(h);
    const status = h.supervisor.status.bind(h.supervisor);
    h.supervisor.status = async () =>
      (await status()).map((s) => {
        const { adapters: _a, ...rest } = s;
        return rest;
      });
    await runNight(h);
    expect(night(h)?.status).toBe('rejected');
    expect(night(h)?.error).toBe('the engine did not load the candidate adapter');
    expect(h.dream.registry.active()).toBeNull();
  });

  it('ignores moments of Dream runs and the System thread', async () => {
    h = harness();
    addMoment(h, { at: T0 - HOUR, trigger: 'dream' });
    addMoment(h, { at: T0 - HOUR, thread: -2 });
    await runNight(h);
    expect(night(h)?.status).toBe('skipped');
    expect(h.agent.reconstructed).toHaveLength(0);
  });

  it('skips a Dream night without stopping engines when free disk space is below the floor', async () => {
    h = harness({ freeDiskBytes: () => 2 * 1024 ** 3 });
    seedHistory(h);
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('skipped');
    expect(d?.error).toContain('not enough free disk space');
    expect(d?.summary).toContain('2.0 GiB');
    expect(h.supervisor.calls).toEqual([]);
    expect(h.trainer.calls).toHaveLength(0);
  });

  it('fails dream doctor cleanly without stopping engines when free disk space is below the floor', async () => {
    h = harness({ freeDiskBytes: () => 1 * 1024 ** 3 });
    const out = await h.dream.doctor();
    expect(out.ok).toBe(false);
    expect(out.mode).toBe('insights_only');
    expect(out.reason).toContain('not enough free disk space');
    expect(h.supervisor.calls).toEqual([]);
  });
});
