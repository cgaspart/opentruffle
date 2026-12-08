import { type Memory, type MemoryTrust, type ProfileEntry, RETRIEVAL } from '@opentruffle/shared';
import { audit, emitChanged, type MemoryContext } from './context.js';
import type { Entities, EntityDraft } from './entities.js';
import type { Indexer } from './indexer.js';
import { type MemoryDraft, normText, type Repo, TrustBlockedError } from './repo.js';
import { canModify } from './trust.js';
import { blobVec, contentWords, cosine, jaccard, uniq, vecBlob } from './util.js';

/**
 * Structured write path (§4.6 "Write-time guarantees"): cosine > 0.92 dedupe (restatements
 * reinforce, state changes supersede ADD-only), canonical entity resolution and the
 * external-trust anti-poisoning gate. Used by the reflector, sweeper, memory tools and HTTP.
 */

export type WriteOp = 'create' | 'reinforce' | 'supersede' | 'candidate' | 'blocked' | 'retire' | 'noop';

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

/**
 * Two near-identical statements: same text, or the same content words apart from a small
 * difference that carries no number, date or negation. Anything else is a state change.
 */
export function isRestatement(a: string, b: string): boolean {
  if (normText(a) === normText(b)) return true;
  const A = contentWords(a);
  const B = contentWords(b);
  const setA = new Set(A);
  const setB = new Set(B);
  const diff = [...setA].filter((x) => !setB.has(x)).concat([...setB].filter((x) => !setA.has(x)));
  if (diff.length === 0) return true;
  if (diff.some((t) => /\d/.test(t) || NEGATIONS.has(t))) return false;
  return jaccard(setA, setB) >= 0.85;
}

export interface Writer {
  /** Embed a statement for dedupe (null when the embed engine is down). */
  embedText(text: string): Promise<Float32Array | null>;
  /** Resolve entity drafts to canonical entity ids (embeds names for same-kind matching). */
  resolveEntities(drafts: EntityDraft[], o?: { trust?: MemoryTrust }): Promise<string[]>;
  /** Most similar active memories to `vec` (cosine), best first. */
  similarActive(vec: Float32Array, limit?: number): { memory: Memory; sim: number }[];
  /**
   * Write a statement with dedupe: an exact or > 0.92-cosine match reinforces (restatement) or
   * supersedes ADD-only (state change, subject to the trust gate); otherwise create. A blocked
   * supersede from an external source is stored as a separate low-confidence candidate.
   */
  write(
    d: MemoryWriteDraft,
    o?: { eventTs?: number | null; cause?: string; vec?: Float32Array | null },
  ): Promise<WriteResult>;
  /** ADD-only update of a known memory (follows the chain to its head). */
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
    op: 'create' | 'update' | 'reinforce' | 'candidate' | 'blocked';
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

  function similarActive(vec: Float32Array, limit = 5): { memory: Memory; sim: number }[] {
    const now = ctx.clock.now();
    let rows: { id: string; d: number }[];
    try {
      rows = db
        .prepare<{ id: string; d: number }>(
          `SELECT m.id AS id, MIN(vec_distance_cosine(v.embedding, ?)) AS d
           FROM memories m JOIN chunks c ON c.owner_type = 'memory' AND c.owner_id = m.id
           JOIN chunks_vec v ON v.rowid = c.id
           WHERE m.retired_at IS NULL AND (m.valid_to IS NULL OR m.valid_to > ?)
           GROUP BY m.id ORDER BY d ASC LIMIT ?`,
        )
        .all(vecBlob(vec), now, limit);
    } catch {
      rows = db
        .prepare<{ id: string; embedding: Buffer }>(
          `SELECT m.id AS id, v.embedding AS embedding FROM memories m
           JOIN chunks c ON c.owner_type = 'memory' AND c.owner_id = m.id JOIN chunks_vec v ON v.rowid = c.id
           WHERE m.retired_at IS NULL AND (m.valid_to IS NULL OR m.valid_to > ?)`,
        )
        .all(now)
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

  function exactActive(text: string): Memory | undefined {
    const n = normText(text);
    const rows = db
      .prepare<{ id: string; text: string }>(
        `SELECT id, text FROM memories WHERE retired_at IS NULL AND (valid_to IS NULL OR valid_to > ?)
           AND lower(text) = lower(?)`,
      )
      .all(ctx.clock.now(), text.trim());
    const hit = rows.find((r) => normText(r.text) === n);
    return hit ? repo.getMemory(hit.id) : undefined;
  }

  async function resolveEntities(drafts: EntityDraft[]): Promise<string[]> {
    const clean = drafts.filter((d) => d.name?.trim());
    if (clean.length === 0) return [];
    let vecs: (Float32Array | null)[] = clean.map(() => null);
    // Only names without an exact alias hit need an embedding.
    const needVec = clean.map((d) => entities.findByAlias(d.name, d.kind).length === 0);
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
      return { op: 'supersede', memory, previous: old };
    } catch (err) {
      if (err instanceof TrustBlockedError) return storeCandidate(d, old, o.cause);
      throw err;
    }
  }

  const writer: Writer = {
    embedText,
    resolveEntities,
    similarActive,
    async write(raw, o = {}) {
      const d = await prepare(raw);
      const text = d.text.trim();
      if (!text) return { op: 'noop', reason: 'empty text' };
      const exact = exactActive(text);
      if (exact) {
        const memory = repo.reinforceMemory(exact.id, {
          sourceNodeIds: d.source_node_ids ?? [],
          tags: d.tags ?? [],
          ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
        });
        if (d.entity_ids?.length)
          repo.updateMemoryMeta(exact.id, { entity_ids: uniq([...exact.entity_ids, ...d.entity_ids]) });
        return { op: 'reinforce', memory: repo.getMemory(exact.id) ?? memory, previous: exact };
      }
      await catchUpActiveVectors();
      const vec = o.vec !== undefined ? o.vec : await embedText(text);
      if (vec) {
        const best = similarActive(vec, 3)[0];
        if (best && best.sim > RETRIEVAL.dedupeCosine) {
          if (isRestatement(best.memory.text, text)) {
            const memory = repo.reinforceMemory(best.memory.id, {
              sourceNodeIds: d.source_node_ids ?? [],
              tags: d.tags ?? [],
              ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
            });
            return { op: 'reinforce', memory, previous: best.memory };
          }
          return supersedeOrCandidate(best.memory, d, o);
        }
      }
      const memory = repo.createMemory(d);
      if (vec) await indexer.embedOwners([{ type: 'memory', id: memory.id }]);
      return { op: 'create', memory };
    },
    async update(id, raw, o = {}) {
      const head = repo.headMemory(id);
      if (!head) return { op: 'noop', reason: `memory ${id} not found` };
      const d = await prepare(raw);
      if (head.retired_at === null && isRestatement(head.text, d.text)) {
        const memory = repo.reinforceMemory(head.id, {
          sourceNodeIds: d.source_node_ids ?? [],
          tags: d.tags ?? [],
          ...(d.confidence !== undefined ? { confidence: d.confidence } : {}),
        });
        return { op: 'reinforce', memory, previous: head };
      }
      const res = supersedeOrCandidate(head, d, o);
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
