import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { exportExtras, exportLessons, writeDataset } from '../src/index.js';
import {
  addFeedbackChange,
  addLesson,
  addMoment,
  type Harness,
  HOUR,
  harness,
  MIN,
  noonOf,
  seedHistory,
  T0,
} from './helpers.js';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

describe('dataset export', () => {
  it('pairs student and teacher prompts per moment; held-out lessons export only their own moment', async () => {
    h = harness();
    const day = noonOf('train');
    const other = addMoment(h, { at: day - 3 * HOUR });
    const m = addMoment(h, { at: day - HOUR });
    const change = addFeedbackChange(h, m);
    const train = addLesson(h, m, { appliesTo: [other.nodeId] });
    h.db.prepare('UPDATE lessons SET insight_change_id = ? WHERE id = ?').run(change.id, train.id);
    const heldout = addLesson(h, other, { split: 'heldout', appliesTo: [m.nodeId] });
    const pool = [h.dream.store.lesson(train.id), h.dream.store.lesson(heldout.id)].filter(
      (l): l is NonNullable<typeof l> => !!l,
    );

    const out = await exportLessons(h.dream.ctx, pool);
    expect(out.records.map((r) => r.id)).toEqual([
      `lesson:${train.id}:${m.nodeId}`,
      `lesson:${train.id}:${other.nodeId}`,
      `lesson:${heldout.id}:${other.nodeId}`,
    ]);
    expect(out.trainLessons).toBe(1);
    expect(out.heldoutLessons).toBe(1);
    // Only train records are scored: two completions of ~170 characters.
    expect(out.scoredTokens).toBeGreaterThan(70);
    const rec = out.records[0];
    if (rec?.type !== 'lesson') throw new Error('expected a lesson record');
    expect(JSON.stringify(rec.student_prompt)).not.toContain('<lesson>');
    expect(JSON.stringify(rec.teacher_prompt)).toContain(`<lesson>${train.text}</lesson>`);
    expect(rec.completion.content).toMatch(/^Sure!/);

    const dir = mkdtempSync(join(tmpdir(), 'ot-dream-ds-'));
    try {
      expect(writeDataset(join(dir, 'dataset.jsonl'), out.records)).toBe(3);
      expect(readFileSync(join(dir, 'dataset.jsonl'), 'utf8').trim().split('\n')).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips moments that cannot be rebuilt and empty completions', async () => {
    h = harness();
    const a = addMoment(h, { at: T0 - HOUR });
    const b = addMoment(h, { at: T0 - 2 * HOUR, assistant: '' });
    h.agent.broken.add(a.runId);
    const out = await exportLessons(h.dream.ctx, [addLesson(h, a), addLesson(h, b)]);
    expect(out.records).toHaveLength(0);
    expect(out.exported).toHaveLength(0);
  });

  it('builds gold items from held-out feedback and authored items from held-out days', async () => {
    h = harness();
    const day = noonOf('heldout');
    const m = addMoment(h, { at: day - HOUR });
    const change = addFeedbackChange(h, m, 'No, make it three bullets.');
    // The assistant's next turn after the feedback is the approved version.
    const fixed = addMoment(h, {
      at: day - HOUR + 2 * MIN,
      user: 'thanks',
      assistant: '- Gym\n- Groceries\n- Call mum',
    });
    const l = addLesson(h, m, { split: 'heldout' });
    h.db.prepare('UPDATE lessons SET insight_change_id = ? WHERE id = ?').run(change.id, l.id);
    seedHistory(h, { lessons: 0 });
    const lesson = h.dream.store.lesson(l.id);
    if (!lesson) throw new Error('lesson missing');
    const extras = await exportExtras(h.dream.ctx, [lesson], { night: '2026-12-08', until: T0, lessonRecords: 1 });
    const gold = extras.personalization.find((p) => p.type === 'personalization' && p.kind === 'gold');
    expect(gold).toMatchObject({ target: '- Gym\n- Groceries\n- Call mum', target_role: 'assistant' });
    expect((gold as { contrast: string }).contrast).toMatch(/^Sure!/);
    const authored = extras.personalization.filter((p) => p.type === 'personalization' && p.kind === 'authored');
    expect(authored.length).toBeGreaterThan(0);
    expect(authored[0]).toMatchObject({ target_role: 'user' });
    expect((authored[0] as { contrast: string }).contrast).toMatch(/^Generic: /);
    expect(extras.personalizationMetrics.sort()).toEqual(['authorship_margin', 'gold_ppl', 'preference_margin']);
    // Anchors never reuse a moment a lesson touches.
    const anchorIds = extras.anchors.map((a) => a.id);
    expect(anchorIds).not.toContain(`user:${m.runId}:0`);
    expect(anchorIds.length).toBeGreaterThanOrEqual(2);
    expect(fixed.nodeId).toBeGreaterThan(m.nodeId);
  });
});
