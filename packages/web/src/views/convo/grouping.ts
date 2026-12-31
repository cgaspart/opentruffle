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
  | { kind: 'pending'; key: string }
  | { kind: 'run_status'; key: string; runId: string; status: FailedRunStatus; error: string | null };

/** Run outcomes that need saying when the run left no reply of its own. */
export type FailedRunStatus = 'error' | 'timeout' | 'fence_lost' | 'interrupted';
export const FAILED_RUN_STATUSES: readonly string[] = ['error', 'timeout', 'fence_lost', 'interrupted'];

export interface FailedRun {
  runId: string;
  status: FailedRunStatus;
  error: string | null;
}

const TRACE_KINDS = new Set(['thinking', 'tool_call', 'tool_result']);
/** Run-scoped nodes the agent writes as `event`s that render inside the run's turn. */
const RUN_EVENT_KINDS = new Set(['action', 'approval']);
/** Context nodes worth showing to the person (the rest are internal recall/digests). */
// long_job: the answer of a one-off long-context job (§1.4 L4); server_task: delegated background server task card.
const VISIBLE_CONTEXT = new Set(['card_seed', 'onboarding', 'context_message', 'long_job', 'server_task']);

export function isVisibleNode(n: Node): boolean {
  if (n.role === 'system') return false;
  if (n.role === 'context') {
    const purpose = (n.data as { purpose?: unknown } | null)?.purpose;
    return typeof purpose === 'string' && VISIBLE_CONTEXT.has(purpose);
  }
  return true;
}

/** Node ids a row stands for (an assistant turn covers its trace and items). */
export function rowNodeIds(r: Row): number[] {
  switch (r.kind) {
    case 'user':
    case 'summary':
    case 'event':
    case 'context':
      return [r.node.id];
    case 'assistant':
      return [...r.trace, ...r.items].map((n) => n.id);
    default:
      return [];
  }
}

/**
 * The row to show for a node that has no row of its own (internal context, system nodes): the
 * row holding the closest node id, preferring the one just before it. -1 when there are no rows.
 */
export function nearestRowIndex(rows: readonly Row[], nodeId: number): number {
  let best = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  rows.forEach((r, i) => {
    for (const id of rowNodeIds(r)) {
      // Ties go to the earlier node: the hidden node belongs to what came before it.
      const dist = Math.abs(id - nodeId) + (id > nodeId ? 0.5 : 0);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
  });
  return best;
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

export function buildRows(
  nodes: readonly Node[],
  o: { pending?: boolean; failedRun?: FailedRun | null | undefined } = {},
): Row[] {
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
    // The agent writes a run's action and approval nodes with role `event`: they still belong to
    // the run's turn (its chip and its inline approval), not to a free-standing event line.
    if (n.role === 'event' && !(n.run_id !== null && RUN_EVENT_KINDS.has(n.kind))) {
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
  const f = o.failedRun;
  // A run that ended badly before writing a reply (engine down, prefill timeout, preempted,
  // stopped before any output) would otherwise just lose its pending dots without a word.
  if (f && !nodes.some((n) => n.run_id === f.runId && n.kind === 'message' && n.role === 'assistant')) {
    rows.push({ kind: 'run_status', key: `run-${f.runId}`, runId: f.runId, status: f.status, error: f.error });
  }
  return rows;
}
