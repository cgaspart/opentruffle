import type { CauseKind, Insight, InsightChange, InsightOp, InsightScope } from '@opentruffle/shared';
import { emitChanged, type MemoryContext } from './context.js';
import { MemoryNotFoundError } from './repo.js';
import { parseIdArray, placeholders, uniq } from './util.js';

export interface InsightRow {
  id: string;
  text: string;
  scope: InsightScope;
  scope_ref: string | null;
  created_at: number;
  updated_at: number;
  retired_at: number | null;
}

interface ChangeRow {
  id: string;
  insight_id: string;
  op: InsightOp;
  before_text: string | null;
  after_text: string | null;
  cause_kind: CauseKind;
  cause_node_ids: string;
  created_at: number;
  dreamed_in: string | null;
}

export const toInsight = (r: InsightRow): Insight => ({ ...r });

const toChange = (r: ChangeRow): InsightChange => ({
  id: r.id,
  insight_id: r.insight_id,
  op: r.op,
  before_text: r.before_text,
  after_text: r.after_text,
  cause_kind: r.cause_kind,
  cause_node_ids: parseIdArray(r.cause_node_ids),
  created_at: r.created_at,
  dreamed_in: r.dreamed_in,
});

export interface InsightCause {
  kind: CauseKind;
  nodeIds?: number[] | undefined;
}

export interface Insights {
  get(id: string): Insight | undefined;
  list(o?: { scope?: InsightScope; includeRetired?: boolean }): Insight[];
  /**
   * Point-in-time insight set (§4.4, Dream): insights that existed at `ts` and were not yet
   * retired, with the text they had then (reconstructed from `insight_changes`), most
   * recently revised first.
   */
  asOf(ts: number, scope?: InsightScope): Insight[];
  create(d: { text: string; scope: InsightScope; scope_ref?: string | null }, cause: InsightCause): Insight;
  /** Revise text and/or scope; writes an `update` change. A no-op revision writes nothing. */
  update(
    id: string,
    patch: { text?: string; scope?: InsightScope; scope_ref?: string | null },
    cause: InsightCause,
  ): Insight;
  retire(id: string, cause: InsightCause): Insight;
  changes(o?: { undreamed?: boolean; since?: number; limit?: number; insightId?: string }): InsightChange[];
  markDreamed(changeIds: string[], dreamId: string): void;
}

export function createInsights(ctx: MemoryContext): Insights {
  const { db } = ctx;
  const stmt = {
    get: db.prepare<InsightRow>('SELECT * FROM insights WHERE id = ?'),
    insert: db.prepare(
      'INSERT INTO insights(id, text, scope, scope_ref, created_at, updated_at, retired_at) VALUES (?, ?, ?, ?, ?, ?, NULL)',
    ),
    update: db.prepare('UPDATE insights SET text = ?, scope = ?, scope_ref = ?, updated_at = ? WHERE id = ?'),
    retire: db.prepare('UPDATE insights SET retired_at = ?, updated_at = ? WHERE id = ?'),
    change: db.prepare(
      `INSERT INTO insight_changes(id, insight_id, op, before_text, after_text, cause_kind, cause_node_ids, created_at, dreamed_in)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ),
    asOf: db.prepare<
      InsightRow & { text_asof: string | null; updated_asof: number | null; before_next: string | null }
    >(
      `SELECT i.*,
         (SELECT c.after_text FROM insight_changes c WHERE c.insight_id = i.id AND c.created_at <= :ts
            AND c.op <> 'retire' ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1) AS text_asof,
         (SELECT MAX(c.created_at) FROM insight_changes c WHERE c.insight_id = i.id AND c.created_at <= :ts
            AND c.op <> 'retire') AS updated_asof,
         (SELECT c.before_text FROM insight_changes c WHERE c.insight_id = i.id AND c.created_at > :ts
            ORDER BY c.created_at ASC, c.rowid ASC LIMIT 1) AS before_next
       FROM insights i
       WHERE i.created_at <= :ts AND (i.retired_at IS NULL OR i.retired_at > :ts)
         AND (:scope IS NULL OR i.scope = :scope)`,
    ),
  };

  const get = (id: string): Insight | undefined => {
    const r = stmt.get.get(id);
    return r ? toInsight(r) : undefined;
  };
  const must = (id: string): Insight => {
    const x = get(id);
    if (!x) throw new MemoryNotFoundError(`insight ${id} not found`);
    return x;
  };
  const writeChange = (
    insightId: string,
    op: InsightOp,
    before: string | null,
    after: string | null,
    cause: InsightCause,
    at: number,
  ) => {
    stmt.change.run(
      ctx.newId(),
      insightId,
      op,
      before,
      after,
      cause.kind,
      JSON.stringify(uniq(cause.nodeIds ?? [])),
      at,
    );
  };

  return {
    get,
    list(o = {}) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (o.scope) {
        where.push('scope = ?');
        args.push(o.scope);
      }
      if (!o.includeRetired) where.push('retired_at IS NULL');
      return db
        .prepare<InsightRow>(
          `SELECT * FROM insights ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC, id DESC`,
        )
        .all(...args)
        .map(toInsight);
    },
    asOf(ts, scope) {
      return stmt.asOf
        .all({ ts, scope: scope ?? null })
        .map((r) => {
          // Text as of ts: the last change at or before ts; for rows without a change history
          // before ts, the text before the first later change, else the stored text.
          const text = r.text_asof ?? r.before_next ?? r.text;
          return {
            id: r.id,
            text,
            scope: r.scope,
            scope_ref: r.scope_ref,
            created_at: r.created_at,
            updated_at: r.updated_asof ?? Math.min(r.updated_at, ts),
            retired_at: null,
          } satisfies Insight;
        })
        .sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? 1 : -1));
    },
    create(d, cause) {
      const id = ctx.newId();
      const now = ctx.clock.now();
      const text = d.text.trim();
      db.transaction(() => {
        stmt.insert.run(id, text, d.scope, d.scope_ref ?? null, now, now);
        writeChange(id, 'create', null, text, cause, now);
      })();
      emitChanged(ctx, { entity: 'insight', op: 'create', id, cause: cause.kind });
      return get(id)!;
    },
    update(id, patch, cause) {
      const cur = must(id);
      if (cur.retired_at !== null) throw new MemoryNotFoundError(`insight ${id} is retired`);
      const text = patch.text?.trim() ?? cur.text;
      const scope = patch.scope ?? cur.scope;
      const scopeRef = patch.scope_ref !== undefined ? patch.scope_ref : cur.scope_ref;
      if (text === cur.text && scope === cur.scope && scopeRef === cur.scope_ref) return cur;
      const now = ctx.clock.now();
      db.transaction(() => {
        stmt.update.run(text, scope, scopeRef, now, id);
        writeChange(id, 'update', cur.text, text, cause, now);
      })();
      emitChanged(ctx, { entity: 'insight', op: 'update', id, cause: cause.kind });
      return get(id)!;
    },
    retire(id, cause) {
      const cur = must(id);
      if (cur.retired_at !== null) return cur;
      const now = ctx.clock.now();
      db.transaction(() => {
        stmt.retire.run(now, now, id);
        writeChange(id, 'retire', cur.text, null, cause, now);
      })();
      emitChanged(ctx, { entity: 'insight', op: 'retire', id, cause: cause.kind });
      return get(id)!;
    },
    changes(o = {}) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (o.undreamed) where.push('dreamed_in IS NULL');
      if (o.since !== undefined) {
        where.push('created_at >= ?');
        args.push(o.since);
      }
      if (o.insightId) {
        where.push('insight_id = ?');
        args.push(o.insightId);
      }
      return db
        .prepare<ChangeRow>(
          `SELECT * FROM insight_changes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
           ORDER BY created_at ASC, rowid ASC LIMIT ?`,
        )
        .all(...args, o.limit ?? 1000)
        .map(toChange);
    },
    markDreamed(changeIds, dreamId) {
      if (changeIds.length === 0) return;
      db.transaction(() => {
        for (let i = 0; i < changeIds.length; i += 500) {
          const part = changeIds.slice(i, i + 500);
          db.prepare(`UPDATE insight_changes SET dreamed_in = ? WHERE id IN (${placeholders(part.length)})`).run(
            dreamId,
            ...part,
          );
        }
      })();
    },
  };
}
