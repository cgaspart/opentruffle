import { type SqlDb, THREAD_IDS } from '@opentruffle/shared';

/**
 * A moment (§4.7.2) is one recorded assistant turn: a run step whose completion node
 * (`run_steps.completion_node_id`) the agent can rebuild exactly through
 * AgentApi.reconstructPrompt. These helpers read the convo tables of the 0001 schema
 * (`nodes`, `runs`, `run_steps`, `approvals`) to locate moments; they never write them.
 */
export interface MomentRef {
  nodeId: number;
  runId: string;
  step: number;
  threadId: number;
  at: number;
}

interface StepRow {
  run_id: string;
  step: number;
  completion_node_id: number;
  thread_id: number;
  created_at: number;
}

export interface NodeRow {
  id: number;
  thread_id: number;
  run_id: string | null;
  role: string;
  kind: string;
  content: string;
  data: string | null;
  status: string;
  source_app?: string | null;
  created_at: number;
}

const toRef = (r: StepRow): MomentRef => ({
  nodeId: r.completion_node_id,
  runId: r.run_id,
  step: r.step,
  threadId: r.thread_id,
  at: r.created_at,
});

/**
 * Moments eligible for learning: interactive user-owned threads and runs only (never background
 * app/schedule/proactive/dream runs, external ingested nodes, or the System thread).
 */
const ELIGIBLE =
  `r.trigger IN ('user', 'card') AND th.kind IN ('main', 'side', 'card')` +
  ` AND n.source_app IS NULL AND n.thread_id != ${THREAD_IDS.system} AND rs.completion_node_id IS NOT NULL`;
const STEP_SELECT = `SELECT rs.run_id, rs.step, rs.completion_node_id, n.thread_id, n.created_at
  FROM run_steps rs
  JOIN nodes n ON n.id = rs.completion_node_id
  JOIN runs r ON r.id = rs.run_id
  JOIN threads th ON th.id = n.thread_id`;

export interface Moments {
  node(id: number): NodeRow | undefined;
  /** The moment whose completion node is `nodeId`. */
  byCompletion(nodeId: number): MomentRef | undefined;
  /** The step that produced an assistant node (text, thinking or tool call). */
  ofAssistantNode(node: NodeRow): MomentRef | undefined;
  /** The latest moment in `threadId` with a completion at or before `nodeId`. */
  before(threadId: number, nodeId: number): MomentRef | undefined;
  /** The first moment in `threadId` with a completion after `nodeId`. */
  after(threadId: number, nodeId: number): MomentRef | undefined;
  /** Resolve any node to the moment it belongs to (assistant) or that answered it (user/other). */
  resolve(nodeId: number): MomentRef | undefined;
  /** The user message the moment answered (last user message node at or before the completion). */
  userMessageBefore(m: MomentRef): NodeRow | undefined;
  /** Eligible moments created in [from, to), newest first. */
  recent(from: number, to: number, limit: number): MomentRef[];
}

export function createMoments(db: SqlDb): Moments {
  const nodeStmt = db.prepare<NodeRow>(
    'SELECT id, thread_id, run_id, role, kind, content, data, status, source_app, created_at FROM nodes WHERE id = ?',
  );
  const byCompletionStmt = db.prepare<StepRow>(`${STEP_SELECT} WHERE ${ELIGIBLE} AND rs.completion_node_id = ?`);
  const byStepStmt = db.prepare<StepRow>(`${STEP_SELECT} WHERE ${ELIGIBLE} AND rs.run_id = ? AND rs.step = ?`);
  const lastStepUpTo = db.prepare<StepRow>(
    `${STEP_SELECT} WHERE ${ELIGIBLE} AND rs.run_id = ? AND rs.completion_node_id <= ?
     ORDER BY rs.completion_node_id DESC LIMIT 1`,
  );
  const firstStepOfRun = db.prepare<StepRow>(
    `${STEP_SELECT} WHERE ${ELIGIBLE} AND rs.run_id = ? ORDER BY rs.step LIMIT 1`,
  );
  const beforeStmt = db.prepare<StepRow>(
    `${STEP_SELECT} WHERE ${ELIGIBLE} AND n.thread_id = ? AND rs.completion_node_id <= ?
     ORDER BY rs.completion_node_id DESC LIMIT 1`,
  );
  const afterStmt = db.prepare<StepRow>(
    `${STEP_SELECT} WHERE ${ELIGIBLE} AND n.thread_id = ? AND rs.completion_node_id > ?
     ORDER BY rs.completion_node_id LIMIT 1`,
  );
  const userBefore = db.prepare<NodeRow>(
    `SELECT id, thread_id, run_id, role, kind, content, data, status, source_app, created_at FROM nodes
     WHERE thread_id = ? AND id <= ? AND role = 'user' AND kind = 'message' AND source_app IS NULL
     ORDER BY id DESC LIMIT 1`,
  );
  const recentStmt = db.prepare<StepRow>(
    `${STEP_SELECT} WHERE ${ELIGIBLE} AND n.created_at >= ? AND n.created_at < ?
       AND r.status = 'ok' ORDER BY rs.completion_node_id DESC LIMIT ?`,
  );

  const m: Moments = {
    node: (id) => nodeStmt.get(id),
    byCompletion(nodeId) {
      const r = byCompletionStmt.get(nodeId);
      return r ? toRef(r) : undefined;
    },
    ofAssistantNode(node) {
      if (node.role !== 'assistant' || !node.run_id) return undefined;
      const direct = byCompletionStmt.get(node.id);
      if (direct) return toRef(direct);
      // The agent stamps each assistant node with its step (nodes.data.step).
      let step: number | undefined;
      try {
        const d = node.data ? (JSON.parse(node.data) as { step?: unknown }) : null;
        if (d && typeof d.step === 'number' && Number.isInteger(d.step)) step = d.step;
      } catch {
        step = undefined;
      }
      const r =
        (step !== undefined ? byStepStmt.get(node.run_id, step) : undefined) ??
        lastStepUpTo.get(node.run_id, node.id) ??
        firstStepOfRun.get(node.run_id);
      return r ? toRef(r) : undefined;
    },
    before(threadId, nodeId) {
      const r = beforeStmt.get(threadId, nodeId);
      return r ? toRef(r) : undefined;
    },
    after(threadId, nodeId) {
      const r = afterStmt.get(threadId, nodeId);
      return r ? toRef(r) : undefined;
    },
    resolve(nodeId) {
      const n = nodeStmt.get(nodeId);
      if (!n) return undefined;
      if (n.role === 'assistant') return m.ofAssistantNode(n);
      return m.after(n.thread_id, n.id);
    },
    userMessageBefore(ref) {
      return userBefore.get(ref.threadId, ref.nodeId);
    },
    recent(from, to, limit) {
      return recentStmt.all(from, to, limit).map(toRef);
    },
  };
  return m;
}
