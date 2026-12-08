import { type Memory, type MemoryKind, type MemoryTrust, type ProfileEntry, RETRIEVAL } from '@opentruffle/shared';
import { audit, emitChanged, type MemoryContext } from './context.js';
import { type Entities, type EntityDraft, isStrongAlias } from './entities.js';
import type { Indexer } from './indexer.js';
import { type MemoryDraft, MemoryRetiredError, normText, type Repo, TrustBlockedError } from './repo.js';
import { canModify } from './trust.js';
import { blobVec, contentWords, cosine, jaccard, uniq, vecBlob } from './util.js';

/**
 * Structured write path (§4.6 "Write-time guarantees"): cosine > 0.92 dedupe (restatements
 * reinforce, state changes supersede ADD-only), canonical entity resolution and the
 * external-trust anti-poisoning gate. Used by the reflector, sweeper, memory tools and HTTP.
 */

/** `historical`: an older state recorded behind the current one (an out-of-order event). */
export type WriteOp = 'create' | 'reinforce' | 'supersede' | 'historical' | 'candidate' | 'blocked' | 'retire' | 'noop';

export interface WriteResult {
  op: WriteOp;
  memory?: Memory;
  /** The row that was superseded or reinforced. */
  previous?: Memory;
  reason?: string;
}

export interface MemoryWriteDraft extends Omit<MemoryDraft, 'entity_ids'> {
  entity_ids?: string[] | undefined;
  /** Entities to resolve (canonicalize) and link. */
  entities?: EntityDraft[] | undefined;
}

const NEGATIONS = new Set(['not', 'no', 'never', "don't", "doesn't", "didn't", "isn't", "won't", "can't", 'nor']);

/** Lower-cased words that appear capitalized in `text` (names, places, organisations). */
function capitalized(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.normalize('NFKC').matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu)) {
    if (/^\p{Lu}/u.test(m[0])) out.add(m[0].toLowerCase());
  }
  return out;
}

/**
 * Two near-identical statements: same text, or the same content words apart from a small
 * difference that carries no number, date, negation or name. A changed proper noun ("Acme" →
 * "Initech", "Berlin" → "Munich") or alias in `names` is a state change, however long the
 * statement.
 */
export function isRestatement(a: string, b: string, names: Iterable<string> = []): boolean {
  if (normText(a) === normText(b)) return true;
  const A = contentWords(a);
  const B = contentWords(b);
  const setA = new Set(A);
  const setB = new Set(B);
  const diff = [...setA].filter((x) => !setB.has(x)).concat([...setB].filter((x) => !setA.has(x)));
  if (diff.length === 0) return true;
  if (diff.some((t) => /\d/.test(t) || NEGATIONS.has(t))) return false;
  const proper = new Set([...capitalized(a), ...capitalized(b)]);
  for (const n of names) for (const w of contentWords(n)) proper.add(w);
  if (diff.some((t) => proper.has(t))) return false;
  return jaccard(setA, setB) >= 0.85;
}

export interface Writer {
  /** Embed a statement for dedupe (null when the embed engine is down). */
  embedText(text: string): Promise<Float32Array | null>;
  /** Resolve entity drafts to canonical entity ids (embeds names for same-kind matching). */
  resolveEntities(drafts: EntityDraft[], o?: { trust?: MemoryTrust }): Promise<string[]>;
  /** Most similar active memories to `vec` (cosine), best first; optionally of one kind. */
  similarActive(vec: Float32Array, limit?: number, kind?: MemoryKind): { memory: Memory; sim: number }[];
  /**
   * Write a statement with dedupe against active memories of the same kind: an exact or
   * > 0.92-cosine match reinforces (restatement) or supersedes ADD-only (state change of a fact,
   * preference or decision, subject to the trust gate); otherwise create. Episodes are dated
   * events, never states: a similar episode is a new row unless it is a restatement. A blocked
   * supersede from an external source is stored as a separate low-confidence candidate. A state
   * older than the current one is recorded as history behind it (`historical`).
   */
  write(
    d: MemoryWriteDraft,
    o?: { eventTs?: number | null; cause?: string; vec?: Float32Array | null },
  ): Promise<WriteResult>;
  /**
   * ADD-only update of a known memory (follows the chain to its head). An explicit update is a
   * change unless the text is identical; a retired head is never reopened — the statement is
   * then written as a new memory.
   */
  update(
    id: string,
    d: MemoryWriteDraft,
    o?: { eventTs?: number | null; cause?: string; reason?: 'superseded' | 'corrected' },
  ): Promise<WriteResult>;
  retire(
    id: string,
    reason: string,
    o: { trust: MemoryTrust; validTo?: number | null; retract?: boolean; cause?: string },
  ): WriteResult;
  /**
   * Profile upsert by key. External sources never write the profile: their claims become
   * external-trust candidate memories tagged for review.
   */
  setProfile(
    key: string,
    value: string,
    o: { trust: MemoryTrust; sourceNodeIds?: number[]; validFrom?: number | null; cause?: string },
  ): Promise<{
    op: 'create' | 'update' | 'reinforce' | 'historical' | 'candidate' | 'blocked';
    entry?: ProfileEntry;
    memory?: Memory;
  }>;
}

export function createWriter(ctx: MemoryContext, repo: Repo, entities: Entities, indexer: Indexer): Writer {
  const { db } = ctx;

  async function embedText(text: string): Promise<Float32Array | null> {
    try {
      const [v] = await ctx.embed.embed([text], 'doc');
      return v ?? null;
    } catch (err) {
      ctx.log.warn('dedupe embedding failed; exact-match dedupe only', { err: String(err) });
      return null;
    }
  }

  function similarActive(vec: Float32Array, limit = 5, kind?: MemoryKind): { memory: Memory; sim: number }[] {
    const now = ctx.clock.now();
    const kindSql = kind ? 'AND m.kind = ?' : '';
    const kindArg = kind ? [kind] : [];
    let rows: { id: string; d: number }[];
    try {
      rows = db
        .prepare<{ id: string; d: number }>(
          `SELECT m.id AS id, MIN(vec_distance_cosine(v.embedding, ?)) AS d
           FROM memories m JOIN chunks c ON c.owner_type = 'memory' AND c.owner_id = m.id
           JOIN chunks_vec v ON v.rowid = c.id
           WHERE m.retired_at IS NULL AND (m.valid_to IS NULL OR m.valid_to > ?) ${kindSql}
           GROUP BY m.id ORDER BY d ASC LIMIT ?`,
        )
        .all(vecBlob(vec), now, ...kindArg, limit);
    } catch {
      rows = db
        .prepare<{ id: string; embedding: Buffer }>(
          `SELECT m.id AS id, v.embedding AS embedding FROM memories m
           JOIN chunks c ON c.owner_type = 'memory' AND c.owner_id = m.id JOIN chunks_vec v ON v.rowid = c.id
           WHERE m.retired_at IS NULL AND (m.valid_to IS NULL OR m.valid_to > ?) ${kindSql}`,
        )
        .all(now, ...kindArg)
        .map((r) => ({ id: r.id, d: 1 - cosine(vec, blobVec(r.embedding)) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, limit);
    }
    const mems = repo.memoriesByIds(rows.map((r) => r.id));
    const byId = new Map(mems.map((m) => [m.id, m]));
    return rows.flatMap((r) => {
      const memory = byId.get(r.id);
      return memory ? [{ memory, sim: 1 - r.d }] : [];
    });
  }

  /** Embed active memories whose chunks are still pending, so dedupe sees them. */
  async function catchUpActiveVectors(): Promise<void> {
    const pending = db
      .prepare<{ owner_id: string }>(
        `SELECT DISTINCT c.owner_id FROM chunks c JOIN memories m ON m.id = c.owner_id
         WHERE c.owner_type = 'memory' AND c.embedded = 0 AND m.retired_at IS NULL LIMIT 256`,
      )
      .all();
    if (pending.length) await indexer.embedOwners(pending.map((r) => ({ type: 'memory' as const, id: r.owner_id })));
  }

  function exactActive(text: string, kind: MemoryKind): Memory | undefined {
    const n = normText(text);
    const rows = db
      .prepare<{ id: string; text: string }>(
        `SELECT id, text FROM memories WHERE retired_at IS NULL AND (valid_to IS NULL OR valid_to > ?)
           AND kind = ? AND lower(text) = lower(?)`,
      )
      .all(ctx.clock.now(), kind, text.trim());
    const hit = rows.find((r) => normText(r.text) === n);
    return hit ? repo.getMemory(hit.id) : undefined;
  }

  async function resolveEntities(drafts: EntityDraft[]): Promise<string[]> {
    const clean = drafts.filter((d) => d.name?.trim());
    if (clean.length === 0) return [];
    let vecs: (Float32Array | null)[] = clean.map(() => null);
    // Embed when there is no unique strong-alias hit and the primary name has 0 or >1 hits
    // (ambiguous weak names need vector tie-breaking in entities.resolve()).
    const needVec = clean.map((d) => {
      const hasUniqueStrong = [d.name, ...(d.aliases ?? [])]
        .filter((n) => n?.trim() && isStrongAlias(n))
        .some((n) => entities.findByAlias(n, d.kind).length === 1);
      if (hasUniqueStrong) return false;
      return entities.findByAlias(d.name, d.kind).length !== 1;
    });
    const toEmbed = clean.filter((_, i) => needVec[i]).map((d) => d.name.trim());
    if (toEmbed.length) {
      try {
        const out = await ctx.embed.embed(toEmbed, 'doc');
        let k = 0;
        vecs = clean.map((_, i) => (needVec[i] ? (out[k++] ?? null) : null));
      } catch (err) {
        ctx.log.warn('entity name embedding failed; alias matching only', { err: String(err) });
      }
    }
    const ids: string[] = [];
    clean.forEach((d, i) => {
      const r = entities.resolve(d, vecs[i]);
      if (r.created && vecs[i]) entities.storeEmbedding(r.entity.id, vecs[i]!);
      ids.push(r.entity.id);
    });
    return uniq(ids);
  }

  async function prepare(d: MemoryWriteDraft): Promise<MemoryDraft> {
    const fromEntities = d.entities?.length ? await resolveEntities(d.entities) : [];
    const { entities: _e, ...rest } = d;
    return { ...rest, entity_ids: uniq([...(d.entity_ids ?? []), ...fromEntities]) };
  }

  /** Names and aliases of entities, for spotting a changed name between two statements. */
  function entityNames(ids: string[]): string[] {
    return uniq(ids).flatMap((eid) => {
      const e = entities.get(eid);
      return e ? [e.name, ...e.aliases] : [];
    });
  }

  function storeCandidate(d: MemoryDraft, blockedBy: Memory, cause?: string): WriteResult {
    const candidate = repo.createMemory({
      ...d,
      trust: 'external',
      confidence: Math.min(d.confidence ?? 0.5, 0.5),
      tags: uniq([...(d.tags ?? []), 'needs_review']),
    });
    audit(ctx, 'memory.trust_blocked', blockedBy.id, {
      attempted: d.text,
      target_trust: blockedBy.trust,
      candidate_id: candidate.id,
      cause: cause ?? null,
    });
    emitChanged(ctx, { entity: 'memory', op: 'create', id: candidate.id, cause: 'trust_blocked' });
    return { op: 'candidate', memory: candidate, previous: blockedBy, reason: 'external source cannot overwrite' };
  }

  function supersedeOrCandidate(
    old: Memory,
    d: MemoryDraft,
    o: { eventTs?: number | null; cause?: string; reason?: 'superseded' | 'corrected' },
  ): WriteResult {
    if (!canModify(d.trust, { type: 'memory', trust: old.trust ?? 'agent', kind: old.kind ?? 'fact' })) {
      return storeCandidate(d, old, o.cause);
    }
    try {
      const memory = repo.supersedeMemory(old.id, d, {
        eventTs: o.eventTs ?? null,
        reason: o.reason ?? 'superseded',
        ...(o.cause ? { cause: o.cause } : {}),
      });
      // An out-of-order (older) state lands behind the head, which stays current.
      const historical = memory.retired_at !== null && repo.getMemory(old.id)?.retired_at === null;
      return { op: historical ? 'historical' : 'supersede', memory, previous: old };
    } catch (err) {
      if (err instanceof TrustBlockedError) return storeCandidate(d, old, o.cause);
      throw err;
    }
  }

  function reinforceOrNoop(target: Memory, d: MemoryDraft, mergeEntities = false): WriteResult {
    // External restatements of user/agent memories are read-only no-ops (no confidence/tag/entity mutation).
    if (!canModify(d.trust, { type: 'memory', trust: target.trust ?? 'agent', kind: target.kind ?? 'fact' })) {
      return { op: 'noop', memory: target, previous: target, reason: 'external source cannot modify trusted memory' };
    }
    const memory = repo.reinforceMemory(target.id, {
      sourceNodeIds: d.source_node_ids ?? [],
      tags: d.tags ?? [],
      ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
    });
    if (mergeEntities && d.entity_ids?.length) {
      repo.updateMemoryMeta(target.id, { entity_ids: uniq([...target.entity_ids, ...d.entity_ids]) });
    }
    return { op: 'reinforce', memory: repo.getMemory(target.id) ?? memory, previous: target };
  }

  const writer: Writer = {
    embedText,
    resolveEntities,
    similarActive,
    async write(raw, o = {}) {
      const d = await prepare(raw);
      const text = d.text.trim();
      if (!text) return { op: 'noop', reason: 'empty text' };
      const kind = d.kind ?? 'fact';
      const exact = exactActive(text, kind);
      if (exact) return reinforceOrNoop(exact, d, true);
      await catchUpActiveVectors();
      const vec = o.vec !== undefined ? o.vec : await embedText(text);
      if (vec) {
        const best = similarActive(vec, 3, kind)[0];
        if (best && best.sim > RETRIEVAL.dedupeCosine) {
          if (
            isRestatement(best.memory.text, text, entityNames([...best.memory.entity_ids, ...(d.entity_ids ?? [])]))
          ) {
            return reinforceOrNoop(best.memory, d);
          }
          // Episodes are dated events, not states: a similar one is another event.
          if (kind !== 'episode') {
            const res = supersedeOrCandidate(best.memory, d, o);
            if (res.memory) await indexer.embedOwners([{ type: 'memory', id: res.memory.id }]);
            return res;
          }
        }
      }
      // Re-check exact match after async embedding in case a concurrent write inserted the same statement.
      const raced = exactActive(text, kind);
      if (raced) return reinforceOrNoop(raced, d, true);
      const memory = repo.createMemory(d);
      if (vec) await indexer.embedOwners([{ type: 'memory', id: memory.id }]);
      return { op: 'create', memory };
    },
    async update(id, raw, o = {}) {
      const initial = repo.headMemory(id);
      if (!initial) return { op: 'noop', reason: `memory ${id} not found` };
      if (!raw.text.trim()) return { op: 'noop', reason: 'empty text' };
      if (initial.retired_at !== null) {
        // Retired (retracted, expired or deleted from the current truth): never reopen or
        // re-close it. The statement stands on its own as a new memory.
        return writer.write({ ...raw, kind: raw.kind ?? initial.kind }, o);
      }
      const d = await prepare(raw);
      // Re-fetch head after async entity resolution in case the chain advanced or retired concurrently.
      const head = repo.headMemory(id);
      if (!head) return { op: 'noop', reason: `memory ${id} not found` };
      if (head.retired_at !== null) {
        return writer.write({ ...raw, kind: raw.kind ?? head.kind }, o);
      }
      // An explicit update names its target: only an identical text is a no-op restatement.
      if (normText(head.text) === normText(d.text) && (d.kind === undefined || d.kind === head.kind)) {
        return reinforceOrNoop(head, d);
      }
      let res: WriteResult;
      try {
        res = supersedeOrCandidate(head, d, o);
      } catch (err) {
        if (err instanceof MemoryRetiredError) return writer.write({ ...raw, kind: raw.kind ?? head.kind }, o);
        throw err;
      }
      if (res.memory) await indexer.embedOwners([{ type: 'memory', id: res.memory.id }]);
      return res;
    },
    retire(id, reason, o) {
      const head = repo.headMemory(id);
      if (!head) return { op: 'noop', reason: `memory ${id} not found` };
      if (head.retired_at !== null) return { op: 'noop', memory: head, reason: 'already retired' };
      if (!canModify(o.trust, { type: 'memory', trust: head.trust ?? 'agent', kind: head.kind ?? 'fact' })) {
        audit(ctx, 'memory.trust_blocked', head.id, { attempted: 'retire', reason, cause: o.cause ?? null });
        return { op: 'blocked', previous: head, reason: 'external source cannot retire' };
      }
      const memory = repo.retireMemory(head.id, reason, {
        ...(o.validTo !== undefined ? { validTo: o.validTo } : {}),
        ...(o.retract ? { retract: true } : {}),
        ...(o.cause ? { cause: o.cause } : {}),
      });
      return { op: 'retire', memory, previous: head };
    },
    async setProfile(key, value, o) {
      if (o.trust === 'external') {
        const existing = repo.activeProfileByKey(key);
        if (existing && normText(existing.value) === normText(value)) {
          return { op: 'reinforce', entry: existing };
        }
        const res = await writer.write(
          {
            text: `Unverified profile claim from an external source: ${key} = ${value}`,
            kind: 'fact',
            tags: ['profile_candidate', 'needs_review'],
            confidence: 0.4,
            created_by: 'app',
            trust: 'external',
            source_node_ids: o.sourceNodeIds ?? [],
            valid_from: o.validFrom ?? null,
          },
          { ...(o.cause ? { cause: o.cause } : {}) },
        );
        audit(ctx, 'profile.trust_blocked', existing?.id ?? null, { key, value, candidate_id: res.memory?.id ?? null });
        return { op: 'candidate', ...(res.memory ? { memory: res.memory } : {}) };
      }
      const r = repo.setProfile(key, value, o);
      if (r.op === 'blocked') return { op: 'blocked', entry: r.existing };
      return { op: r.op, entry: r.entry };
    },
  };
  return writer;
}
