import type {
  AttachmentMeta,
  Clock,
  EventBus,
  JsonObject,
  Node,
  NodeDraft,
  NodeKind,
  NodeRole,
  NodeStatus,
  SqlDb,
} from '@opentruffle/shared';
import { keep, parseJsonObject } from './util.js';

/** Raw `nodes` row. */
export interface NodeRow {
  id: number;
  thread_id: number;
  run_id: string | null;
  role: NodeRole;
  kind: NodeKind;
  content: string;
  data: string | null;
  reply_to: number | null;
  status: NodeStatus;
  pending_user_response: number;
  covers_from: number | null;
  covers_to: number | null;
  tokens: number | null;
  source_app: string | null;
  source_uri: string | null;
  occurred_at: number | null;
  created_at: number;
}

interface AttachmentRow {
  node_id: number;
  id: string;
  mime: string;
  bytes: number;
  filename: string | null;
  caption: string | null;
  thumb_id: string | null;
  created_at: number;
}

export function rowToNode(r: NodeRow, attachments?: AttachmentMeta[]): Node {
  const node: Node = {
    id: r.id,
    thread_id: r.thread_id,
    run_id: r.run_id,
    role: r.role,
    kind: r.kind,
    content: r.content,
    data: parseJsonObject(r.data),
    reply_to: r.reply_to,
    status: r.status,
    pending_user_response: r.pending_user_response === 1,
    covers_from: r.covers_from,
    covers_to: r.covers_to,
    tokens: r.tokens,
    source_app: r.source_app,
    source_uri: r.source_uri,
    occurred_at: r.occurred_at,
    created_at: r.created_at,
  };
  if (attachments && attachments.length > 0) node.attachments = attachments;
  return node;
}

/**
 * Position of a node in the assembled context. Nodes are ordered by id, except nodes that were
 * stored while a run was busy (steer/queue messages, context appended mid-run): they are
 * delivered at the next step boundary and ordered right after the node that was newest then
 * (`data.injected_after`), so they never land between an assistant turn and its tool results.
 */
export function renderKey(n: Pick<Node, 'id' | 'data'>): number {
  const after = n.data?.injected_after;
  return typeof after === 'number' ? after + 0.5 : n.id;
}

export const byRenderKey = (a: Pick<Node, 'id' | 'data'>, b: Pick<Node, 'id' | 'data'>): number =>
  renderKey(a) - renderKey(b) || a.id - b.id;

export interface NodeInsert extends Omit<NodeDraft, 'data' | 'status'> {
  data?: JsonObject | null;
  status?: NodeStatus;
}

export type NodePatch = Partial<
  Pick<Node, 'content' | 'data' | 'status' | 'pending_user_response' | 'tokens' | 'covers_from' | 'covers_to'>
>;

/** The `nodes` table: the global store every thread writes to (§3.3). */
export class NodeStore {
  /** In-progress content of streaming nodes (GET /nodes/:id includes it, §3.4). */
  private readonly live = new Map<number, string>();

  constructor(
    private readonly db: SqlDb,
    private readonly clock: Clock,
    private readonly bus: EventBus,
  ) {}

  insert(threadId: number, d: NodeInsert, o: { emit?: boolean } = {}): Node {
    const now = this.clock.now();
    const res = this.db
      .prepare(
        `INSERT INTO nodes(thread_id, run_id, role, kind, content, data, reply_to, status, pending_user_response,
           covers_from, covers_to, tokens, source_app, source_uri, occurred_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        threadId,
        d.run_id ?? null,
        d.role,
        d.kind,
        d.content ?? '',
        d.data ? JSON.stringify(d.data) : null,
        d.reply_to ?? null,
        d.status ?? 'ok',
        d.pending_user_response ? 1 : 0,
        d.covers_from ?? null,
        d.covers_to ?? null,
        d.tokens ?? null,
        d.source_app ?? null,
        d.source_uri ?? null,
        d.occurred_at ?? null,
        now,
      );
    const id = Number(res.lastInsertRowid);
    if (d.attachment_ids?.length) {
      const link = this.db.prepare('INSERT OR IGNORE INTO node_attachments(node_id, attachment_id) VALUES (?, ?)');
      for (const a of d.attachment_ids) link.run(id, a);
    }
    this.db.prepare('UPDATE threads SET latest_node_id = ?, updated_at = ? WHERE id = ?').run(id, now, threadId);
    const node = this.get(id)!;
    if (o.emit !== false) this.bus.emit('node.created', { node }, keep(threadId));
    return node;
  }

  get(id: number): Node | undefined {
    const row = this.db.prepare<NodeRow>('SELECT * FROM nodes WHERE id = ?').get(id);
    if (!row) return undefined;
    return this.withLive(rowToNode(row, this.attachmentsFor([id]).get(id)));
  }

  getMany(ids: readonly number[]): Node[] {
    if (ids.length === 0) return [];
    const out: Node[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db
        .prepare<NodeRow>(`SELECT * FROM nodes WHERE id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk);
      out.push(...this.hydrate(rows));
    }
    return out.sort((a, b) => a.id - b.id);
  }

  /** Rows → nodes with attachments and live content. */
  hydrate(rows: NodeRow[]): Node[] {
    const atts = this.attachmentsFor(rows.map((r) => r.id));
    return rows.map((r) => this.withLive(rowToNode(r, atts.get(r.id))));
  }

  query(sql: string, ...params: unknown[]): Node[] {
    return this.hydrate(this.db.prepare<NodeRow>(sql).all(...params));
  }

  /** Thread history paged backwards by id (Main is infinite). */
  page(threadId: number, o: { before?: number; limit?: number }): { nodes: Node[]; hasMore: boolean } {
    const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare<NodeRow>(
        `SELECT * FROM nodes WHERE thread_id = ? ${o.before !== undefined ? 'AND id < ?' : ''} ORDER BY id DESC LIMIT ?`,
      )
      .all(...(o.before !== undefined ? [threadId, o.before, limit + 1] : [threadId, limit + 1]));
    const hasMore = rows.length > limit;
    return { nodes: this.hydrate(rows.slice(0, limit).reverse()), hasMore };
  }

  update(id: number, patch: NodePatch, event: 'node.updated' | 'node.completed' | null = 'node.updated'): Node {
    const sets: string[] = [];
    const vals: unknown[] = [];
    if (patch.content !== undefined) {
      sets.push('content = ?');
      vals.push(patch.content);
    }
    if (patch.data !== undefined) {
      sets.push('data = ?');
      vals.push(patch.data === null ? null : JSON.stringify(patch.data));
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      vals.push(patch.status);
    }
    if (patch.pending_user_response !== undefined) {
      sets.push('pending_user_response = ?');
      vals.push(patch.pending_user_response ? 1 : 0);
    }
    if (patch.tokens !== undefined) {
      sets.push('tokens = ?');
      vals.push(patch.tokens);
    }
    if (patch.covers_from !== undefined) {
      sets.push('covers_from = ?');
      vals.push(patch.covers_from);
    }
    if (patch.covers_to !== undefined) {
      sets.push('covers_to = ?');
      vals.push(patch.covers_to);
    }
    if (sets.length > 0) this.db.prepare(`UPDATE nodes SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    if (patch.content !== undefined || (patch.status !== undefined && patch.status !== 'streaming')) {
      this.live.delete(id);
    }
    const node = this.get(id);
    if (!node) throw new Error(`node ${id} not found`);
    if (event) this.bus.emit(event, { node }, keep(node.thread_id));
    return node;
  }

  /** Link attachments onto an existing node and emit `node.updated` with hydrated attachments. */
  attach(nodeId: number, attachmentIds: readonly string[], event: 'node.updated' | null = 'node.updated'): Node {
    if (attachmentIds.length > 0) {
      const link = this.db.prepare('INSERT OR IGNORE INTO node_attachments(node_id, attachment_id) VALUES (?, ?)');
      for (const a of attachmentIds) link.run(nodeId, a);
    }
    const node = this.get(nodeId);
    if (!node) throw new Error(`node ${nodeId} not found`);
    if (event && attachmentIds.length > 0) this.bus.emit(event, { node }, keep(node.thread_id));
    return node;
  }

  /** Merge `patch` into a node's data object. */
  patchData(id: number, patch: JsonObject, event: 'node.updated' | 'node.completed' | null = 'node.updated'): Node {
    const cur = this.get(id);
    if (!cur) throw new Error(`node ${id} not found`);
    return this.update(id, { data: { ...(cur.data ?? {}), ...patch } }, event);
  }

  appendLive(id: number, delta: string): void {
    this.live.set(id, (this.live.get(id) ?? '') + delta);
  }

  liveContent(id: number): string {
    return this.live.get(id) ?? '';
  }

  dropLive(id: number): void {
    this.live.delete(id);
  }

  private withLive(n: Node): Node {
    const buf = this.live.get(n.id);
    return buf !== undefined && n.status === 'streaming' ? { ...n, content: n.content + buf } : n;
  }

  attachmentsFor(nodeIds: readonly number[]): Map<number, AttachmentMeta[]> {
    const out = new Map<number, AttachmentMeta[]>();
    if (nodeIds.length === 0) return out;
    for (let i = 0; i < nodeIds.length; i += 500) {
      const chunk = nodeIds.slice(i, i + 500);
      const rows = this.db
        .prepare<AttachmentRow>(
          `SELECT na.node_id, a.* FROM node_attachments na JOIN attachments a ON a.id = na.attachment_id
           WHERE na.node_id IN (${chunk.map(() => '?').join(',')}) ORDER BY na.node_id, a.created_at, a.id`,
        )
        .all(...chunk);
      for (const r of rows) {
        const list = out.get(r.node_id) ?? [];
        list.push({
          id: r.id,
          mime: r.mime,
          bytes: r.bytes,
          filename: r.filename,
          caption: r.caption,
          thumb_id: r.thumb_id,
          created_at: r.created_at,
        });
        out.set(r.node_id, list);
      }
    }
    return out;
  }

  /** Highest node id of a thread, optionally ignoring pending (not yet delivered) nodes. */
  maxId(threadId: number, o: { excludePending?: boolean } = {}): number {
    const row = this.db
      .prepare<{ m: number | null }>(
        `SELECT MAX(id) AS m FROM nodes WHERE thread_id = ? ${o.excludePending ? "AND status <> 'pending'" : ''}`,
      )
      .get(threadId);
    return row?.m ?? 0;
  }

  pending(threadId: number): Node[] {
    return this.query(
      "SELECT * FROM nodes WHERE thread_id = ? AND status = 'pending' AND role IN ('user', 'context') ORDER BY id",
      threadId,
    );
  }
}
