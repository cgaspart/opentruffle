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

  it('builds authored items when the user turn carries attached recall/digest context parts', async () => {
    h = harness();
    const day = noonOf('heldout');
    const prior = addMoment(h, {
      at: day - 2 * HOUR,
      user: 'Earlier question on a held-out day.',
      assistant: 'Earlier answer.',
    });
    const m = addMoment(h, {
      at: day - HOUR,
      user: 'Tell me more about my important emails today',
      assistant: 'Here are the highlights.',
    });
    const imgTurn = addMoment(h, {
      at: day - 30 * MIN,
      user: 'What is in this screenshot right here?',
      assistant: 'It shows a receipt.',
    });
    const dup = addMoment(h, {
      at: day - 10 * MIN,
      user: 'Earlier question on a held-out day.',
      assistant: 'Repeated answer.',
    });

    const orig = h.agent.reconstructPrompt.bind(h.agent);
    h.agent.reconstructPrompt = async (runId, step, override) => {
      const rp = await orig(runId, step, override);
      const msgs = rp.messages.map((msg) => ({ ...msg }));
      const last = msgs.at(-1);
      if (last?.role === 'user' && typeof last.content === 'string') {
        if (runId === m.runId) {
          last.content = [
            { type: 'text', text: last.content },
            { type: 'text', text: '<bulletin_digest>\nSince your last turn: schedule ran\n</bulletin_digest>' },
            { type: 'text', text: '<recall>\nRecalled memories: prefers concise replies\n</recall>' },
          ];
        } else if (runId === imgTurn.runId) {
          last.content = [
            { type: 'text', text: last.content },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
          ];
        } else if (runId === dup.runId) {
          // Prior turn also carried attached context, and had identical text to `dup`: must still be rejected as a leak.
          msgs.splice(1, 0, {
            role: 'user',
            content: [
              { type: 'text', text: last.content },
              { type: 'text', text: '<recall>\nEarlier recall\n</recall>' },
            ],
          });
          last.content = [
            { type: 'text', text: last.content },
            { type: 'text', text: '<context purpose="note" id="n:99">\nExtra context\n</context>' },
          ];
        }
      }
      return { ...rp, messages: msgs };
    };

    const extras = await exportExtras(h.dream.ctx, [], { night: '2026-12-21', until: T0, lessonRecords: 0 });
    const authored = extras.personalization.filter(
      (p): p is Extract<typeof p, { type: 'personalization' }> => p.type === 'personalization' && p.kind === 'authored',
    );
    const targets = authored.map((a) => a.target);
    expect(targets).toContain('Tell me more about my important emails today');
    expect(targets).toContain('Earlier question on a held-out day.');
    // Image-carrying multipart turns and duplicate user messages in prefix must still be skipped.
    expect(targets).not.toContain('What is in this screenshot right here?');
    expect(authored.filter((a) => a.target === 'Earlier question on a held-out day.')).toHaveLength(1);
    const emailItem = authored.find((a) => a.target === 'Tell me more about my important emails today');
    expect(emailItem).toBeDefined();
    expect(JSON.stringify(emailItem?.prompt)).not.toContain('bulletin_digest');
    expect(JSON.stringify(emailItem?.prompt)).not.toContain('Recalled memories');
    expect(prior.nodeId).toBeLessThan(m.nodeId);
  });

  it('strips inline base64 image payloads from exported prompts and cleans up tmp files on write error', async () => {
    h = harness();
    const day = noonOf('train');
    const m = addMoment(h, { at: day - HOUR });
    const l = addLesson(h, m);
    const bigBase64 = `data:image/png;base64,${'A'.repeat(4096)}`;
    const orig = h.agent.reconstructPrompt.bind(h.agent);
    h.agent.reconstructPrompt = async (runId, step, override) => {
      const rp = await orig(runId, step, override);
      return {
        ...rp,
        messages: [
          ...rp.messages,
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Look at this screenshot' },
              { type: 'image_url', image_url: { url: bigBase64, detail: 'high' } },
            ],
          },
        ],
      };
    };

    const out = await exportLessons(h.dream.ctx, [l]);
    expect(out.records).toHaveLength(1);
    const serialized = JSON.stringify(out.records[0]);
    expect(serialized).not.toContain('AAAA');
    expect(serialized).toContain('"url":"data:,"');
    expect(serialized).toContain('"detail":"high"');

    const dir = mkdtempSync(join(tmpdir(), 'ot-dream-ds-err-'));
    try {
      expect(() => writeDataset(join(dir, 'dataset.jsonl'), [{ type: 'lesson' } as never])).toThrow();
      const { readdirSync } = await import('node:fs');
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
