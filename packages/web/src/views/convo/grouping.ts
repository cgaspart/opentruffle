import type { Node } from '@opentruffle/shared';
import { needsSeparator } from '../../lib/time';

/**
 * Turn a thread's nodes into display rows. An assistant turn collects one run's consecutive
 * nodes: thinking and tool traffic collapse into a trace shown above the answer (§5.3
 * ThinkingBlock / ToolCallList); messages, action chips and approvals render in order below it.
 */

export type Row =
  | { kind: 'separator'; key: string; ts: number }
  | { kind: 'user'; key: string; node: Node }
  | { kind: 'assistant'; key: string; runId: string | null; trace: Node[]; items: Node[]; ts: number }
  | { kind: 'summary'; key: string; node: Node }
  | { kind: 'event'; key: string; node: Node }
  | { kind: 'context'; key: string; node: Node }
  | { kind: 'pending'; key: string };

const TRACE_KINDS = new Set(['thinking', 'tool_call', 'tool_result']);
/** Context nodes worth showing to the person (the rest are internal recall/digests). */
const VISIBLE_CONTEXT = new Set(['card_seed', 'onboarding', 'context_message']);

export function isVisibleNode(n: Node): boolean {
  if (n.role === 'system') return false;
  if (n.role === 'context') {
    const purpose = (n.data as { purpose?: unknown } | null)?.purpose;
    return typeof purpose === 'string' && VISIBLE_CONTEXT.has(purpose);
  }
  return true;
}

export function rowKeyOfNode(rows: readonly Row[], nodeId: number): number {
  return rows.findIndex((r) => {
    switch (r.kind) {
      case 'user':
      case 'summary':
      case 'event':
      case 'context':
        return r.node.id === nodeId;
      case 'assistant':
        return r.items.some((n) => n.id === nodeId) || r.trace.some((n) => n.id === nodeId);
      default:
        return false;
    }
  });
}

export function buildRows(nodes: readonly Node[], o: { pending?: boolean } = {}): Row[] {
  const rows: Row[] = [];
  let prevTs: number | null = null;
  let group: Extract<Row, { kind: 'assistant' }> | null = null;

  const push = (row: Exclude<Row, { kind: 'separator' }>, ts: number) => {
    if (needsSeparator(prevTs, ts)) rows.push({ kind: 'separator', key: `sep-${row.key}`, ts });
    prevTs = ts;
    rows.push(row);
  };

  for (const n of nodes) {
    if (!isVisibleNode(n)) continue;
    const ts = n.occurred_at ?? n.created_at;
    if (n.role === 'user' && n.kind === 'message') {
      group = null;
      push({ kind: 'user', key: `n${n.id}`, node: n }, ts);
      continue;
    }
    if (n.kind === 'summary') {
      group = null;
      push({ kind: 'summary', key: `n${n.id}`, node: n }, ts);
      continue;
    }
    if (n.role === 'event') {
      group = null;
      push({ kind: 'event', key: `n${n.id}`, node: n }, ts);
      continue;
    }
    if (n.role === 'context') {
      group = null;
      push({ kind: 'context', key: `n${n.id}`, node: n }, ts);
      continue;
    }
    // assistant / tool / user-role non-message nodes belong to a run turn
    if (!group || group.runId === null || group.runId !== n.run_id) {
      group = { kind: 'assistant', key: `a${n.id}`, runId: n.run_id, trace: [], items: [], ts };
      push(group, ts);
    }
    if (TRACE_KINDS.has(n.kind)) group.trace.push(n);
    else group.items.push(n);
  }

  if (o.pending) {
    // Once the run has produced any node, its turn shows progress itself.
    if (rows[rows.length - 1]?.kind !== 'assistant') rows.push({ kind: 'pending', key: 'pending' });
  }
  return rows;
}
