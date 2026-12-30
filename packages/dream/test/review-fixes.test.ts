import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  adapterGguf,
  CURSOR,
  classifyCorrection,
  DreamConflictError,
  exportExtras,
  exportLessons,
  generateLessons,
  MAX_DATAGEN_ATTEMPTS,
  tools,
} from '../src/index.js';
import {
  addFeedbackChange,
  addLesson,
  addMoment,
  addNode,
  type Harness,
  HOUR,
  harness,
  isDatagen,
  MIN,
  noonOf,
  seedHistory,
  T0,
} from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

const newDream = (h: Harness, night = '2026-12-08') =>
  h.dream.store.insertDream({ id: `d-${night}`, night, status: 'generating', duration: 'regular', at: h.clock.now() });

async function runNight(h: Harness): Promise<void> {
  await h.dream.runNow();
  await h.dream.whenIdle();
}

const night = (h: Harness) => h.dream.store.dreams()[0];

describe('datagen consumes only what it processed', () => {
  it('leaves moments over the nightly cap for the next night, oldest first', async () => {
    h = harness({ tuning: { maxMomentsPerNight: 1 } });
    const c1 = addFeedbackChange(h, addMoment(h, { at: T0 - 3 * HOUR }));
    const c2 = addFeedbackChange(h, addMoment(h, { at: T0 - 2 * HOUR }));
    const first = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    expect(first.moments).toBe(1);
    expect(first.deferred).toBe(1);
    expect(first.changesConsumed).toBe(1);
    expect(h.memory.changes.find((c) => c.id === c1.id)?.dreamed_in).toBe('d-2026-12-08');
    expect(h.memory.changes.find((c) => c.id === c2.id)?.dreamed_in).toBeNull();

    const second = await generateLessons(h.dream.ctx, newDream(h, '2026-12-09'), { until: T0 });
    expect(second.lessons).toHaveLength(1);
    expect(second.lessons[0]?.insight_change_id).toBe(c2.id);
    expect(h.memory.changes.find((c) => c.id === c2.id)?.dreamed_in).toBe('d-2026-12-09');
  });

  it('keeps changes and mined rows of a failed batch for later; drops them after repeated failures', async () => {
    h = harness();
    const m = addMoment(h, { at: T0 - 2 * HOUR });
    const c = addFeedbackChange(h, m);
    const later = addMoment(h, { at: T0 - HOUR, assistant: 'Dear Sir or Madam, I am writing to inform you...' });
    const edit = addNode(h, {
      role: 'user',
      content: 'hey, quick note: running late',
      data: { edited_from_node_id: later.nodeId },
      created_at: T0 - HOUR + MIN,
    });
    h.chat.on(isDatagen, () => {
      throw new Error('slot busy');
    });
    for (let i = 1; i < MAX_DATAGEN_ATTEMPTS; i++) {
      const r = await generateLessons(h.dream.ctx, newDream(h, `2026-12-0${i}`), { until: T0 });
      expect(r.moments).toBe(2);
      expect(r.changesConsumed).toBe(0);
      expect(r.deferred).toBe(2);
      expect(h.memory.changes.find((x) => x.id === c.id)?.dreamed_in).toBeNull();
      expect(h.dream.store.getState(CURSOR.draftEdit, 0)).toBeLessThan(edit);
    }
    // The last allowed attempt fails too: the moments are given up on and consumed.
    const r = await generateLessons(h.dream.ctx, newDream(h, '2026-12-07'), { until: T0 });
    expect(r.changesConsumed).toBe(1);
    expect(h.dream.store.getState(CURSOR.draftEdit, 0)).toBe(edit);
    expect(h.logs.some((l) => l.msg === 'dream: datagen kept failing on a moment; it is dropped')).toBe(true);
  });

  it('a mined cursor stops before the first row still outstanding', async () => {
    h = harness({ tuning: { datagenBatch: 1 } });
    const edits: number[] = [];
    for (let i = 0; i < 3; i++) {
      const m = addMoment(h, { at: T0 - (3 - i) * HOUR, assistant: `Dear Sir or Madam (${i}), I am writing...` });
      edits.push(
        addNode(h, {
          role: 'user',
          content: `hey, quick note ${i}`,
          data: { edited_from_node_id: m.nodeId },
          created_at: T0 - (3 - i) * HOUR + MIN,
        }),
      );
    }
    let n = 0;
    h.chat.on(isDatagen, () => {
      n++;
      if (n === 2) throw new Error('slot busy');
      return { json: { lessons: [] } };
    });
    await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    // Row 0 processed, row 1 failed, row 2 processed: the cursor stays just after row 0.
    expect(h.dream.store.getState(CURSOR.draftEdit, 0)).toBe(edits[0]);
  });

  it('consumes changes whose moment cannot be rebuilt or that have no moment', async () => {
    h = harness();
    const m = addMoment(h, { at: T0 - HOUR });
    const c = addFeedbackChange(h, m);
    h.agent.broken.add(m.runId);
    h.memory.changes.push({ ...c, id: 'chg-orphan', cause_node_ids: [999_999] });
    const r = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    expect(r.changesConsumed).toBe(2);
  });
});

describe('corrections and disputed claims', () => {
  it('classifies user turns that correct or dispute the assistant', () => {
    expect(classifyCorrection('No, I meant next Tuesday, not this one.')).toBe('correction');
    expect(classifyCorrection('Actually it should go to Anna, not Bob.')).toBe('correction');
    expect(classifyCorrection("I didn't ask for a summary")).toBe('correction');
    expect(classifyCorrection("Where did you get that? That's not true.")).toBe('dispute');
    expect(classifyCorrection('That restaurant does not exist')).toBe('dispute');
    expect(classifyCorrection('no')).toBeNull();
    expect(classifyCorrection('thanks, that works!')).toBeNull();
    expect(classifyCorrection('Can you also add milk?')).toBeNull();
  });

  it('mines corrections and ungrounded claims the user disputed', async () => {
    h = harness();
    const at = T0 - 3 * HOUR;
    const a = addMoment(h, { at, user: 'book the dentist for tuesday', assistant: 'Booked for this Tuesday at 10.' });
    const corr = addNode(h, { content: 'No, I meant next Tuesday, not this one.', created_at: at + MIN });
    const b = addMoment(h, {
      at: at + HOUR,
      user: 'when does the bakery open',
      assistant: 'The bakery on Elm Street opens at 6am every day.',
    });
    const disp = addNode(h, { content: "Where did you get that? That's not true.", created_at: at + HOUR + MIN });
    addMoment(h, { at: at + 2 * HOUR, user: 'thanks, that works!' });

    const r = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    const bySource = Object.fromEntries(r.lessons.map((l) => [l.source, l]));
    expect(bySource.correction?.moment_node_id).toBe(a.nodeId);
    expect(bySource.correction?.source_ref).toBe(String(corr));
    expect(bySource.disputed_claim?.moment_node_id).toBe(b.nodeId);
    expect(bySource.disputed_claim?.source_ref).toBe(String(disp));
    expect(r.lessons).toHaveLength(2);
    const datagen = h.chat.calls.find(isDatagen);
    expect(datagen?.user).toMatch(/disputed a claim the assistant made without a tool result/);
    expect(datagen?.user).toMatch(/The user replied: No, I meant next Tuesday/);
    expect(h.dream.store.getState(CURSOR.correction, 0)).toBeGreaterThan(disp);

    // A second pass does not mine them again.
    const again = await generateLessons(h.dream.ctx, newDream(h, '2026-12-09'), { until: T0 });
    expect(again.moments).toBe(0);
  });

  it('a claim backed by a tool result is a correction, not a disputed claim', async () => {
    h = harness();
    const at = T0 - HOUR;
    const m = addMoment(h, { at, user: 'is the shop open', assistant: 'Yes, it opens at 9 according to its site.' });
    addNode(h, {
      role: 'tool',
      kind: 'tool_result',
      run_id: m.runId,
      content: '{"hours":"9-17"}',
      created_at: at - 10,
    });
    addNode(h, { content: "That's not true, it's closed today.", created_at: at + MIN });
    const r = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    expect(r.lessons.map((l) => l.source)).toEqual(['correction']);
  });

  it("uses the assistant's corrected answer as the gold item of a held-out correction", async () => {
    h = harness();
    const day = noonOf('heldout');
    const m = addMoment(h, { at: day - HOUR, assistant: 'Booked for this Tuesday at 10.' });
    const corr = addNode(h, { content: 'No, I meant next Tuesday.', created_at: day - HOUR + MIN });
    addMoment(h, { at: day - HOUR + 2 * MIN, user: 'ok', assistant: 'Moved it to next Tuesday at 10.' });
    const l = addLesson(h, m, { split: 'heldout', source: 'correction' });
    h.db.prepare('UPDATE lessons SET source_ref = ? WHERE id = ?').run(String(corr), l.id);
    const lesson = h.dream.store.lesson(l.id);
    if (!lesson) throw new Error('lesson missing');
    const extras = await exportExtras(h.dream.ctx, [lesson], { night: '2026-12-08', until: T0, lessonRecords: 1 });
    const gold = extras.personalization.find((p) => p.type === 'personalization' && p.kind === 'gold');
    expect(gold).toMatchObject({ target: 'Moved it to next Tuesday at 10.' });
    expect(extras.personalizationItems.gold_ppl).toBe(1);
  });
});

describe('the day-hash split holds for applies_to and anchors', () => {
  it('never distils on held-out-day moments', async () => {
    h = harness();
    const m = addMoment(h, { at: noonOf('train') - HOUR });
    const trainOther = addMoment(h, { at: noonOf('train') - 2 * HOUR });
    const heldOther = addMoment(h, { at: noonOf('heldout') - HOUR });
    const l = addLesson(h, m, { appliesTo: [trainOther.nodeId, heldOther.nodeId] });
    const out = await exportLessons(h.dream.ctx, [l]);
    expect(out.records.map((r) => r.id)).toEqual([`lesson:${l.id}:${m.nodeId}`, `lesson:${l.id}:${trainOther.nodeId}`]);

    const extras = await exportExtras(h.dream.ctx, [l], { night: '2026-12-08', until: T0, lessonRecords: 2 });
    expect(extras.anchors.map((a) => a.id)).not.toContain(`user:${heldOther.runId}:0`);
  });

  it('datagen drops held-out-day moments from the applies_to of train lessons', async () => {
    h = harness();
    const m = addMoment(h, { at: noonOf('train') - HOUR });
    addFeedbackChange(h, m);
    const trainOther = addMoment(h, { at: noonOf('train') - 3 * HOUR });
    const heldOther = addMoment(h, { at: noonOf('heldout') - HOUR });
    h.chat.on(isDatagen, () => ({
      json: {
        lessons: [
          {
            moment_node_id: m.nodeId,
            category: 'preference',
            text: 'When the user asks for a plan, keep it to three short steps.',
            applies_to: [heldOther.nodeId, trainOther.nodeId],
          },
        ],
      },
    }));
    const r = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    expect(r.lessons[0]?.applies_to).toEqual([trainOther.nodeId]);
  });
});

describe('consolidation nights', () => {
  it('a failed consolidation frees only the lessons that were pending before it', async () => {
    h = harness();
    const seeded = seedHistory(h);
    await runNight(h);
    const first = night(h);
    expect(first?.status).toBe('promoted');

    h.clock.set(Date.UTC(2027, 0, 3, 12));
    seedHistory(h, { lessons: 4 });
    h.trainer.outcome = 'fail';
    await runNight(h);
    const cons = night(h);
    expect(cons?.status).toBe('failed');
    expect(h.dream.store.countPending()).toBe(4);
    for (const l of seeded.lessons) expect(h.dream.store.lesson(l.id)?.trained_in).toBe(first?.id);
    expect(h.dream.store.trainedLessons(cons?.id as string)).toHaveLength(0);
  });

  it('a promoted consolidation leaves earlier nights their lessons', async () => {
    h = harness();
    const seeded = seedHistory(h);
    await runNight(h);
    const first = night(h);

    h.clock.set(Date.UTC(2027, 0, 3, 12));
    seedHistory(h, { lessons: 4 });
    await runNight(h);
    const cons = night(h);
    expect(cons?.consolidation).toBe(true);
    expect(cons?.status).toBe('promoted');
    expect(cons?.lessons_count).toBe(10);
    expect(h.dream.store.trainedLessons(cons?.id as string)).toHaveLength(10);
    expect(
      h.dream.store
        .lessonsOfDream(first?.id as string)
        .map((l) => l.id)
        .sort(),
    ).toEqual(seeded.lessons.map((l) => l.id).sort());
    for (const l of seeded.lessons) expect(h.dream.store.lesson(l.id)?.trained_in).toBe(first?.id);
    expect(h.dream.store.countPending()).toBe(0);
  });

  it('does not train on lessons still waiting for review', async () => {
    h = harness();
    seedHistory(h);
    await runNight(h);
    h.settings.set('dream', { ...h.settings.get('dream'), review_before: true });

    // 2 Jan: fresh lessons wait for review.
    h.clock.set(Date.UTC(2027, 0, 2, 12));
    for (let i = 0; i < 4; i++)
      addFeedbackChange(h, addMoment(h, { at: noonOf('train', h.clock.now()) - (i + 1) * HOUR }));
    seedHistory(h, { lessons: 0 });
    await runNight(h);
    const jan2 = h.dream.store.dreamByNight('2027-01-02');
    expect(jan2?.status).toBe('awaiting_review');

    // 3 Jan: 2 Jan trains (a consolidation), 3 Jan's fresh lessons wait.
    h.clock.set(Date.UTC(2027, 0, 3, 12));
    for (let i = 0; i < 3; i++) addFeedbackChange(h, addMoment(h, { at: h.clock.now() - (i + 1) * 20 * MIN }));
    await runNight(h);
    const jan3 = h.dream.store.dreamByNight('2027-01-03');
    expect(jan3?.status).toBe('awaiting_review');
    const trained = h.dream.store.dreamByNight('2027-01-02');
    expect(trained?.consolidation).toBe(true);
    const trainedIds = new Set(h.dream.store.trainedLessons(trained?.id as string).map((l) => l.id));
    const tonight = h.dream.store.lessonsOfDream(jan3?.id as string).filter((l) => l.dream_id === jan3?.id);
    expect(tonight.length).toBeGreaterThan(0);
    for (const l of tonight) {
      expect(trainedIds.has(l.id)).toBe(false);
      expect(l.trained_in).toBeNull();
    }
  });
});

describe('nights that cannot be judged', () => {
  it('skip before the engines stop when there are no held-out personalization items', async () => {
    h = harness();
    seedHistory(h, { authored: 0 });
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('skipped');
    expect(d?.error).toMatch(/no held-out personalization items/);
    expect(h.supervisor.calls).toHaveLength(0);
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.dream.store.countPending()).toBe(6);
  });

  it('skip when no metric has enough items to be judged', async () => {
    h = harness();
    seedHistory(h, { authored: 3 });
    await runNight(h);
    expect(night(h)?.status).toBe('skipped');
    expect(night(h)?.error).toMatch(/authorship_margin 3/);
    expect(h.dream.store.countPending()).toBe(6);
  });

  it('train on fewer held-out items only when the tuning lowers the pre-check (the demo stack does)', async () => {
    h = harness({ tuning: { minJudgeItems: 3 } });
    seedHistory(h, { authored: 3 });
    await runNight(h);
    expect(night(h)?.error ?? '').not.toMatch(/held-out personalization items/);
    expect(h.trainer.calls.length).toBeGreaterThan(0);
  });
});

describe('promotion and the core restart', () => {
  it('puts the registry back when the promote restart fails', async () => {
    h = harness();
    seedHistory(h);
    const restart = h.supervisor.restartCore.bind(h.supervisor);
    let n = 0;
    h.supervisor.restartCore = async (a) => {
      n++;
      if (n === 2) throw new Error('llama-server did not become healthy');
      return restart(a);
    };
    await runNight(h);
    const d = night(h);
    expect(d?.status).toBe('failed');
    expect(h.dream.registry.active()).toBeNull();
    expect(h.dream.store.adapter(d?.adapter_id as string)?.status).toBe('rejected');
    expect(h.dream.store.adapter(d?.adapter_id as string)?.promoted_at).toBeNull();
    // The core came back with the registry's set (no candidate).
    expect(h.dream.registry.loaded()).toEqual([]);
  });
});

describe('trainer watchdog', () => {
  it('stops a trainer that hangs past its deadline and restores the engines', async () => {
    h = harness({ outcome: 'hang' });
    seedHistory(h);
    await h.dream.runNow();
    await h.trainer.started();
    expect(h.supervisor.running.has('ot-llm-core')).toBe(false);
    await h.clock.advanceAsync(4 * HOUR);
    await h.dream.whenIdle();
    const d = night(h);
    expect(d?.status).toBe('failed');
    expect(d?.error).toMatch(/did not finish by its deadline/);
    expect(h.supervisor.running.has('ot-llm-core')).toBe(true);
    expect(h.supervisor.running.has('ot-llm-embed')).toBe(true);
    expect(h.dream.store.countPending()).toBe(6);
  });
});

describe('maintenance is exclusive with nights', () => {
  it('the smoke test holds off nights, run-now and adapter changes', async () => {
    h = harness({ start: Date.UTC(2026, 11, 9, 1, 0) });
    seedHistory(h, { before: T0 });
    let release: (v: { code: number }) => void = () => {};
    h.trainer.doctor = () => new Promise((r) => (release = r));
    const doctor = h.dream.doctor();
    expect(h.dream.orchestrator.busy()).toBe(true);
    await expect(h.dream.runNow()).rejects.toBeInstanceOf(DreamConflictError);
    await expect(h.dream.activate(null)).rejects.toThrow(/busy \(the smoke test\)/);
    await expect(h.dream.doctor()).rejects.toBeInstanceOf(DreamConflictError);
    h.clock.advance(46 * MIN);
    await h.dream.orchestrator.tick();
    expect(h.dream.store.dreams()).toHaveLength(0);
    release({ code: 1 });
    await doctor;
    expect(h.dream.orchestrator.busy()).toBe(false);
    await h.dream.orchestrator.tick();
    await h.dream.whenIdle();
    expect(night(h)?.night).toBe('2026-12-09');
  });

  it('an adapter change holds off the smoke test and nights', async () => {
    h = harness();
    let release: () => void = () => {};
    const op = h.dream.orchestrator.exclusive('rolling back', () => new Promise<void>((r) => (release = r)));
    await expect(h.dream.doctor()).rejects.toThrow(/busy \(rolling back\)/);
    await expect(h.dream.runNow()).rejects.toThrow(/busy \(rolling back\)/);
    release();
    await op;
    expect(h.dream.orchestrator.busyReason()).toBeNull();
  });
});

describe('the instant rollback survives a core restart outside Dream', () => {
  it('re-applies the registry scales when the core engine restarts', async () => {
    h = harness();
    for (const [id, status, at] of [
      ['b', 'active', T0 + 1],
      ['a', 'previous', T0],
    ] as const) {
      const gguf = adapterGguf(h.dream.ctx, id);
      mkdirSync(dirname(gguf), { recursive: true });
      writeFileSync(gguf, 'GGUF');
      h.dream.store.insertAdapter({
        id,
        dream_id: null,
        parent_id: null,
        base_model: 'Qwen/Qwen4-35B-A3B',
        rank: 16,
        path: dirname(gguf),
        status,
        created_at: T0,
      });
      h.dream.store.updateAdapter(id, { promoted_at: at });
    }
    await h.dream.registry.restartCore(h.dream.registry.coreSet());
    let since = 1;
    const status = h.supervisor.status.bind(h.supervisor);
    h.supervisor.status = async () => (await status()).map((s) => (s.unit === 'ot-llm-core' ? { ...s, since } : s));
    await h.dream.orchestrator.tick(); // first look at the core
    await h.dream.activate('a'); // instant: scales only
    expect(h.chat.scaleCalls).toHaveLength(1);
    await h.dream.orchestrator.tick();
    expect(h.chat.scaleCalls).toHaveLength(1); // nothing restarted

    // systemd restarted the core: it comes back with the launch env (old active b at scale 1).
    since = 2;
    await h.dream.orchestrator.tick();
    expect(h.chat.scaleCalls.at(-1)).toEqual([
      { id: 0, scale: 0 },
      { id: 1, scale: 1 },
    ]);
  });
});

describe('module wiring', () => {
  it('http() and tools() share the module createDream built for the database', async () => {
    h = harness();
    const deps = { db: h.db } as unknown as Parameters<typeof tools>[0];
    expect(tools(deps)).toBe(h.dream.toolProvider);
  });

  it("reads the supervisor's live profile at night start", async () => {
    let profile: 'standard' | 'max' = 'standard';
    h = harness({ supervisorProfile: () => profile });
    seedHistory(h);
    expect(h.dream.status().mode).toBe('weights');
    profile = 'max';
    expect(h.dream.status().mode).toBe('disabled_profile');
    await expect(h.dream.runNow()).rejects.toThrow(/Weight updates require/);
    profile = 'standard';
    await runNight(h);
    expect(night(h)?.status).toBe('promoted');
  });
});
