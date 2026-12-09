import type { Memory, MemoryCreatedBy, MemoryKind, MemoryTrust, ProfileEntry, TagCount } from '@opentruffle/shared';
import { emitChanged, type MemoryContext } from './context.js';
import type { Entities } from './entities.js';
import { ftsQuery } from './fts.js';
import type { Indexer } from './indexer.js';
import { canModify } from './trust.js';
import { parseIdArray, parseStringArray, placeholders, uniq } from './util.js';

// ---------------------------------------------------------------------------
// Rows and mappers
// ---------------------------------------------------------------------------

export interface MemoryRow {
  id: string;
  text: string;
  tags: string;
  entity_ids: string;
  importance: number;
  source_node_ids: string | null;
  superseded_by: string | null;
  retired_at: number | null;
  retire_reason: string | null;
  created_by: MemoryCreatedBy;
  created_at: number;
  updated_at: number;
  kind: MemoryKind;
  valid_from: number | null;
  valid_to: number | null;
  confidence: number;
  trust: MemoryTrust;
}

export interface ProfileRow {
  id: string;
  key: string;
  value: string;
  source_node_ids: string | null;
  created_at: number;
  updated_at: number;
  retired_at: number | null;
  valid_from: number | null;
  valid_to: number | null;
  superseded_by: string | null;
  trust: MemoryTrust;
  retire_reason: string | null;
}

export const toMemory = (r: MemoryRow): Memory => ({
  id: r.id,
  kind: r.kind,
  text: r.text,
  tags: parseStringArray(r.tags),
  entity_ids: parseStringArray(r.entity_ids),
  importance: clamp01(r.importance),
  confidence: clamp01(r.confidence),
  trust: r.trust,
  valid_from: r.valid_from,
  valid_to: r.valid_to,
  source_node_ids: parseIdArray(r.source_node_ids),
  superseded_by: r.superseded_by,
  retired_at: r.retired_at,
  retire_reason: r.retire_reason,
  created_by: r.created_by,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export const toProfile = (r: ProfileRow): ProfileEntry => ({
  id: r.id,
  key: r.key,
  value: r.value,
  source_node_ids: parseIdArray(r.source_node_ids),
  valid_from: r.valid_from,
  valid_to: r.valid_to,
  superseded_by: r.superseded_by,
  trust: r.trust,
  created_at: r.created_at,
  updated_at: r.updated_at,
  retired_at: r.retired_at,
});

const clamp01 = (x: number): number => Math.min(1, Math.max(0, Number.isFinite(x) ? x : 0));

/**
 * Retire reasons that retract a row (it was wrong, not merely superseded): retracted rows are
 * never served as historical truth, even with a closed validity interval.
 */
export const RETRACTED_REASONS = ['corrected', 'deleted', 'incorrect', 'source deleted'] as const;
export const isRetracted = (r: { retired_at: number | null; valid_to: number | null; retire_reason: string | null }) =>
  r.retired_at !== null && (r.valid_to === null || RETRACTED_REASONS.some((x) => r.retire_reason === x));
/** `isRetracted` negated, as SQL over the row alias `a`. */
export const NOT_RETRACTED_SQL = (a: string) =>
  `(${a}.retired_at IS NULL OR (${a}.valid_to IS NOT NULL AND (${a}.retire_reason IS NULL OR ${a}.retire_reason NOT IN (${RETRACTED_REASONS.map((r) => `'${r}'`).join(', ')}))))`;

/** Normalized statement text for restatement checks. */
export const normText = (s: string): string =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

export interface MemoryDraft {
  text: string;
  kind?: MemoryKind | undefined;
  tags?: string[] | undefined;
  entity_ids?: string[] | undefined;
  importance?: number | undefined;
  confidence?: number | undefined;
  valid_from?: number | null | undefined;
  valid_to?: number | null | undefined;
  source_node_ids?: number[] | undefined;
  created_by: MemoryCreatedBy;
  trust: MemoryTrust;
}

export interface SupersedeOptions {
  /** When the change happened in the world (default now). */
  eventTs?: number | null | undefined;
  /** `superseded` (state change, default) or `corrected` (the old row was wrong). */
  reason?: 'superseded' | 'corrected';
  cause?: string;
}

export type ProfileSetResult =
  | { op: 'create' | 'update' | 'reinforce' | 'historical'; entry: ProfileEntry; previous?: ProfileEntry }
  | { op: 'blocked'; existing: ProfileEntry };

export interface ListMemoriesOptions {
  q?: string | undefined;
  tag?: string | undefined;
  includeRetired?: boolean | undefined;
  /** Only versions valid at this instant (bi-temporal `as_of`); retracted rows never. */
  asOf?: number | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
}

export class MemoryNotFoundError extends Error {
  override name = 'MemoryNotFoundError';
}

export class TrustBlockedError extends Error {
  override name = 'TrustBlockedError';
}

/** The row (or its chain head) is retired: it is never reopened or re-closed by an update. */
export class MemoryRetiredError extends Error {
  override name = 'MemoryRetiredError';
}

/** Renaming a profile entry to a key that already has a distinct active row. */
export class ProfileKeyConflictError extends Error {
  override name = 'ProfileKeyConflictError';
}

export interface Repo {
  // memories
  getMemory(id: string): Memory | undefined;
  memoriesByIds(ids: string[]): Memory[];
  /** The current (head) version of a memory's ADD-only chain. */
  headMemory(id: string): Memory | undefined;
  listMemories(o?: ListMemoriesOptions): { items: Memory[]; next_cursor: string | null };
  activeMemories(o?: { limit?: number; offset?: number; kind?: MemoryKind }): Memory[];
  createMemory(d: MemoryDraft): Memory;
  /**
   * ADD-only update: close the head of `id`'s chain (valid_to, retired_at, superseded_by) and
   * insert the new row. A state change dated before the head's valid_from (an out-of-order
   * event) is inserted as history behind the head instead, which stays current. Throws
   * MemoryRetiredError when the head is retired.
   */
  supersedeMemory(id: string, d: MemoryDraft, o?: SupersedeOptions): Memory;
  /** A restatement: bump confidence and updated_at, merge sources and tags. */
  reinforceMemory(id: string, o?: { sourceNodeIds?: number[]; tags?: string[]; confidence?: number }): Memory;
  /** Retire: `retract` leaves valid_to open (the row was wrong); otherwise valid_to closes. */
  retireMemory(id: string, reason: string, o?: { validTo?: number | null; retract?: boolean; cause?: string }): Memory;
  /** In-place metadata (tags, importance, entity ids, confidence): never the statement itself. */
  updateMemoryMeta(
    id: string,
    patch: { tags?: string[]; importance?: number; entity_ids?: string[]; confidence?: number },
  ): Memory;
  /** Hard delete (user request): the whole version chain, its chunks and links. */
  deleteMemory(id: string): boolean;
  tags(prefix?: string, limit?: number): TagCount[];

  // profile
  getProfile(id: string): ProfileEntry | undefined;
  activeProfile(): ProfileEntry[];
  listProfile(o?: { includeRetired?: boolean }): ProfileEntry[];
  activeProfileByKey(key: string): ProfileEntry | undefined;
  /** Upsert by key with ADD-only superseding and the trust gate. */
  setProfile(
    key: string,
    value: string,
    o: { trust: MemoryTrust; sourceNodeIds?: number[]; validFrom?: number | null; cause?: string },
  ): ProfileSetResult;
  /** ADD-only edit of one entry (key and/or value); out-of-order events land as history. */
  supersedeProfile(
    id: string,
    patch: { key?: string; value?: string },
    o: { trust: MemoryTrust; sourceNodeIds?: number[]; eventTs?: number | null; reason?: 'superseded' | 'corrected' },
  ): ProfileEntry;
  retireProfile(id: string, reason: string, o?: { retract?: boolean; validTo?: number | null }): ProfileEntry;
  deleteProfile(id: string): boolean;
}

/**
 * Where an out-of-order event at `t` belongs in an ADD-only chain ending at `head`: `next` is
 * the earliest version (walking back along the non-retracted predecessors) that starts after
 * `t`, `prev` the version before it (starting at or before `t`), if any.
 */
function placeInChain<
  T extends { id: string; retired_at: number | null; valid_to?: number | null; retire_reason?: string | null },
>(head: T, t: number, preds: (id: string) => T[], from: (x: T) => number): { next: T; prev: T | undefined } {
  const retracted = (x: T) =>
    isRetracted({
      retired_at: x.retired_at,
      valid_to: x.valid_to ?? null,
      retire_reason: x.retire_reason ?? null,
    });
  // Traverse *through* retracted (corrected/deleted/incorrect) predecessors so out-of-order
  // historical inserts still discover non-retracted ancestors and never create overlapping spans.
  const ancestors = (startId: string, seen: Set<string>): T[] => {
    const found: T[] = [];
    const stack = [...preds(startId)];
    const visited = new Set<string>(seen);
    while (stack.length) {
      const cur = stack.pop()!;
      if (visited.has(cur.id)) continue;
      visited.add(cur.id);
      if (retracted(cur)) stack.push(...preds(cur.id));
      else found.push(cur);
    }
    return found;
  };
  let next = head;
  const seen = new Set<string>([head.id]);
  for (;;) {
    const candidates = ancestors(next.id, seen);
    if (candidates.length === 0) return { next, prev: undefined };
    const prev = candidates.reduce((a, b) => (from(b) > from(a) ? b : a));
    if (from(prev) <= t) return { next, prev };
    seen.add(prev.id);
    next = prev;
  }
}

const encodeCursor = (createdAt: number, id: string) => Buffer.from(`${createdAt}:${id}`).toString('base64url');
function decodeCursor(c: string): { createdAt: number; id: string } | null {
  const s = Buffer.from(c, 'base64url').toString('utf8');
  const i = s.indexOf(':');
  if (i <= 0) return null;
  const createdAt = Number(s.slice(0, i));
  return Number.isFinite(createdAt) ? { createdAt, id: s.slice(i + 1) } : null;
}

export function createRepo(ctx: MemoryContext, indexer: Indexer, entities: Entities): Repo {
  const { db } = ctx;
  const m = {
    get: db.prepare<MemoryRow>('SELECT * FROM memories WHERE id = ?'),
    insert: db.prepare(
      `INSERT INTO memories(id, text, tags, entity_ids, importance, source_node_ids, superseded_by, retired_at,
         retire_reason, created_by, created_at, updated_at, kind, valid_from, valid_to, confidence, trust)
       VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    close: db.prepare(
      'UPDATE memories SET valid_to = ?, retired_at = ?, superseded_by = ?, retire_reason = ?, updated_at = ? WHERE id = ?',
    ),
    predecessors: db.prepare<{ id: string }>('SELECT id FROM memories WHERE superseded_by = ?'),
    /** Re-point a closed predecessor at an inserted historical row (interval shortened). */
    relink: db.prepare('UPDATE memories SET valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM memories WHERE id = ?'),
  };
  const p = {
    get: db.prepare<ProfileRow>('SELECT * FROM profile_entries WHERE id = ?'),
    insert: db.prepare(
      `INSERT INTO profile_entries(id, key, value, source_node_ids, created_at, updated_at, retired_at, valid_from,
         valid_to, superseded_by, trust, retire_reason)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, NULL)`,
    ),
    active: db.prepare<ProfileRow>(
      `SELECT * FROM profile_entries WHERE retired_at IS NULL AND (valid_to IS NULL OR valid_to > ?)
       ORDER BY created_at, id`,
    ),
    all: db.prepare<ProfileRow>('SELECT * FROM profile_entries ORDER BY created_at, id'),
    byKey: db.prepare<ProfileRow>(
      `SELECT * FROM profile_entries WHERE lower(key) = lower(?) AND retired_at IS NULL
         AND (valid_to IS NULL OR valid_to > ?) ORDER BY created_at DESC, id DESC LIMIT 1`,
    ),
    close: db.prepare(
      `UPDATE profile_entries SET valid_to = ?, retired_at = ?, superseded_by = ?, retire_reason = ?, updated_at = ?
       WHERE id = ?`,
    ),
    predecessors: db.prepare<{ id: string }>('SELECT id FROM profile_entries WHERE superseded_by = ?'),
    relink: db.prepare('UPDATE profile_entries SET valid_to = ?, superseded_by = ?, updated_at = ? WHERE id = ?'),
    del: db.prepare('DELETE FROM profile_entries WHERE id = ?'),
  };

  const getMemory = (id: string): Memory | undefined => {
    const r = m.get.get(id);
    return r ? toMemory(r) : undefined;
  };
  const getProfile = (id: string): ProfileEntry | undefined => {
    const r = p.get.get(id);
    return r ? toProfile(r) : undefined;
  };
  const mustMemory = (id: string): Memory => {
    const x = getMemory(id);
    if (!x) throw new MemoryNotFoundError(`memory ${id} not found`);
    return x;
  };
  const mustProfile = (id: string): ProfileEntry => {
    const x = getProfile(id);
    if (!x) throw new MemoryNotFoundError(`profile entry ${id} not found`);
    return x;
  };

  const indexMemory = (x: Memory) => indexer.index({ type: 'memory', id: x.id }, x.text, x.valid_from ?? x.created_at);
  const indexProfile = (x: ProfileEntry) =>
    indexer.index({ type: 'profile', id: x.id }, `${x.key}: ${x.value}`, x.valid_from ?? x.created_at);

  const linkEntities = (memId: string, entityIds: string[], from: number | null, to: number | null) => {
    for (const eid of uniq(entityIds)) {
      if (!entities.get(eid)) continue;
      entities.link(eid, 'memory', memId, 'about', { validFrom: from, validTo: to });
    }
  };

  const linkedEntities = db.prepare<{ entity_id: string }>(
    "SELECT DISTINCT entity_id FROM entity_links WHERE target_type = 'memory' AND target_id = ?",
  );
  const clearSummary = db.prepare(
    'UPDATE entities SET summary = NULL, updated_at = ? WHERE id = ? AND summary IS NOT NULL',
  );
  /**
   * An entity's summary is written from the memories linked to it, so it may restate a memory that
   * is being forgotten or retracted. Drop the summary of every entity linked to `memIds` (call
   * before their links are deleted); the weekly review writes it again from the memories that are
   * left. Returns the entities whose summary was dropped.
   */
  const dropSummaries = (memIds: string[], now: number): string[] => {
    const seen = new Set<string>();
    const changed: string[] = [];
    for (const id of memIds) {
      const linked = linkedEntities.all(id).map((r) => r.entity_id);
      for (const eid of [...linked, ...(getMemory(id)?.entity_ids ?? [])]) {
        if (seen.has(eid)) continue;
        seen.add(eid);
        if (clearSummary.run(now, eid).changes === 0) continue;
        entities.reindex(eid);
        changed.push(eid);
      }
    }
    return changed;
  };
  const emitSummariesDropped = (entityIds: string[]) => {
    for (const eid of entityIds) emitChanged(ctx, { entity: 'entity', op: 'update', id: eid, cause: 'summary' });
  };

  const insertMemory = (d: MemoryDraft, now: number): Memory => {
    const id = ctx.newId();
    const validFrom = d.valid_from ?? now;
    const entityIds = uniq(d.entity_ids ?? []);
    m.insert.run(
      id,
      d.text.trim(),
      JSON.stringify(uniq((d.tags ?? []).map((t) => t.trim()).filter(Boolean))),
      JSON.stringify(entityIds),
      clamp01(d.importance ?? 0.5),
      JSON.stringify(uniq(d.source_node_ids ?? [])),
      d.created_by,
      now,
      now,
      d.kind ?? 'fact',
      validFrom,
      d.valid_to ?? null,
      clamp01(d.confidence ?? 0.85),
      d.trust,
    );
    linkEntities(id, entityIds, validFrom, d.valid_to ?? null);
    const created = getMemory(id)!;
    indexMemory(created);
    return created;
  };

  const chainIds = (id: string, getNext: (x: string) => string | null, preds: (x: string) => string[]): string[] => {
    const out = new Set<string>();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop()!;
      if (out.has(cur)) continue;
      out.add(cur);
      const next = getNext(cur);
      if (next) stack.push(next);
      stack.push(...preds(cur));
    }
    return [...out];
  };

  const repo: Repo = {
    getMemory,
    memoriesByIds(ids) {
      if (ids.length === 0) return [];
      const rows = db
        .prepare<MemoryRow>(`SELECT * FROM memories WHERE id IN (${placeholders(ids.length)})`)
        .all(...ids);
      const byId = new Map(rows.map((r) => [r.id, toMemory(r)]));
      return ids.map((id) => byId.get(id)).filter((x): x is Memory => !!x);
    },
    headMemory(id) {
      let cur = getMemory(id);
      const seen = new Set<string>();
      while (cur?.superseded_by && !seen.has(cur.id)) {
        seen.add(cur.id);
        const next = getMemory(cur.superseded_by);
        if (!next) break;
        cur = next;
      }
      return cur;
    },
    listMemories(o = {}) {
      const limit = Math.min(Math.max(o.limit ?? 50, 1), 200);
      const where: string[] = [];
      const args: unknown[] = [];
      if (o.asOf !== undefined) {
        // The same validity test as retrieval's temporal leg (retrieve.ts `validUnder`): not
        // retracted, started by then, and not yet ended (a correction's empty interval never held).
        where.push(`${NOT_RETRACTED_SQL('m')} AND COALESCE(m.valid_from, m.created_at) <= ?
          AND (m.valid_to IS NULL OR (m.valid_to > COALESCE(m.valid_from, m.created_at) AND m.valid_to > ?))`);
        args.push(o.asOf, o.asOf);
      } else if (!o.includeRetired) {
        where.push('m.retired_at IS NULL AND (m.valid_to IS NULL OR m.valid_to > ?)');
        args.push(ctx.clock.now());
      }
      if (o.tag) {
        where.push('EXISTS (SELECT 1 FROM json_each(m.tags) WHERE json_each.value = ?)');
        args.push(o.tag);
      }
      if (o.q?.trim()) {
        const fq = ftsQuery(o.q);
        const like = `%${o.q.trim().replace(/[\\%_]/g, (x) => `\\${x}`)}%`;
        if (fq) {
          where.push(`(m.id IN (SELECT c.owner_id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid
             WHERE chunks_fts MATCH ? AND c.owner_type = 'memory') OR m.text LIKE ? ESCAPE '\\')`);
          args.push(fq, like);
        } else {
          where.push(`m.text LIKE ? ESCAPE '\\'`);
          args.push(like);
        }
      }
      if (o.cursor) {
        const c = decodeCursor(o.cursor);
        if (c) {
          where.push('(m.created_at < ? OR (m.created_at = ? AND m.id < ?))');
          args.push(c.createdAt, c.createdAt, c.id);
        }
      }
      const rows = db
        .prepare<MemoryRow>(
          `SELECT m.* FROM memories m ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
           ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
        )
        .all(...args, limit + 1);
      const items = rows.slice(0, limit).map(toMemory);
      const last = items[items.length - 1];
      return { items, next_cursor: rows.length > limit && last ? encodeCursor(last.created_at, last.id) : null };
    },
    activeMemories(o = {}) {
      const args: unknown[] = [ctx.clock.now()];
      let kindSql = '';
      if (o.kind) {
        kindSql = 'AND kind = ?';
        args.push(o.kind);
      }
      return db
        .prepare<MemoryRow>(
          `SELECT * FROM memories WHERE retired_at IS NULL AND (valid_to IS NULL OR valid_to > ?) ${kindSql}
           ORDER BY updated_at ASC, id ASC LIMIT ? OFFSET ?`,
        )
        .all(...args, o.limit ?? 50, o.offset ?? 0)
        .map(toMemory);
    },
    createMemory(d) {
      const created = db.transaction(() => insertMemory(d, ctx.clock.now()))();
      emitChanged(ctx, { entity: 'memory', op: 'create', id: created.id });
      return created;
    },
    supersedeMemory(id, d, o = {}) {
      const now = ctx.clock.now();
      const reason = o.reason ?? 'superseded';
      const next = db.transaction(() => {
        const old = repo.headMemory(id);
        if (!old) throw new MemoryNotFoundError(`memory ${id} not found`);
        if (old.retired_at !== null) throw new MemoryRetiredError(`memory ${old.id} is retired (${old.retire_reason})`);
        if (!canModify(d.trust, { type: 'memory', trust: old.trust ?? 'agent', kind: old.kind ?? 'fact' })) {
          throw new TrustBlockedError(`a ${d.trust}-trust source cannot overwrite ${old.trust}-trust memory ${old.id}`);
        }
        const oldFrom = old.valid_from ?? old.created_at;
        const draft = (validFrom: number, validTo: number | null): MemoryDraft => ({
          text: d.text,
          kind: d.kind ?? old.kind,
          tags: d.tags ?? old.tags,
          entity_ids: d.entity_ids ?? old.entity_ids,
          importance: d.importance ?? old.importance,
          confidence: d.confidence ?? old.confidence,
          valid_from: validFrom,
          valid_to: validTo,
          source_node_ids: d.source_node_ids ?? [],
          created_by: d.created_by,
          trust: d.trust,
        });
        const eventStart = d.valid_from ?? o.eventTs ?? now;
        if (reason !== 'corrected' && eventStart < oldFrom) {
          // Out of order: this state held before the current one. Record it as history behind
          // the version that followed it; the head stays the current truth.
          const { next: after, prev } = placeInChain(
            old,
            eventStart,
            (x) => m.predecessors.all(x).flatMap((r) => getMemory(r.id) ?? []),
            (x) => x.valid_from ?? x.created_at,
          );
          const end = after.valid_from ?? after.created_at;
          const validTo = d.valid_to != null ? Math.min(d.valid_to, end) : end;
          const created = insertMemory(draft(eventStart, validTo), now);
          m.close.run(validTo, now, after.id, 'superseded', now, created.id);
          if (prev && canModify(d.trust, { type: 'memory', trust: prev.trust ?? 'agent', kind: prev.kind ?? 'fact' })) {
            const prevTo = prev.valid_to ?? end;
            m.relink.run(Math.min(prevTo, eventStart), created.id, now, prev.id);
            entities.closeLinksTo('memory', prev.id, Math.min(prevTo, eventStart));
          }
          return { created: getMemory(created.id)!, oldId: null, summaries: [] as string[] };
        }
        // A correction restates the same interval; a state change starts at the event.
        const start = reason === 'corrected' ? (d.valid_from ?? oldFrom) : Math.max(eventStart, oldFrom);
        const closeAt = old.valid_to !== null && old.valid_to !== undefined ? Math.min(old.valid_to, start) : start;
        const nextValidTo =
          d.valid_to !== undefined ? d.valid_to : reason === 'corrected' ? (old.valid_to ?? null) : null;
        const created = insertMemory(draft(start, nextValidTo), now);
        m.close.run(Math.max(closeAt, oldFrom), now, created.id, reason, now, old.id);
        if (reason === 'corrected') indexer.unindex({ type: 'memory', id: old.id });
        const summaries = reason === 'corrected' ? dropSummaries([old.id], now) : [];
        entities.closeLinksTo('memory', old.id, Math.max(closeAt, oldFrom));
        return { created, oldId: old.id, summaries };
      })();
      emitSummariesDropped(next.summaries);
      if (next.oldId) emitChanged(ctx, { entity: 'memory', op: 'retire', id: next.oldId, cause: o.cause ?? reason });
      emitChanged(ctx, {
        entity: 'memory',
        op: next.oldId ? 'update' : 'create',
        id: next.created.id,
        cause: o.cause ?? (next.oldId ? reason : 'historical'),
      });
      return next.created;
    },
    reinforceMemory(id, o = {}) {
      const cur = mustMemory(id);
      const now = ctx.clock.now();
      const c = cur.confidence ?? 0.85;
      const conf = Math.min(0.99, Math.max(c, o.confidence ?? 0) + (1 - Math.max(c, o.confidence ?? 0)) * 0.25);
      db.prepare('UPDATE memories SET confidence = ?, updated_at = ?, source_node_ids = ?, tags = ? WHERE id = ?').run(
        conf,
        now,
        JSON.stringify(uniq([...cur.source_node_ids, ...(o.sourceNodeIds ?? [])])),
        JSON.stringify(uniq([...cur.tags, ...(o.tags ?? [])])),
        id,
      );
      emitChanged(ctx, { entity: 'memory', op: 'update', id, cause: 'reinforce' });
      return getMemory(id)!;
    },
    retireMemory(id, reason, o = {}) {
      const cur = mustMemory(id);
      const now = ctx.clock.now();
      const validTo = o.retract ? cur.valid_to : (cur.valid_to ?? o.validTo ?? now);
      const retiredAt = cur.retired_at ?? now;
      const summaries = db.transaction(() => {
        db.prepare(
          'UPDATE memories SET retired_at = ?, retire_reason = ?, valid_to = ?, updated_at = ? WHERE id = ?',
        ).run(retiredAt, reason, validTo ?? null, now, id);
        let dropped: string[] = [];
        if (isRetracted({ retired_at: retiredAt, valid_to: validTo ?? null, retire_reason: reason })) {
          indexer.unindex({ type: 'memory', id });
          dropped = dropSummaries([id], now);
        }
        entities.closeLinksTo('memory', id, validTo ?? now);
        return dropped;
      })();
      emitSummariesDropped(summaries);
      emitChanged(ctx, { entity: 'memory', op: 'retire', id, cause: o.cause ?? reason });
      return getMemory(id)!;
    },
    updateMemoryMeta(id, patch) {
      const cur = mustMemory(id);
      const now = ctx.clock.now();
      db.transaction(() => {
        db.prepare(
          'UPDATE memories SET tags = ?, importance = ?, entity_ids = ?, confidence = ?, updated_at = ? WHERE id = ?',
        ).run(
          JSON.stringify(uniq((patch.tags ?? cur.tags).map((t) => t.trim()).filter(Boolean))),
          clamp01(patch.importance ?? cur.importance),
          JSON.stringify(uniq(patch.entity_ids ?? cur.entity_ids)),
          clamp01(patch.confidence ?? cur.confidence ?? 0.85),
          now,
          id,
        );
        if (patch.entity_ids) {
          db.prepare("DELETE FROM entity_links WHERE target_type = 'memory' AND target_id = ? AND rel = 'about'").run(
            id,
          );
          linkEntities(id, patch.entity_ids, cur.valid_from ?? cur.created_at, cur.valid_to ?? null);
        }
      })();
      emitChanged(ctx, { entity: 'memory', op: 'update', id, cause: 'metadata' });
      return getMemory(id)!;
    },
    deleteMemory(id) {
      if (!getMemory(id)) return false;
      const ids = chainIds(
        id,
        (x) => m.get.get(x)?.superseded_by ?? null,
        (x) => m.predecessors.all(x).map((r) => r.id),
      );
      const summaries = db.transaction(() => {
        const dropped = dropSummaries(ids, ctx.clock.now());
        for (const x of ids) {
          indexer.unindex({ type: 'memory', id: x });
          entities.deleteLinksTo('memory', x);
          m.del.run(x);
        }
        return dropped;
      })();
      emitSummariesDropped(summaries);
      for (const x of ids) emitChanged(ctx, { entity: 'memory', op: 'delete', id: x, cause: 'user_delete' });
      return true;
    },
    tags(prefix = '', limit = 50) {
      const like = `${prefix.replace(/[\\%_]/g, (x) => `\\${x}`)}%`;
      return db
        .prepare<{ tag: string; count: number }>(
          `SELECT json_each.value AS tag, COUNT(*) AS count FROM memories, json_each(memories.tags)
           WHERE memories.retired_at IS NULL AND (memories.valid_to IS NULL OR memories.valid_to > ?)
             AND json_each.type = 'text' AND json_each.value LIKE ? ESCAPE '\\'
           GROUP BY json_each.value ORDER BY count DESC, tag ASC LIMIT ?`,
        )
        .all(ctx.clock.now(), like, limit);
    },

    // ---- profile ----------------------------------------------------------------
    getProfile,
    activeProfile: () => p.active.all(ctx.clock.now()).map(toProfile),
    listProfile(o = {}) {
      return o.includeRetired ? p.all.all().map(toProfile) : repo.activeProfile();
    },
    activeProfileByKey(key) {
      const r = p.byKey.get(key.trim(), ctx.clock.now());
      return r ? toProfile(r) : undefined;
    },
    setProfile(key, value, o) {
      const k = key.trim();
      const v = value.trim();
      if (!k || !v) throw new Error('profile key and value must be non-empty');
      const existing = repo.activeProfileByKey(k);
      const now = ctx.clock.now();
      if (existing && normText(existing.value) === normText(v)) {
        const trust: MemoryTrust =
          existing.trust === 'user' || o.trust === 'user'
            ? 'user'
            : existing.trust === 'agent' || o.trust === 'agent'
              ? 'agent'
              : 'external';
        db.prepare('UPDATE profile_entries SET updated_at = ?, source_node_ids = ?, trust = ? WHERE id = ?').run(
          now,
          JSON.stringify(uniq([...existing.source_node_ids, ...(o.sourceNodeIds ?? [])])),
          trust,
          existing.id,
        );
        emitChanged(ctx, { entity: 'profile', op: 'update', id: existing.id, cause: o.cause ?? 'reinforce' });
        return { op: 'reinforce', entry: getProfile(existing.id)! };
      }
      if (existing) {
        if (!canModify(o.trust, { type: 'profile', trust: existing.trust ?? 'user' })) {
          return { op: 'blocked', existing };
        }
        const entry = repo.supersedeProfile(
          existing.id,
          { key: k, value: v },
          { trust: o.trust, sourceNodeIds: o.sourceNodeIds ?? [], eventTs: o.validFrom ?? null },
        );
        const previous = getProfile(existing.id)!;
        // An older value (out-of-order event) is recorded as history; `existing` stays current.
        return { op: previous.retired_at === null ? 'historical' : 'update', entry, previous };
      }
      const id = ctx.newId();
      db.transaction(() => {
        p.insert.run(
          id,
          k,
          v,
          JSON.stringify(uniq(o.sourceNodeIds ?? [])),
          now,
          now,
          o.validFrom ?? now,
          null,
          o.trust,
        );
        indexProfile(getProfile(id)!);
      })();
      emitChanged(ctx, { entity: 'profile', op: 'create', id, cause: o.cause });
      return { op: 'create', entry: getProfile(id)! };
    },
    supersedeProfile(id, patch, o) {
      const now = ctx.clock.now();
      const reason = o.reason ?? 'superseded';
      const res = db.transaction(() => {
        let old = mustProfile(id);
        const seen = new Set<string>();
        while (old.superseded_by && !seen.has(old.id)) {
          seen.add(old.id);
          const next = getProfile(old.superseded_by);
          if (!next) break;
          old = next;
        }
        if (old.retired_at !== null) throw new MemoryRetiredError(`profile entry ${old.id} is retired`);
        if (!canModify(o.trust, { type: 'profile', trust: old.trust ?? 'user' })) {
          throw new TrustBlockedError(
            `a ${o.trust}-trust source cannot overwrite ${old.trust}-trust profile ${old.id}`,
          );
        }
        const newKey = (patch.key ?? old.key).trim();
        const newVal = (patch.value ?? old.value).trim();
        if (!newKey || !newVal) throw new Error('profile key and value must be non-empty');
        const oldFrom = old.valid_from ?? old.created_at;
        const eventStart = o.eventTs ?? now;
        const newId = ctx.newId();
        const insert = (start: number, validTo: number | null = null) =>
          p.insert.run(
            newId,
            newKey,
            newVal,
            JSON.stringify(uniq(o.sourceNodeIds ?? [])),
            now,
            now,
            start,
            validTo,
            o.trust,
          );
        if (reason !== 'corrected' && eventStart < oldFrom) {
          // Out of order: an older value is history behind the version that followed it.
          const { next: after, prev } = placeInChain(
            p.get.get(old.id)!,
            eventStart,
            (x) => p.predecessors.all(x).flatMap((r) => p.get.get(r.id) ?? []),
            (x) => x.valid_from ?? x.created_at,
          );
          const end = after.valid_from ?? after.created_at;
          insert(eventStart, end);
          p.close.run(end, now, after.id, 'superseded', now, newId);
          if (prev && canModify(o.trust, { type: 'profile', trust: prev.trust ?? 'user' })) {
            p.relink.run(Math.min(prev.valid_to ?? end, eventStart), newId, now, prev.id);
          }
          indexProfile(getProfile(newId)!);
          return { newId, oldId: null };
        }
        if (newKey.toLowerCase() !== old.key.toLowerCase()) {
          const collision = db
            .prepare<{ id: string }>(
              `SELECT id FROM profile_entries WHERE lower(key) = lower(?) AND id != ? AND retired_at IS NULL
                 AND (valid_to IS NULL OR valid_to > ?) LIMIT 1`,
            )
            .get(newKey, old.id, now);
          if (collision) {
            throw new ProfileKeyConflictError(
              `active profile entry already exists for key "${newKey}" (${collision.id})`,
            );
          }
        }
        const start = reason === 'corrected' ? oldFrom : Math.max(eventStart, oldFrom);
        const nextValidTo = reason === 'corrected' ? (old.valid_to ?? null) : null;
        insert(start, nextValidTo);
        p.close.run(start, now, newId, reason, now, old.id);
        if (reason === 'corrected') indexer.unindex({ type: 'profile', id: old.id });
        indexProfile(getProfile(newId)!);
        return { newId, oldId: old.id as string | null };
      })();
      if (res.oldId) emitChanged(ctx, { entity: 'profile', op: 'retire', id: res.oldId, cause: reason });
      emitChanged(ctx, {
        entity: 'profile',
        op: res.oldId ? 'update' : 'create',
        id: res.newId,
        cause: res.oldId ? reason : 'historical',
      });
      return getProfile(res.newId)!;
    },
    retireProfile(id, reason, o = {}) {
      const cur = mustProfile(id);
      const now = ctx.clock.now();
      const validTo = o.retract ? (cur.valid_to ?? null) : (cur.valid_to ?? o.validTo ?? now);
      const retiredAt = cur.retired_at ?? now;
      db.transaction(() => {
        db.prepare(
          'UPDATE profile_entries SET retired_at = ?, retire_reason = ?, valid_to = ?, updated_at = ? WHERE id = ?',
        ).run(retiredAt, reason, validTo, now, id);
        if (isRetracted({ retired_at: retiredAt, valid_to: validTo, retire_reason: reason })) {
          indexer.unindex({ type: 'profile', id });
        }
      })();
      emitChanged(ctx, { entity: 'profile', op: 'retire', id, cause: reason });
      return getProfile(id)!;
    },
    deleteProfile(id) {
      if (!getProfile(id)) return false;
      const ids = chainIds(
        id,
        (x) => p.get.get(x)?.superseded_by ?? null,
        (x) => p.predecessors.all(x).map((r) => r.id),
      );
      db.transaction(() => {
        for (const x of ids) {
          indexer.unindex({ type: 'profile', id: x });
          p.del.run(x);
        }
      })();
      for (const x of ids) emitChanged(ctx, { entity: 'profile', op: 'delete', id: x, cause: 'user_delete' });
      return true;
    },
  };
  return repo;
}
