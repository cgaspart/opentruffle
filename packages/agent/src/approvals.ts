import type {
  Approval,
  ApprovalDraft,
  ApprovalState,
  Clock,
  EventBus,
  ReviewerVerdict,
  SqlDb,
} from '@opentruffle/shared';
import { parseJson } from './util.js';

interface ApprovalRow {
  id: string;
  run_id: string | null;
  thread_id: number | null;
  node_id: number | null;
  card_id: string | null;
  tool: string;
  args: string;
  connection_id: string | null;
  reason: string | null;
  reviewer_verdict: string | null;
  state: ApprovalState;
  created_at: number;
  decided_at: number | null;
  note: string | null;
}

const rowToApproval = (r: ApprovalRow): Approval => ({
  id: r.id,
  run_id: r.run_id,
  thread_id: r.thread_id,
  node_id: r.node_id,
  card_id: r.card_id,
  tool: r.tool,
  args: parseJson<unknown>(r.args, null),
  connection_id: r.connection_id,
  reason: r.reason,
  reviewer_verdict: parseJson<ReviewerVerdict | null>(r.reviewer_verdict, null),
  state: r.state,
  created_at: r.created_at,
  decided_at: r.decided_at,
  note: r.note,
});

export class ApprovalError extends Error {
  constructor(
    readonly code: 'not_found' | 'conflict',
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalError';
  }
}

/** The `approvals` table (C15, §4.3). */
export class ApprovalStore {
  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly bus: EventBus,
  ) {}

  create(
    id: string,
    draft: ApprovalDraft,
    o: { runId?: string | null; threadId?: number | null; nodeId?: number | null },
  ): Approval {
    this.db
      .prepare(
        `INSERT INTO approvals(id, run_id, thread_id, node_id, card_id, tool, args, connection_id, reason,
           reviewer_verdict, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        id,
        o.runId ?? null,
        o.threadId ?? null,
        o.nodeId ?? null,
        draft.card_id ?? null,
        draft.tool,
        JSON.stringify(draft.args ?? null),
        draft.connection_id ?? null,
        draft.reason,
        draft.reviewer_verdict ? JSON.stringify(draft.reviewer_verdict) : null,
        this.clock.now(),
      );
    return this.get(id)!;
  }

  emitCreated(a: Approval): void {
    this.bus.emit('approval.created', { approval: a });
  }

  get(id: string): Approval | undefined {
    const r = this.db.prepare<ApprovalRow>('SELECT * FROM approvals WHERE id = ?').get(id);
    return r ? rowToApproval(r) : undefined;
  }

  setNode(id: string, nodeId: number): Approval {
    this.db.prepare('UPDATE approvals SET node_id = ? WHERE id = ?').run(nodeId, id);
    return this.get(id)!;
  }

  /** `GET /approvals`: newest first, filtered. */
  list(q: { state?: ApprovalState; threadId?: number; runId?: string; limit?: number } = {}): Approval[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.state) {
      where.push('state = ?');
      args.push(q.state);
    }
    if (q.threadId !== undefined) {
      where.push('thread_id = ?');
      args.push(q.threadId);
    }
    if (q.runId) {
      where.push('run_id = ?');
      args.push(q.runId);
    }
    return this.db
      .prepare<ApprovalRow>(
        `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...args, Math.min(Math.max(q.limit ?? 100, 1), 500))
      .map(rowToApproval);
  }

  forRun(runId: string, state?: ApprovalState): Approval[] {
    return this.db
      .prepare<ApprovalRow>(
        `SELECT * FROM approvals WHERE run_id = ? ${state ? 'AND state = ?' : ''} ORDER BY created_at, rowid`,
      )
      .all(...(state ? [runId, state] : [runId]))
      .map(rowToApproval);
  }

  /** Record a decision. Throws ApprovalError when missing or already decided. */
  decide(id: string, decision: 'approve' | 'reject', note?: string): Approval {
    const tx = this.db.transaction(() => {
      const cur = this.get(id);
      if (!cur) throw new ApprovalError('not_found', `approval ${id} not found`);
      if (cur.state !== 'pending') throw new ApprovalError('conflict', `approval ${id} is already ${cur.state}`);
      const res = this.db
        .prepare("UPDATE approvals SET state = ?, decided_at = ?, note = ? WHERE id = ? AND state = 'pending'")
        .run(decision === 'approve' ? 'approved' : 'rejected', this.clock.now(), note ?? null, id);
      if (res.changes !== 1) throw new ApprovalError('conflict', `approval ${id} is no longer pending`);
      return this.get(id)!;
    });
    const a = tx.immediate();
    this.bus.emit('approval.decided', { approval: a });
    return a;
  }

  /** Expire pending approvals of a run (interrupt while parked). */
  expireForRun(runId: string): Approval[] {
    const expired: Approval[] = [];
    const tx = this.db.transaction(() => {
      const pending = this.forRun(runId, 'pending');
      const now = this.clock.now();
      for (const p of pending) {
        const res = this.db
          .prepare("UPDATE approvals SET state = 'expired', decided_at = ? WHERE id = ? AND state = 'pending'")
          .run(now, p.id);
        if (res.changes === 1) expired.push(this.get(p.id)!);
      }
    });
    tx.immediate();
    for (const a of expired) this.bus.emit('approval.decided', { approval: a });
    return expired;
  }
}
