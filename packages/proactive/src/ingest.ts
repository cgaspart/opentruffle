import {
  type ContextItem,
  ContextItemDraft,
  type ContextPriority,
  type ContextSink,
  JOB_TYPES,
  type TriageLabel,
} from '@opentruffle/shared';
import { z } from 'zod';
import type { ProactiveContext } from './context.js';
import { HOUR, MINUTE, parseJson, sha256 } from './util.js';

/**
 * Ingest (§4.8): every background source (built-in connector cycles, container app JSONL,
 * `POST /apps/context`, IMAP IDLE, webhooks) lands here through ContextSink.submit. Items are
 * upserted into `context_items` (deduped by app, connection and external id), indexed for
 * retrieval, and scheduled for triage: within TRIAGE_BATCH_DELAY_MS so items batch up, or
 * immediately for high/urgent priority.
 *
 * Items without an external id get a synthetic one from their content hash, bounded in time so
 * a re-sent cycle collapses but a real repeat ("Front door left open" again tomorrow) is new:
 * with `occurred_at` the key is hash + occurred_at (the same event re-sent); without it, an
 * identical item ingested within CONTENT_DEDUPE_WINDOW_MS is the same item, otherwise a new one.
 */

export const TRIAGE_BATCH_DELAY_MS = 2 * MINUTE;
/** Identical items without external id or occurred_at count as one within this window. */
export const CONTENT_DEDUPE_WINDOW_MS = 6 * HOUR;
export const TRIAGE_DEDUPE = JOB_TYPES.triage;
export const TRIAGE_NOW_DEDUPE = `${JOB_TYPES.triage}:now`;

export class ContextValidationError extends Error {
  override name = 'ContextValidationError';
}

interface ItemRow {
  id: string;
  app_id: string;
  connection_id: string | null;
  external_id: string | null;
  content: string;
  uris: string;
  priority: ContextPriority;
  occurred_at: number | null;
  ingested_at: number;
  triage: TriageLabel;
  triaged_at: number | null;
  node_id: number | null;
  content_hash: string | null;
}

const COLS =
  'id, app_id, connection_id, external_id, content, uris, priority, occurred_at, ingested_at, triage, triaged_at, node_id, content_hash';

export function rowToItem(r: ItemRow): ContextItem {
  return {
    id: r.id,
    app_id: r.app_id,
    connection_id: r.connection_id,
    external_id: r.external_id,
    content: r.content,
    uris: parseJson<string[]>(r.uris, []),
    priority: r.priority,
    occurred_at: r.occurred_at,
    ingested_at: r.ingested_at,
    triage: r.triage,
    triaged_at: r.triaged_at,
    node_id: r.node_id,
  };
}

export type IngestResult = { op: 'created' | 'updated' | 'unchanged'; item: ContextItem };

export interface Ingest extends ContextSink {
  /** submit() with the outcome (tests, apps' HTTP route). */
  ingest(draft: ContextItemDraft): IngestResult;
  get(id: string): ContextItem | undefined;
  /** Items of a connection, newest first (onboarding research). */
  byConnection(connectionId: string, o?: { since?: number; limit?: number }): ContextItem[];
  /** Make sure a triage job is queued (soon, or now). */
  scheduleTriage(urgent: boolean): void;
}

export function createIngest(ctx: ProactiveContext): Ingest {
  const { db, clock, jobs, log, retriever } = ctx;

  const get = (id: string): ContextItem | undefined => {
    const r = db.prepare<ItemRow>(`SELECT ${COLS} FROM context_items WHERE id = ?`).get(id);
    return r ? rowToItem(r) : undefined;
  };

  const scheduleTriage = (urgent: boolean) => {
    if (urgent) {
      jobs.enqueue(JOB_TYPES.triage, { urgent: true }, { dedupeKey: TRIAGE_NOW_DEDUPE, priority: 80 });
    } else {
      jobs.enqueue(
        JOB_TYPES.triage,
        {},
        { dedupeKey: TRIAGE_DEDUPE, runAt: clock.now() + TRIAGE_BATCH_DELAY_MS, priority: 40 },
      );
    }
  };

  const index = (item: ContextItem) => {
    try {
      retriever.index({ type: 'context_item', id: item.id }, item.content, item.occurred_at ?? item.ingested_at);
    } catch (err) {
      log.warn('context item indexing failed', { item: item.id, err: String(err) });
    }
  };

  /** The time-bounded content key of an item without external id (see the module comment). */
  const syntheticId = (
    appId: string,
    connectionId: string | null,
    hash: string,
    occurredAt: number | null,
    now: number,
  ): string => {
    const h = `sha256:${hash.slice(0, 32)}`;
    if (occurredAt !== null) return `${h}:${occurredAt}`;
    const recent = db
      .prepare<{ external_id: string }>(
        `SELECT external_id FROM context_items
         WHERE app_id = ? AND connection_id IS ? AND content_hash = ? AND occurred_at IS NULL
           AND external_id LIKE 'sha256:%' AND ingested_at >= ?
         ORDER BY ingested_at DESC LIMIT 1`,
      )
      .get(appId, connectionId, hash, now - CONTENT_DEDUPE_WINDOW_MS);
    return recent?.external_id ?? `${h}:i${now}`;
  };

  const ingest = (input: ContextItemDraft): IngestResult => {
    const r = ContextItemDraft.safeParse(input);
    if (!r.success) throw new ContextValidationError(`invalid context item: ${z.prettifyError(r.error)}`);
    const d = r.data;
    const content = d.content.trim();
    if (!content) throw new ContextValidationError('invalid context item: content is empty');
    const hash = sha256(content);
    const connectionId = d.connection_id ?? null;
    const now = clock.now();

    const result = db.transaction((): IngestResult => {
      const externalId = d.external_id ?? syntheticId(d.app_id, connectionId, hash, d.occurred_at ?? null, now);
      const existing = db
        .prepare<ItemRow>(
          `SELECT ${COLS} FROM context_items WHERE app_id = ? AND connection_id IS ? AND external_id = ?`,
        )
        .get(d.app_id, connectionId, externalId);
      if (existing) {
        const sameContent = existing.content_hash === hash || existing.content === content;
        const priorityRaised = rankOf(d.priority) > rankOf(existing.priority);
        if (sameContent && !priorityRaised) return { op: 'unchanged', item: rowToItem(existing) };
        // Changed content is new information: it goes through triage again.
        db.prepare(
          `UPDATE context_items SET content = ?, uris = ?, priority = ?, occurred_at = COALESCE(?, occurred_at),
             content_hash = ?, triage = 'pending', triaged_at = NULL, triage_attempts = 0
           WHERE id = ?`,
        ).run(
          content,
          JSON.stringify(d.uris),
          rankOf(d.priority) >= rankOf(existing.priority) ? d.priority : existing.priority,
          d.occurred_at ?? null,
          hash,
          existing.id,
        );
        return { op: 'updated', item: get(existing.id)! };
      }
      const id = ctx.newId();
      db.prepare(
        `INSERT INTO context_items(id, app_id, connection_id, external_id, content, uris, priority, occurred_at,
           ingested_at, triage, content_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      ).run(
        id,
        d.app_id,
        connectionId,
        externalId,
        content,
        JSON.stringify(d.uris),
        d.priority,
        d.occurred_at ?? null,
        now,
        hash,
      );
      return { op: 'created', item: get(id)! };
    })();

    if (result.op !== 'unchanged') {
      index(result.item);
      scheduleTriage(result.item.priority === 'high' || result.item.priority === 'urgent');
    }
    return result;
  };

  return {
    ingest,
    async submit(item) {
      ingest(item);
    },
    get,
    byConnection(connectionId, o = {}) {
      return db
        .prepare<ItemRow>(
          `SELECT ${COLS} FROM context_items WHERE connection_id = ? AND COALESCE(occurred_at, ingested_at) >= ?
           ORDER BY COALESCE(occurred_at, ingested_at) DESC LIMIT ?`,
        )
        .all(connectionId, o.since ?? 0, o.limit ?? 1000)
        .map(rowToItem);
    },
    scheduleTriage,
  };
}

const PRIORITY_RANK: Record<ContextPriority, number> = { low: 0, normal: 1, high: 2, urgent: 3 };
export const rankOf = (p: ContextPriority): number => PRIORITY_RANK[p];
