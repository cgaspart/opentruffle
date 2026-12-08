import { afterEach, describe, expect, it } from 'vitest';
import { discoverMoments, generateLessons, renderMoment, splitForDay } from '../src/index.js';
import {
  addFeedbackChange,
  addMoment,
  addNode,
  DAY,
  dayOf,
  type Harness,
  HOUR,
  harness,
  isDatagen,
  MIN,
  momentIds,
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

describe('moment discovery', () => {
  it('finds the moment behind each undreamed insight change', async () => {
    h = harness();
    // Node ids follow time, as in the agent: each feedback comes right after its moment.
    const m1 = addMoment(h, { at: T0 - 3 * HOUR });
    const c1 = addFeedbackChange(h, m1);
    const m2 = addMoment(h, { at: T0 - 2 * HOUR });
    const c2 = addFeedbackChange(h, m2);
    h.memory.changes.push({ ...c2, id: 'chg-dreamed', dreamed_in: 'old' });
    const found = await discoverMoments(h.dream.ctx, T0);
    // Oldest first: a backlog over the nightly cap drains in order.
    expect(found.moments.map((m) => [m.nodeId, m.source, m.sourceRef])).toEqual([
      [m1.nodeId, 'insight_change', c1.id],
      [m2.nodeId, 'insight_change', c2.id],
    ]);
    expect(found.changes.map((c) => c.id)).toEqual([c1.id, c2.id]);
    const first = found.moments[0];
    expect(first?.why).toMatch(/A new insight about the user was written: "Prefers short plans/);
    expect(first?.after).toBe('Too long. Just give me three bullet points next time.');
    expect(first?.prompt.completion.content).toMatch(/^Sure! Here is a detailed plan/);
  });

  it('mines tool errors that were recovered from, rejected approvals and edited drafts', async () => {
    h = harness();
    const at = T0 - 2 * HOUR;
    // tool error then recovery: step 0 calls the tool, step 1 answers.
    const m = addMoment(h, { at, assistant: '' });
    h.db.prepare('UPDATE nodes SET kind = ? WHERE id = ?').run('tool_call', m.nodeId);
    h.db
      .prepare('UPDATE nodes SET data = ? WHERE id = ?')
      .run(JSON.stringify({ step: 0, tool_call_id: 'tc1', name: 'calendar_create' }), m.nodeId);
    const tr = addNode(h, {
      role: 'tool',
      kind: 'tool_result',
      run_id: m.runId,
      status: 'error',
      content: 'Error: missing field "start"',
      data: { tool_call_id: 'tc1', name: 'calendar_create', is_error: true },
      created_at: at + 1000,
    });
    const answer = addNode(h, {
      role: 'assistant',
      run_id: m.runId,
      content: 'Created the event for 3pm.',
      data: { step: 1 },
      created_at: at + 2000,
    });
    h.db
      .prepare('INSERT INTO run_steps(run_id, step, manifest, completion_node_id) VALUES (?, 1, ?, ?)')
      .run(m.runId, '{}', answer);

    // rejected approval on a later moment
    const m2 = addMoment(h, { at: at + 10 * MIN, assistant: 'I will email Bob the draft now.' });
    const approvalNode = addNode(h, {
      role: 'event',
      kind: 'approval',
      content: 'send_email',
      created_at: at + 11 * MIN,
    });
    h.db
      .prepare(
        `INSERT INTO approvals(id, run_id, thread_id, node_id, tool, args, state, created_at, decided_at)
         VALUES ('ap1', ?, 0, ?, 'send_email', '{"to":"bob"}', 'rejected', ?, ?)`,
      )
      .run(m2.runId, approvalNode, at + 11 * MIN, at + 12 * MIN);

    // edited draft
    const m3 = addMoment(h, { at: at + 20 * MIN, assistant: 'Dear Sir or Madam, I am writing to inform you...' });
    const edited = addNode(h, {
      role: 'user',
      content: 'hey, quick note: running late',
      data: { edited_from_node_id: m3.nodeId },
      created_at: at + 21 * MIN,
    });

    const found = await discoverMoments(h.dream.ctx, T0);
    const bySource = Object.fromEntries(found.moments.map((x) => [x.source, x]));
    expect(bySource.tool_error?.nodeId).toBe(m.nodeId);
    expect(bySource.tool_error?.sourceRef).toBe(String(tr));
    expect(bySource.tool_error?.why).toMatch(/calendar_create failed \(Error: missing field "start"\)/);
    expect(bySource.approval_rejected?.nodeId).toBe(m2.nodeId);
    expect(bySource.approval_rejected?.why).toMatch(/rejected the action send_email/);
    expect(bySource.draft_edit?.nodeId).toBe(m3.nodeId);
    expect(bySource.draft_edit?.sourceRef).toBe(String(edited));
    expect(bySource.draft_edit?.after).toMatch(/running late/);
    expect(found.settle(new Set(found.moments.map((x) => x.key))).cursors).toMatchObject({
      'cursor.tool_error_node': tr,
      'cursor.approval_decided_at': at + 12 * MIN,
      'cursor.draft_edit_node': edited,
    });
  });

  it('skips tool errors with no recovery and moments at or after the cut', async () => {
    h = harness();
    const m = addMoment(h, { at: T0 - HOUR, status: 'error' });
    addNode(h, {
      role: 'tool',
      kind: 'tool_result',
      run_id: m.runId,
      status: 'error',
      content: 'boom',
      created_at: T0 - HOUR + 1,
    });
    const late = addMoment(h, { at: T0 + MIN });
    addFeedbackChange(h, late);
    const found = await discoverMoments(h.dream.ctx, T0);
    expect(found.moments).toHaveLength(0);
  });

  it('drops moments the agent cannot rebuild', async () => {
    h = harness();
    const m = addMoment(h, { at: T0 - HOUR });
    addFeedbackChange(h, m);
    h.agent.broken.add(m.runId);
    const found = await discoverMoments(h.dream.ctx, T0);
    expect(found.moments).toHaveLength(0);
    expect(h.logs.some((l) => l.msg === 'dream: moment cannot be reconstructed; skipped')).toBe(true);
  });
});

describe('lesson generation', () => {
  it('writes, lints, splits and records lessons; consumes the changes', async () => {
    h = harness();
    const day = noonOf('train');
    for (let i = 0; i < 4; i++) addFeedbackChange(h, addMoment(h, { at: day - (4 - i) * HOUR }));
    // A fact first mentioned after the moment makes the lint reject the lesson about it.
    addNode(h, { content: 'Booked the Zanzibar trip for March.', created_at: day + HOUR });
    const other = addMoment(h, { at: day - 10 * HOUR, user: 'what should I pack' });
    h.retriever.hits = [
      { owner: { type: 'node', id: String(other.userNodeId) }, text: 'what should I pack', score: 0.9 },
    ] as unknown as typeof h.retriever.hits;
    h.chat.on(isDatagen, (c) => ({
      json: {
        lessons: momentIds(c.user).map((id, i) => ({
          moment_node_id: id,
          category: (['voice', 'intent', 'preference', 'grounding'] as const)[i % 4],
          text:
            i === 0
              ? 'When the user plans the Zanzibar trip, suggest a packing list.'
              : i === 1
                ? // copies the completion verbatim (a replacement answer)
                  'Sure! Here is a detailed plan for your week, starting with an overview of priorities'
                : `When the user asks for a plan, keep it to three short steps${i === 2 ? '' : ' and stop there'}.`,
          applies_to: i === 2 ? [other.nodeId] : [],
        })),
      },
    }));
    const dream = newDream(h);
    const r = await generateLessons(h.dream.ctx, dream, { until: T0 });
    expect(r.moments).toBe(4);
    expect(r.lessons).toHaveLength(4);
    expect(r.lintRejected).toBe(2);
    expect(r.changesConsumed).toBe(4);

    const zanzibar = r.lessons.find((l) => l.text.includes('Zanzibar'));
    expect(zanzibar?.lint?.ok).toBe(false);
    expect(zanzibar?.lint?.post_moment_hits).toEqual(['Zanzibar']);
    const copy = r.lessons.find((l) => l.text.startsWith('Sure!'));
    expect(copy?.lint?.ok).toBe(false);
    expect(copy?.lint?.overlap6).toBe(1);
    const ok = r.lessons.filter((l) => l.lint?.ok);
    expect(ok).toHaveLength(2);
    for (const l of r.lessons) {
      expect(l.dream_id).toBe(dream.id);
      expect(l.split).toBe('train');
      expect(l.source).toBe('insight_change');
      expect(l.insight_change_id).not.toBeNull();
      expect(l.moment_run_id).not.toBeNull();
    }
    // applies_to: the model's proposal plus history search hits (resolved to moments).
    const withApplies = ok.find((l) => l.applies_to.length > 0);
    expect(withApplies?.applies_to).toEqual([other.nodeId]);
    expect(h.retriever.queries.length).toBe(2);

    // Changes are marked dreamed; a second pass finds nothing new.
    expect(h.memory.dreamed).toEqual([{ ids: h.memory.changes.map((c) => c.id), dreamId: dream.id }]);
    const again = await generateLessons(h.dream.ctx, dream, { until: T0 });
    expect(again.lessons).toHaveLength(0);

    // The System thread shows the pass and the lint-clean lessons.
    const sys = h.agent.appended.filter((a) => a.threadId === -2);
    expect(sys.map((a) => a.node.kind)).toEqual(['action', 'lesson_ref', 'lesson_ref']);
    expect(sys[0]?.node.content).toBe('Dream 2026-12-08: 2 lessons from 4 moments (2 rejected by lint).');
    // Rejected lessons are kept (gallery) but are not pending.
    expect(h.dream.store.countPending()).toBe(2);
  });

  it('assigns held-out days by the day hash', async () => {
    h = harness();
    const at = noonOf('heldout');
    const m = addMoment(h, { at });
    addFeedbackChange(h, m);
    const r = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    expect(r.lessons[0]?.split).toBe('heldout');
    expect(splitForDay(dayOf(at))).toBe('heldout');
  });

  it('skips a batch whose output does not match the schema, and survives a failed request', async () => {
    h = harness({ tuning: { datagenBatch: 1 } });
    addFeedbackChange(h, addMoment(h, { at: T0 - 2 * HOUR }));
    addFeedbackChange(h, addMoment(h, { at: T0 - HOUR }));
    let n = 0;
    h.chat.on(isDatagen, () => {
      n++;
      if (n === 1) return { json: { lessons: [{ moment_node_id: 'x' }] } };
      if (n === 2) throw new Error('slot busy');
      return { json: { lessons: [] } };
    });
    const r = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    expect(r.lessons).toHaveLength(0);
    expect(r.moments).toBe(2);
    expect(h.logs.some((l) => l.msg.includes('did not match the schema'))).toBe(true);
    expect(h.logs.some((l) => l.msg === 'dream: datagen request failed; batch skipped')).toBe(true);
  });

  it('ignores lessons for moments outside the batch and duplicates', async () => {
    h = harness();
    const m = addMoment(h, { at: T0 - HOUR });
    addFeedbackChange(h, m);
    h.chat.on(isDatagen, () => ({
      json: {
        lessons: [
          { moment_node_id: m.nodeId, category: 'voice', text: 'When writing to friends, be casual.', applies_to: [] },
          { moment_node_id: m.nodeId, category: 'voice', text: 'Second lesson for the same moment.', applies_to: [] },
          { moment_node_id: 99999, category: 'voice', text: 'Lesson for an unknown moment.', applies_to: [] },
        ],
      },
    }));
    const r = await generateLessons(h.dream.ctx, newDream(h), { until: T0 });
    expect(r.lessons.map((l) => l.text)).toEqual(['When writing to friends, be casual.']);
  });

  it('renders a moment for the datagen prompt', async () => {
    h = harness();
    const m = addMoment(h, { at: Date.UTC(2026, 11, 7, 9, 30) });
    addFeedbackChange(h, m);
    const found = await discoverMoments(h.dream.ctx, T0);
    const text = renderMoment(found.moments[0] as (typeof found.moments)[number], 'UTC');
    expect(text).toContain(`[n:${m.nodeId}] (2026-12-07 09:30 UTC, local day 2026-12-07)`);
    expect(text).toContain('User: Can you help me plan my week?');
    expect(text).toContain('Assistant: Sure! Here is a detailed plan');
    expect(text).toContain('Afterwards: Too long.');
    expect(text).toContain('Insight change id: chg-');
  });
});

describe('nights driven by datagen', () => {
  function seedChanges(h: Harness, n: number, before: number) {
    const day = noonOf('train', before);
    const out = [];
    for (let i = 0; i < n; i++) {
      const m = addMoment(h, { at: day - (i + 1) * 20 * MIN });
      addFeedbackChange(h, m);
      out.push(m);
    }
    return out;
  }

  it('insights-only mode generates lessons, a summary and a palette but never trains', async () => {
    h = harness({ dream: { mode: 'insights_only', mode_reason: 'LoRA targets not found' } });
    seedChanges(h, 5, T0);
    expect(h.dream.status()).toMatchObject({ mode: 'insights_only', mode_reason: 'LoRA targets not found' });
    await h.dream.runNow();
    await h.dream.whenIdle();
    const d = h.dream.store.dreams()[0];
    expect(d?.status).toBe('skipped');
    expect(d?.error).toBe('LoRA targets not found');
    expect(d?.lessons_count).toBe(5);
    expect(d?.summary).toBe("I'll keep my answers short and get to the point faster.");
    expect(d?.palette).toHaveLength(5);
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.supervisor.calls).toHaveLength(0);
    // Lessons stay pending for when weights become possible.
    expect(h.dream.store.countPending()).toBe(5);
  });

  it('review-before holds fresh lessons for a night and trains the reviewed ones the next night', async () => {
    h = harness({ dream: { review_before: true } });
    seedChanges(h, 5, T0);
    seedHistory(h, { lessons: 0 });
    await h.dream.runNow();
    await h.dream.whenIdle();
    const first = h.dream.store.dreamByNight('2026-12-08');
    expect(first?.status).toBe('awaiting_review');
    expect(h.trainer.calls).toHaveLength(0);
    expect(h.dream.status().current?.status).toBe('awaiting_review');
    await expect(h.dream.runNow()).rejects.toThrow(/waiting for review/);

    // The user rejects one lesson.
    const lessons = h.dream.store.lessonsOfDream(first?.id as string);
    const dropped = lessons[0]?.id as string;
    h.dream.store.setRejected(dropped, true, h.clock.now());

    h.clock.set(T0 + DAY);
    seedChanges(h, 4, T0 + DAY);
    await h.dream.runNow();
    await h.dream.whenIdle();
    const trained = h.dream.store.dreamByNight('2026-12-08');
    const tonight = h.dream.store.dreamByNight('2026-12-09');
    expect(trained?.status).toBe('promoted');
    expect(trained?.lessons_count).toBe(4);
    expect(tonight?.status).toBe('awaiting_review');
    expect(h.dream.store.lesson(dropped)?.trained_in).toBeNull();
    for (const l of h.dream.store.lessonsOfDream(tonight?.id as string)) expect(l.trained_in).toBeNull();
    expect(h.trainer.calls).toHaveLength(1);
    expect(h.trainer.calls[0]?.configPath).toContain('2026-12-08');
  });

  it('merges older nights awaiting review when review is turned off', async () => {
    h = harness({ dream: { review_before: true } });
    seedChanges(h, 3, T0);
    seedHistory(h, { lessons: 0 });
    await h.dream.runNow();
    await h.dream.whenIdle();
    h.settings.set('dream', { ...h.settings.get('dream'), review_before: false });
    h.clock.set(T0 + DAY);
    seedChanges(h, 3, T0 + DAY);
    await h.dream.runNow();
    await h.dream.whenIdle();
    expect(h.dream.store.dreamByNight('2026-12-08')?.status).toBe('skipped');
    expect(h.dream.store.dreamByNight('2026-12-08')?.error).toBe('merged into the night of 2026-12-09');
    const d = h.dream.store.dreamByNight('2026-12-09');
    expect(d?.status).toBe('promoted');
    expect(d?.lessons_count).toBe(6);
  });

  it('a full night from moments to a promoted adapter', async () => {
    h = harness();
    seedChanges(h, 5, T0);
    seedHistory(h, { lessons: 0 });
    await h.dream.runNow();
    await h.dream.whenIdle();
    const d = h.dream.store.dreams()[0];
    expect(d?.status).toBe('promoted');
    expect(d?.lessons_count).toBe(5);
    const recs = h.trainer.calls[0]?.records ?? 0;
    expect(recs).toBeGreaterThan(5);
  });
});
