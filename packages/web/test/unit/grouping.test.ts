import { describe, expect, it } from 'vitest';
import { buildRows, isVisibleNode, rowKeyOfNode } from '../../src/views/convo/grouping.ts';
import { node } from './helpers.ts';

const t0 = new Date(2026, 11, 8, 9, 0).getTime();

describe('buildRows', () => {
  it('groups a run into one assistant turn with the trace separated', () => {
    const rows = buildRows([
      node({ id: 1, role: 'user', created_at: t0 }),
      node({ id: 2, role: 'assistant', kind: 'thinking', run_id: 'r1', created_at: t0 + 1 }),
      node({ id: 3, role: 'assistant', kind: 'tool_call', run_id: 'r1', created_at: t0 + 2 }),
      node({ id: 4, role: 'tool', kind: 'tool_result', run_id: 'r1', created_at: t0 + 3 }),
      node({ id: 5, role: 'assistant', kind: 'message', run_id: 'r1', created_at: t0 + 4 }),
      node({ id: 6, role: 'assistant', kind: 'message', run_id: 'r2', created_at: t0 + 5 }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(['separator', 'user', 'assistant', 'assistant']);
    const turn = rows[2]!;
    expect(turn.kind === 'assistant' && turn.trace.map((n) => n.id)).toEqual([2, 3, 4]);
    expect(turn.kind === 'assistant' && turn.items.map((n) => n.id)).toEqual([5]);
    expect(rowKeyOfNode(rows, 3)).toBe(2);
    expect(rowKeyOfNode(rows, 6)).toBe(3);
    expect(rowKeyOfNode(rows, 99)).toBe(-1);
  });

  it('keeps a run’s action and approval events (role event) in its turn', () => {
    // As the agent writes them: the tool call, then `event` nodes for the action and the approval.
    const rows = buildRows([
      node({ id: 1, role: 'user', created_at: t0 }),
      node({ id: 2, role: 'assistant', kind: 'message', run_id: 'r1', created_at: t0 + 1 }),
      node({ id: 3, role: 'assistant', kind: 'tool_call', run_id: 'r1', created_at: t0 + 2 }),
      node({ id: 4, role: 'event', kind: 'action', run_id: 'r1', created_at: t0 + 3 }),
      node({ id: 5, role: 'event', kind: 'approval', run_id: 'r1', created_at: t0 + 4 }),
      // A free-standing event line (no run) stays its own row.
      node({ id: 6, role: 'event', kind: 'message', run_id: null, created_at: t0 + 5 }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(['separator', 'user', 'assistant', 'event']);
    const turn = rows[2]!;
    expect(turn.kind === 'assistant' && turn.items.map((n) => n.id)).toEqual([2, 4, 5]);
    expect(rowKeyOfNode(rows, 5)).toBe(2);
  });

  it('adds separators after long gaps and on new days', () => {
    const rows = buildRows([
      node({ id: 1, created_at: t0 }),
      node({ id: 2, created_at: t0 + 60_000 }),
      node({ id: 3, created_at: t0 + 3 * 3_600_000 }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(['separator', 'user', 'user', 'separator', 'user']);
  });

  it('hides system and internal context nodes but shows card seeds', () => {
    expect(isVisibleNode(node({ role: 'system' }))).toBe(false);
    expect(isVisibleNode(node({ role: 'context', data: { purpose: 'recall' } }))).toBe(false);
    expect(isVisibleNode(node({ role: 'context', data: { purpose: 'card_seed' } }))).toBe(true);
  });

  it('shows a pending row only until the run produces a node', () => {
    const user = node({ id: 1, created_at: t0 });
    expect(buildRows([user], { pending: true }).at(-1)?.kind).toBe('pending');
    const reply = node({ id: 2, role: 'assistant', run_id: 'r', created_at: t0 + 1 });
    expect(buildRows([user, reply], { pending: true }).at(-1)?.kind).toBe('assistant');
  });
});
