import type { NodeKind, NodeRole, SearchHit, SqlDb } from '@opentruffle/shared';
import { escapeHtml } from './util.js';

const MARK_OPEN = '\u0001';
const MARK_CLOSE = '\u0002';

/**
 * An FTS5 query for free text: every word must match (prefix match), quoted so user input can
 * never be read as FTS syntax. Null when the text has no searchable words.
 */
export function ftsQuery(q: string): string | null {
  const ws = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 16);
  if (ws.length === 0) return null;
  return ws.map((w) => `"${w.replace(/"/g, '""')}"*`).join(' ');
}

/** Escape a raw FTS snippet and turn its sentinel markers into `<mark>` (SearchHit.snippet contract). */
export function highlight(snippet: string): string {
  return escapeHtml(snippet).replaceAll(MARK_OPEN, '<mark>').replaceAll(MARK_CLOSE, '</mark>');
}

export interface SearchOpts {
  thread?: number;
  from?: number;
  to?: number;
  limit?: number;
}

interface HitRow {
  id: number;
  thread_id: number;
  role: NodeRole;
  kind: NodeKind;
  created_at: number;
  title: string | null;
  snip: string;
  rank: number;
}

/** Convo search over user and assistant messages of every thread (C13, `GET /search`). */
export class Search {
  constructor(private readonly db: SqlDb) {}

  search(q: string, o: SearchOpts = {}): SearchHit[] {
    const match = ftsQuery(q);
    if (!match) return [];
    const where: string[] = ['nodes_fts MATCH ?', "n.status <> 'pending'"];
    const vals: unknown[] = [match];
    if (o.thread !== undefined) {
      where.push('n.thread_id = ?');
      vals.push(o.thread);
    }
    if (o.from !== undefined) {
      where.push('n.created_at >= ?');
      vals.push(o.from);
    }
    if (o.to !== undefined) {
      where.push('n.created_at <= ?');
      vals.push(o.to);
    }
    const limit = Math.min(Math.max(o.limit ?? 20, 1), 100);
    const rows = this.db
      .prepare<HitRow>(
        `SELECT n.id, n.thread_id, n.role, n.kind, n.created_at, t.title,
           snippet(nodes_fts, 0, char(1), char(2), '…', 16) AS snip, bm25(nodes_fts) AS rank
         FROM nodes_fts JOIN nodes n ON n.id = nodes_fts.rowid LEFT JOIN threads t ON t.id = n.thread_id
         WHERE ${where.join(' AND ')} ORDER BY rank, n.id DESC LIMIT ?`,
      )
      .all(...vals, limit);
    return rows.map((r) => ({
      node_id: r.id,
      thread_id: r.thread_id,
      thread_title: r.title,
      role: r.role,
      kind: r.kind,
      snippet: highlight(r.snip),
      rank: r.rank,
      created_at: r.created_at,
    }));
  }

  /** Plain-text hits for the model (history_search): `[n:id]` anchors, no HTML. */
  searchText(q: string, o: SearchOpts = {}): { node_id: number; thread_id: number; text: string }[] {
    return this.search(q, o).map((h) => ({
      node_id: h.node_id,
      thread_id: h.thread_id,
      text: h.snippet
        .replaceAll('<mark>', '')
        .replaceAll('</mark>', '')
        .replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) =>
          e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : "'",
        ),
    }));
  }
}
