import {
  type Clock,
  type EventBus,
  THREAD_KIND_NODE as SHARED_THREAD_KIND_NODE,
  type SlotId,
  type SqlDb,
  THREAD_IDS,
  type Thread,
  ThreadCreate,
  type ThreadKind,
} from '@opentruffle/shared';
import { keep, parseJson } from './util.js';

interface ThreadRow {
  id: number;
  kind: ThreadKind;
  title: string | null;
  parent_thread_id: number | null;
  parent_node_id: number | null;
  card_id: string | null;
  hidden: number;
  last_read_node_id: number | null;
  latest_node_id: number | null;
  slot_hint: number | null;
  created_at: number;
  updated_at: number;
}

export interface ThreadState {
  thread_id: number;
  reset_node_id: number | null;
  inlined_tools: string[];
  slot_restore: string | null;
  digest_seq: number | null;
}

interface ThreadStateRow {
  thread_id: number;
  reset_node_id: number | null;
  inlined_tools: string;
  slot_restore: string | null;
  digest_seq: number | null;
}

export class ThreadError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'ThreadError';
  }
}

/** `thread_kind` of every Convo thread (shared THREAD_KIND_NODE: the node store backend). */
export const THREAD_KIND_NODE = SHARED_THREAD_KIND_NODE;

/**
 * Thread JSON as the agent serves it: the shared Thread with the derived client fields
 * (`has_unread`, `thread_kind`) always set.
 */
export type ThreadJson = Thread & Required<Pick<Thread, 'has_unread' | 'thread_kind'>>;

/** Threads that never appear in the Convo list unless `include_hidden` (C3). */
const ALWAYS_HIDDEN: readonly ThreadKind[] = ['bulletin', 'system', 'private'];

/** The `threads` table plus the agent's per-thread state (§3.1: only the agent writes `threads`). */
export class ThreadStore {
  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly bus: EventBus,
    /** Whether a run is active on a thread (derived `running` flag). */
    private readonly isRunning: (threadId: number) => boolean,
  ) {}

  private toThread(r: ThreadRow): ThreadJson {
    const unread = this.db
      .prepare<{ n: number }>(
        `SELECT COUNT(*) AS n FROM nodes WHERE thread_id = ? AND id > ? AND role = 'assistant' AND kind = 'message'
           AND status <> 'streaming'`,
      )
      .get(r.id, r.last_read_node_id ?? 0);
    const unreadCount = unread?.n ?? 0;
    return {
      id: r.id,
      kind: r.kind,
      thread_kind: THREAD_KIND_NODE,
      title: r.title,
      parent_thread_id: r.parent_thread_id,
      parent_node_id: r.parent_node_id,
      card_id: r.card_id,
      hidden: r.hidden === 1,
      last_read_node_id: r.last_read_node_id,
      latest_node_id: r.latest_node_id,
      unread_count: unreadCount,
      has_unread: unreadCount > 0,
      slot_hint: r.slot_hint === null ? null : (r.slot_hint as SlotId),
      running: this.isRunning(r.id),
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  get(id: number): ThreadJson | undefined {
    const r = this.db.prepare<ThreadRow>('SELECT * FROM threads WHERE id = ?').get(id);
    return r ? this.toThread(r) : undefined;
  }

  require(id: number): ThreadJson {
    const t = this.get(id);
    if (!t) throw new ThreadError('not_found', `thread ${id} not found`);
    return t;
  }

  list(o: { includeHidden?: boolean } = {}): ThreadJson[] {
    const rows = this.db.prepare<ThreadRow>('SELECT * FROM threads ORDER BY updated_at DESC, id ASC').all();
    return rows
      .filter((r) => o.includeHidden || (r.hidden === 0 && !ALWAYS_HIDDEN.includes(r.kind)))
      .map((r) => this.toThread(r));
  }

  find(q: { card_id?: string; kind?: ThreadKind }): ThreadJson | undefined {
    const where: string[] = [];
    const vals: unknown[] = [];
    if (q.card_id !== undefined) {
      where.push('card_id = ?');
      vals.push(q.card_id);
    }
    if (q.kind !== undefined) {
      where.push('kind = ?');
      vals.push(q.kind);
    }
    const r = this.db
      .prepare<ThreadRow>(
        `SELECT * FROM threads ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id LIMIT 1`,
      )
      .get(...vals);
    return r ? this.toThread(r) : undefined;
  }

  create(input: ThreadCreate, inlinedTools: string[] = []): ThreadJson {
    const t = ThreadCreate.parse(input);
    let parentThreadId = t.parent_thread_id ?? null;
    if (t.parent_node_id !== undefined) {
      const parent = this.db
        .prepare<{ thread_id: number }>('SELECT thread_id FROM nodes WHERE id = ?')
        .get(t.parent_node_id);
      if (!parent) throw new ThreadError('invalid', `parent node ${t.parent_node_id} not found`);
      if (parent.thread_id === THREAD_IDS.private) {
        throw new ThreadError('invalid', 'a private chat cannot be branched');
      }
      parentThreadId ??= parent.thread_id;
    }
    if (parentThreadId !== null && !this.get(parentThreadId)) {
      throw new ThreadError('invalid', `parent thread ${parentThreadId} not found`);
    }
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `INSERT INTO threads(kind, title, parent_thread_id, parent_node_id, card_id, hidden, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.kind,
        t.title ?? null,
        parentThreadId,
        t.parent_node_id ?? null,
        t.card_id ?? null,
        t.hidden ? 1 : 0,
        now,
        now,
      );
    const id = Number(res.lastInsertRowid);
    this.setState(id, { inlined_tools: inlinedTools });
    return this.emitUpdated(id);
  }

  update(
    id: number,
    patch: Partial<{ title: string | null; hidden: boolean; last_read_node_id: number | null }>,
    o: { touch?: boolean } = {},
  ): ThreadJson {
    this.require(id);
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (patch.title !== undefined) {
      sets.push('title = ?');
      vals.push(patch.title);
    }
    if (patch.hidden !== undefined) {
      sets.push('hidden = ?');
      vals.push(patch.hidden ? 1 : 0);
    }
    if (patch.last_read_node_id !== undefined) {
      sets.push('last_read_node_id = ?');
      vals.push(patch.last_read_node_id);
    }
    if (o.touch !== false) {
      sets.push('updated_at = ?');
      vals.push(this.clock.now());
    }
    if (sets.length) this.db.prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.emitUpdated(id);
  }

  /** Mark read up to `nodeId` (default: the latest node). Never moves the marker backwards. */
  markRead(id: number, nodeId?: number): ThreadJson {
    const t = this.require(id);
    let target: number | null;
    if (nodeId !== undefined) {
      const row = this.db.prepare<{ thread_id: number }>('SELECT thread_id FROM nodes WHERE id = ?').get(nodeId);
      if (!row || row.thread_id !== id) {
        throw new ThreadError('invalid', `node ${nodeId} does not belong to thread ${id}`);
      }
      target = t.latest_node_id !== null ? Math.min(nodeId, t.latest_node_id) : null;
    } else {
      target = t.latest_node_id;
    }
    if (target === null || (t.last_read_node_id !== null && t.last_read_node_id >= target)) return t;
    return this.update(id, { last_read_node_id: target }, { touch: false });
  }

  emitUpdated(id: number): ThreadJson {
    const thread = this.require(id);
    this.bus.emit('thread.updated', { thread }, keep(id));
    return thread;
  }

  state(id: number): ThreadState {
    const r = this.db.prepare<ThreadStateRow>('SELECT * FROM agent_thread_state WHERE thread_id = ?').get(id);
    return {
      thread_id: id,
      reset_node_id: r?.reset_node_id ?? null,
      inlined_tools: parseJson<string[]>(r?.inlined_tools, []),
      slot_restore: r?.slot_restore ?? null,
      digest_seq: r?.digest_seq ?? null,
    };
  }

  setState(id: number, patch: Partial<Omit<ThreadState, 'thread_id'>>): ThreadState {
    const cur = this.state(id);
    const next = { ...cur, ...patch };
    this.db
      .prepare(
        `INSERT INTO agent_thread_state(thread_id, reset_node_id, inlined_tools, slot_restore, digest_seq, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET reset_node_id = excluded.reset_node_id,
           inlined_tools = excluded.inlined_tools, slot_restore = excluded.slot_restore,
           digest_seq = excluded.digest_seq, updated_at = excluded.updated_at`,
      )
      .run(
        id,
        next.reset_node_id,
        JSON.stringify(next.inlined_tools),
        next.slot_restore,
        next.digest_seq,
        this.clock.now(),
      );
    return next;
  }

  /** Hard reset: delete a thread's nodes, runs and their retrieval chunks (D9 `convo reset --hard`). */
  purge(id: number): void {
    const tx = this.db.transaction(() => {
      const nodeIds = this.db
        .prepare<{ id: number }>('SELECT id FROM nodes WHERE thread_id = ?')
        .all(id)
        .map((r) => String(r.id));
      for (let i = 0; i < nodeIds.length; i += 500) {
        const chunk = nodeIds.slice(i, i + 500);
        const marks = chunk.map(() => '?').join(',');
        const chunkIds = this.db
          .prepare<{ id: number }>(`SELECT id FROM chunks WHERE owner_type = 'node' AND owner_id IN (${marks})`)
          .all(...chunk)
          .map((r) => r.id);
        if (chunkIds.length) {
          const cm = chunkIds.map(() => '?').join(',');
          this.db.prepare(`DELETE FROM chunks_vec WHERE rowid IN (${cm})`).run(...chunkIds);
          this.db.prepare(`DELETE FROM chunks WHERE id IN (${cm})`).run(...chunkIds);
        }
        this.db.prepare(`DELETE FROM node_attachments WHERE node_id IN (${marks})`).run(...chunk.map(Number));
      }
      const runIds = this.db
        .prepare<{ id: string }>('SELECT id FROM runs WHERE thread_id = ?')
        .all(id)
        .map((r) => r.id);
      for (const r of runIds) {
        this.db.prepare('DELETE FROM run_steps WHERE run_id = ?').run(r);
        this.db.prepare('DELETE FROM run_retries WHERE run_id = ? OR retry_of = ?').run(r, r);
      }
      this.db.prepare('DELETE FROM runs WHERE thread_id = ?').run(id);
      this.db.prepare('DELETE FROM approvals WHERE thread_id = ?').run(id);
      this.db.prepare('DELETE FROM nodes WHERE thread_id = ?').run(id);
      this.db
        .prepare('UPDATE threads SET latest_node_id = NULL, last_read_node_id = NULL, updated_at = ? WHERE id = ?')
        .run(this.clock.now(), id);
      this.setState(id, { reset_node_id: null, slot_restore: null });
    });
    tx();
    if (id !== THREAD_IDS.private) return;
    // A private chat leaves nothing: not which tools it used, nor its rows in the write-ahead log.
    this.db.prepare("DELETE FROM audit_log WHERE json_extract(details, '$.thread_id') = ?").run(id);
    this.db.pragma('wal_checkpoint(TRUNCATE)');
  }
}

export const isBuiltinThread = (id: number): boolean => (Object.values(THREAD_IDS) as number[]).includes(id);
