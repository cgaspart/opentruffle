import {
  type Entity,
  type EntityKind,
  type EntityLink,
  type EntityWithLinks,
  type Memory,
  RETRIEVAL,
} from '@opentruffle/shared';
import { emitChanged, type MemoryContext } from './context.js';
import { type Indexer, VEC_DIM } from './indexer.js';
import { batches, blobVec, cosine, isStopword, parseStringArray, placeholders, uniq, vecBlob } from './util.js';

export interface EntityRow {
  id: string;
  kind: EntityKind;
  name: string;
  aliases: string;
  summary: string | null;
  avatar_attachment_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface EntityLinkRow {
  entity_id: string;
  target_type: string;
  target_id: string;
  rel: string;
  weight: number;
  valid_from: number | null;
  valid_to: number | null;
}

export const toEntity = (r: EntityRow): Entity => ({
  id: r.id,
  kind: r.kind,
  name: r.name,
  aliases: parseStringArray(r.aliases),
  summary: r.summary,
  avatar_attachment_id: r.avatar_attachment_id,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

export const toLink = (r: EntityLinkRow): EntityLink => ({ ...r });

/**
 * Canonical alias form (§4.6): Unicode-folded, diacritics stripped, lower-cased, surrounding
 * quotes/brackets/punctuation removed and whitespace collapsed. "  Zoë  O’Brien. " → "zoe o'brien".
 */
export function normalizeAlias(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .replace(/^[\s"'([{<]+/, '')
    .replace(/[\s"')\]}>.,;:!?]+$/, '')
    .trim();
}

/** Candidate alias n-grams (1–5 words) of a text, normalized like aliases. */
export function aliasNgrams(text: string, maxWords = 5): string[] {
  const toks = normalizeAlias(text)
    .split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}@#]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i < toks.length; i++) {
    for (let n = 1; n <= maxWords && i + n <= toks.length; n++) {
      const gram = toks.slice(i, i + n).join(' ');
      if (n === 1 && (isStopword(gram) || gram.length < 2)) continue;
      out.add(gram);
    }
  }
  // Also the raw tokens with trailing punctuation kept ("sarah c."), normalized.
  for (const t of normalizeAlias(text).split(/\s+/)) if (t.length > 2 && t.includes('@')) out.add(t);
  return [...out];
}

/** Alias n-grams looked up per query, and the cap per text (≈ a 12k-token window's worth). */
const MENTION_BATCH = 500;
const MAX_MENTION_GRAMS = 50_000;

/** Token set of a normalized name. */
const nameTokens = (s: string): string[] => normalizeAlias(s).split(/\s+/).filter(Boolean);

/**
 * A "strong" alias identifies one entity on its own: several words ("sarah chen") or an
 * address/handle. A single token ("sarah", "acme") is shared by many people and things.
 */
export const isStrongAlias = (alias: string): boolean => {
  const norm = normalizeAlias(alias);
  return nameTokens(norm).length >= 2 || /[@#]/.test(norm);
};

/** Names compatible as one entity: equal, or one's tokens all within the other's. */
export function namesCompatible(a: string, b: string): boolean {
  const A = nameTokens(a);
  const B = nameTokens(b);
  if (A.length === 0 || B.length === 0) return false;
  const [small, big] = A.length <= B.length ? [A, new Set(B)] : [B, new Set(A)];
  return small.every((t) => big.has(t));
}

export interface EntityDraft {
  kind: EntityKind;
  name: string;
  aliases?: string[] | undefined;
}

export interface ResolveResult {
  entity: Entity;
  created: boolean;
  /** New aliases were merged onto an existing canonical entity. */
  aliasesAdded: string[];
  matchedBy: 'alias' | 'embedding' | 'created';
}

export interface LinkOptions {
  weight?: number;
  validFrom?: number | null;
  validTo?: number | null;
}

export interface Entities {
  get(id: string): Entity | undefined;
  list(o?: { q?: string; kind?: string; limit?: number }): Entity[];
  withLinks(id: string, memories?: (ids: string[]) => Memory[]): EntityWithLinks | undefined;
  /** Entities with this exact (normalized) alias, optionally of one kind. */
  findByAlias(alias: string, kind?: EntityKind): Entity[];
  /** Entities whose aliases occur in `text` (alias n-gram match). */
  mentionedIn(text: string, limit?: number): { entity: Entity; alias: string }[];
  /**
   * Canonical resolution (§4.6): exact alias match of the same kind, then same-kind name
   * embedding cosine > 0.88 (when `vec`, the embedding of `name`, is given), else create.
   * New aliases are merged onto the canonical entity.
   */
  resolve(d: EntityDraft, vec?: Float32Array | null): ResolveResult;
  /** Most similar same-kind entities by name embedding. */
  similar(kind: EntityKind, vec: Float32Array, limit?: number): { id: string; sim: number }[];
  storeEmbedding(id: string, vec: Float32Array): void;
  embedding(id: string): Float32Array | undefined;
  /** Upsert an `entity_links` row. */
  link(entityId: string, targetType: string, targetId: string, rel: string, o?: LinkOptions): void;
  /** Close every open link to a target (bi-temporal edge end). */
  closeLinksTo(targetType: string, targetId: string, validTo: number): void;
  /** Copy a target's links onto another target (an ADD-only successor row). */
  copyLinks(targetType: string, fromId: string, toId: string, validFrom: number | null): void;
  deleteLinksTo(targetType: string, targetId: string): void;
  linksOf(entityId: string): EntityLink[];
  setSummary(id: string, summary: string): void;
  /** Merge `dropId` into `keepId`: aliases, links (both directions), memory entity_ids. */
  merge(keepId: string, dropId: string, cause?: string): void;
  /** Make sure every entity's name is in entity_aliases (pre-0200 rows); returns rows added. */
  ensureAliases(): number;
  reindex(id: string): void;
}

export function createEntities(ctx: MemoryContext, indexer: Indexer): Entities {
  const { db } = ctx;
  const stmt = {
    get: db.prepare<EntityRow>('SELECT * FROM entities WHERE id = ?'),
    insert: db.prepare(
      'INSERT INTO entities(id, kind, name, aliases, summary, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
    ),
    setAliases: db.prepare('UPDATE entities SET aliases = ?, updated_at = ? WHERE id = ?'),
    setSummary: db.prepare('UPDATE entities SET summary = ?, updated_at = ? WHERE id = ?'),
    addAlias: db.prepare('INSERT OR IGNORE INTO entity_aliases(alias_norm, entity_id) VALUES (?, ?)'),
    byAlias: db.prepare<EntityRow>(
      'SELECT e.* FROM entity_aliases a JOIN entities e ON e.id = a.entity_id WHERE a.alias_norm = ? ORDER BY e.created_at, e.id',
    ),
    /**
     * Assert an edge. The table keeps one interval per edge, so a re-assertion merges into it:
     * the start is the earliest known; an open assertion reopens a closed edge only when it
     * starts at or after the close (a later re-assertion, not an old one replayed); a closing
     * assertion closes an open edge, and extends a closed one.
     */
    upsertLink: db.prepare(
      `INSERT INTO entity_links(entity_id, target_type, target_id, rel, weight, valid_from, valid_to)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_id, target_type, target_id, rel) DO UPDATE SET
         weight = MAX(entity_links.weight, excluded.weight),
         valid_from = CASE
           WHEN entity_links.valid_from IS NULL THEN excluded.valid_from
           WHEN excluded.valid_from IS NULL THEN entity_links.valid_from
           ELSE MIN(entity_links.valid_from, excluded.valid_from) END,
         valid_to = CASE
           WHEN excluded.valid_to IS NULL THEN CASE
             WHEN entity_links.valid_to IS NULL THEN NULL
             WHEN excluded.valid_from IS NULL OR excluded.valid_from >= entity_links.valid_to THEN NULL
             ELSE entity_links.valid_to END
           WHEN entity_links.valid_to IS NULL THEN excluded.valid_to
           ELSE MAX(entity_links.valid_to, excluded.valid_to) END`,
    ),
    /** Merge two copies of an edge (entity merge): the union of their intervals. */
    mergeLink: db.prepare(
      `INSERT INTO entity_links(entity_id, target_type, target_id, rel, weight, valid_from, valid_to)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_id, target_type, target_id, rel) DO UPDATE SET
         weight = MAX(entity_links.weight, excluded.weight),
         valid_from = CASE
           WHEN entity_links.valid_from IS NULL THEN excluded.valid_from
           WHEN excluded.valid_from IS NULL THEN entity_links.valid_from
           ELSE MIN(entity_links.valid_from, excluded.valid_from) END,
         valid_to = CASE
           WHEN entity_links.valid_to IS NULL OR excluded.valid_to IS NULL THEN NULL
           ELSE MAX(entity_links.valid_to, excluded.valid_to) END`,
    ),
    closeLinksTo: db.prepare(
      'UPDATE entity_links SET valid_to = ? WHERE target_type = ? AND target_id = ? AND (valid_to IS NULL OR valid_to > ?)',
    ),
    linksTo: db.prepare<EntityLinkRow>('SELECT * FROM entity_links WHERE target_type = ? AND target_id = ?'),
    deleteLinksTo: db.prepare('DELETE FROM entity_links WHERE target_type = ? AND target_id = ?'),
    linksOf: db.prepare<EntityLinkRow>(
      'SELECT * FROM entity_links WHERE entity_id = ? ORDER BY valid_to IS NOT NULL, target_type, target_id',
    ),
    storeVec: db.prepare(
      `INSERT INTO entity_embeddings(entity_id, embedding, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(entity_id) DO UPDATE SET embedding = excluded.embedding, updated_at = excluded.updated_at`,
    ),
    getVec: db.prepare<{ embedding: Buffer }>('SELECT embedding FROM entity_embeddings WHERE entity_id = ?'),
    sameKindVecs: db.prepare<{ id: string; embedding: Buffer }>(
      'SELECT e.id, ee.embedding FROM entity_embeddings ee JOIN entities e ON e.id = ee.entity_id WHERE e.kind = ?',
    ),
  };

  const get = (id: string): Entity | undefined => {
    const r = stmt.get.get(id);
    return r ? toEntity(r) : undefined;
  };

  const entityText = (e: Entity): string => {
    const parts = [`${e.name} (${e.kind})`];
    const others = e.aliases.filter((a) => normalizeAlias(a) !== normalizeAlias(e.name));
    if (others.length) parts.push(`Also known as: ${others.join(', ')}.`);
    if (e.summary) parts.push(e.summary);
    return parts.join('\n');
  };

  const reindex = (id: string): void => {
    const e = get(id);
    if (!e) {
      indexer.unindex({ type: 'entity', id });
      return;
    }
    indexer.index({ type: 'entity', id }, entityText(e), e.updated_at);
  };

  const ownedByOther = (norm: string, kind: EntityKind, selfId?: string): boolean => {
    if (!isStrongAlias(norm)) return false;
    const owners = stmt.byAlias.all(norm).filter((r) => r.kind === kind);
    return owners.length > 0 && owners.every((r) => r.id !== selfId);
  };

  const addAliases = (e: Entity, names: string[], allowTakenStrong = false): string[] => {
    const known = new Set(e.aliases.map(normalizeAlias));
    known.add(normalizeAlias(e.name));
    const added: string[] = [];
    for (const n of names) {
      const trimmed = n.trim();
      const norm = normalizeAlias(trimmed);
      if (!norm) continue;
      if (!allowTakenStrong && ownedByOther(norm, e.kind, e.id)) continue;
      stmt.addAlias.run(norm, e.id);
      if (!known.has(norm)) {
        known.add(norm);
        added.push(trimmed);
      }
    }
    if (added.length) stmt.setAliases.run(JSON.stringify([...e.aliases, ...added]), ctx.clock.now(), e.id);
    return added;
  };

  const similar = (kind: EntityKind, vec: Float32Array, limit = 5): { id: string; sim: number }[] => {
    let rows: { id: string; d: number }[];
    try {
      rows = db
        .prepare<{ id: string; d: number }>(
          `SELECT e.id, vec_distance_cosine(ee.embedding, ?) AS d FROM entity_embeddings ee
           JOIN entities e ON e.id = ee.entity_id WHERE e.kind = ? ORDER BY d ASC LIMIT ?`,
        )
        .all(vecBlob(vec), kind, limit);
    } catch {
      // sqlite-vec not loaded: compare in JS.
      rows = stmt.sameKindVecs
        .all(kind)
        .map((r) => ({ id: r.id, d: 1 - cosine(vec, blobVec(r.embedding)) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, limit);
    }
    return rows.map((r) => ({ id: r.id, sim: 1 - r.d }));
  };

  const findByAlias = (alias: string, kind?: EntityKind): Entity[] => {
    const norm = normalizeAlias(alias);
    if (!norm) return [];
    return stmt.byAlias
      .all(norm)
      .map(toEntity)
      .filter((e) => !kind || e.kind === kind);
  };

  const api: Entities = {
    get,
    list(o = {}) {
      const where: string[] = [];
      const args: unknown[] = [];
      if (o.kind) {
        where.push('e.kind = ?');
        args.push(o.kind);
      }
      if (o.q?.trim()) {
        const q = normalizeAlias(o.q);
        where.push(
          `(e.id IN (SELECT entity_id FROM entity_aliases WHERE alias_norm LIKE ? ESCAPE '\\') OR lower(e.name) LIKE ? ESCAPE '\\')`,
        );
        const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        args.push(like, like);
      }
      const sql = `SELECT e.* FROM entities e ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY e.updated_at DESC, e.id LIMIT ?`;
      return db
        .prepare<EntityRow>(sql)
        .all(...args, o.limit ?? 200)
        .map(toEntity);
    },
    withLinks(id, memories) {
      const e = get(id);
      if (!e) return undefined;
      const links = stmt.linksOf.all(id).map(toLink);
      const memIds = uniq(links.filter((l) => l.target_type === 'memory').map((l) => l.target_id));
      return { ...e, links, ...(memories ? { memories: memories(memIds) } : {}) };
    },
    findByAlias,
    mentionedIn(text, limit = 10) {
      const grams = aliasNgrams(text).slice(0, MAX_MENTION_GRAMS);
      if (grams.length === 0) return [];
      // Bound the bound parameters (SQLite's limit is 32766): long texts query in batches.
      const rows: (EntityRow & { alias_norm: string })[] = [];
      for (const part of batches(grams, MENTION_BATCH)) {
        rows.push(
          ...db
            .prepare<EntityRow & { alias_norm: string }>(
              `SELECT e.*, a.alias_norm FROM entity_aliases a JOIN entities e ON e.id = a.entity_id
               WHERE a.alias_norm IN (${placeholders(part.length)})`,
            )
            .all(...part),
        );
      }
      // Longer alias matches first ("sarah chen" beats "sarah").
      rows.sort((a, b) => b.alias_norm.length - a.alias_norm.length || a.created_at - b.created_at);
      const seen = new Set<string>();
      const out: { entity: Entity; alias: string }[] = [];
      for (const r of rows) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push({ entity: toEntity(r), alias: r.alias_norm });
        if (out.length >= limit) break;
      }
      return out;
    },
    resolve(d, vec) {
      const name = d.name.trim();
      const names = uniq([name, ...(d.aliases ?? []).map((a) => a.trim())]).filter((n) => normalizeAlias(n));
      const pick = (hits: Entity[], preferred?: string): Entity | undefined => {
        if (hits.length <= 1) return hits[0];
        const targetNorm = normalizeAlias(preferred ?? name);
        // Several entities share this alias: the one named exactly so, else the closest name
        // embedding, else the oldest.
        const exact = hits.find((h) => normalizeAlias(h.name) === targetNorm);
        if (exact) return exact;
        if (vec) {
          const scored = hits
            .map((h) => {
              const v = stmt.getVec.get(h.id);
              return { h, sim: v ? cosine(vec, blobVec(v.embedding)) : -1 };
            })
            .sort((a, b) => b.sim - a.sim);
          if (scored[0] && scored[0].sim > 0) return scored[0].h;
        }
        return hits[0];
      };
      let changed: { op: 'create' | 'update'; id: string; cause?: string } | null = null;
      const result = db.transaction((): ResolveResult => {
        const accept = (hit: Entity, matchedBy: 'alias' | 'embedding' = 'alias'): ResolveResult => {
          const added = addAliases(hit, names);
          if (added.length) {
            reindex(hit.id);
            changed = { op: 'update', id: hit.id, cause: 'alias_merge' };
          }
          return { entity: get(hit.id)!, created: false, aliasesAdded: added, matchedBy };
        };
        // 1. Match strong aliases across `[name, ...aliases]` first so a shared weak first name
        //    never steals a strong alias belonging to another entity.
        for (const n of names) {
          if (!isStrongAlias(n)) continue;
          const hit = pick(findByAlias(n, d.kind), n);
          if (hit) return accept(hit);
        }
        // 2. Weak primary name fallback (only when compatible with any multi-word aliases on the draft).
        if (!isStrongAlias(name)) {
          const extraMultiWord = names.slice(1).filter((a) => isStrongAlias(a) && !/[@#]/.test(a));
          const hits = findByAlias(name, d.kind).filter(
            (h) => extraMultiWord.length === 0 || extraMultiWord.every((a) => namesCompatible(h.name, a)),
          );
          const byName = pick(hits);
          if (byName) return accept(byName);
        }
        // 3. Weak secondary aliases: require a compatible canonical name or close name embedding.
        for (const n of names.slice(1)) {
          if (isStrongAlias(n)) continue;
          for (const hit of findByAlias(n, d.kind)) {
            if (namesCompatible(hit.name, name)) return accept(hit);
            const v = vec ? stmt.getVec.get(hit.id) : undefined;
            if (vec && v && cosine(vec, blobVec(v.embedding)) > RETRIEVAL.entityMergeCosine) return accept(hit);
          }
        }
        // 4. Same-kind name embedding similarity.
        if (vec) {
          const best = similar(d.kind, vec, 1)[0];
          if (best && best.sim > RETRIEVAL.entityMergeCosine) {
            const hit = get(best.id)!;
            return accept(hit, 'embedding');
          }
        }
        // 5. Create new canonical entity (never attaching strong aliases uniquely owned elsewhere).
        const id = ctx.newId();
        const now = ctx.clock.now();
        const safeSecondary = names
          .filter((n) => normalizeAlias(n) !== normalizeAlias(name))
          .filter((n) => !ownedByOther(normalizeAlias(n), d.kind));
        stmt.insert.run(id, d.kind, name, JSON.stringify(safeSecondary), now, now);
        const primaryNorm = normalizeAlias(name);
        if (primaryNorm) stmt.addAlias.run(primaryNorm, id);
        for (const n of safeSecondary) stmt.addAlias.run(normalizeAlias(n), id);
        if (vec) stmt.storeVec.run(id, vecBlob(vec), now);
        reindex(id);
        changed = { op: 'create', id };
        return { entity: get(id)!, created: true, aliasesAdded: [], matchedBy: 'created' };
      })();
      if (changed) {
        const ev = changed as { op: 'create' | 'update'; id: string; cause?: string };
        emitChanged(ctx, { entity: 'entity', op: ev.op, id: ev.id, ...(ev.cause ? { cause: ev.cause } : {}) });
      }
      return result;
    },
    similar,
    storeEmbedding(id, vec) {
      if (vec.length !== VEC_DIM) throw new RangeError(`entity embedding dimension ${vec.length} != ${VEC_DIM}`);
      stmt.storeVec.run(id, vecBlob(vec), ctx.clock.now());
    },
    embedding(id) {
      const r = stmt.getVec.get(id);
      return r ? blobVec(r.embedding) : undefined;
    },
    link(entityId, targetType, targetId, rel, o = {}) {
      if (targetType === 'entity' && targetId === entityId) return;
      stmt.upsertLink.run(entityId, targetType, targetId, rel, o.weight ?? 1, o.validFrom ?? null, o.validTo ?? null);
    },
    closeLinksTo(targetType, targetId, validTo) {
      stmt.closeLinksTo.run(validTo, targetType, targetId, validTo);
    },
    copyLinks(targetType, fromId, toId, validFrom) {
      for (const l of stmt.linksTo.all(targetType, fromId)) {
        stmt.upsertLink.run(l.entity_id, targetType, toId, l.rel, l.weight, validFrom ?? l.valid_from, null);
      }
    },
    deleteLinksTo(targetType, targetId) {
      stmt.deleteLinksTo.run(targetType, targetId);
    },
    linksOf: (entityId) => stmt.linksOf.all(entityId).map(toLink),
    setSummary(id, summary) {
      stmt.setSummary.run(summary.trim() || null, ctx.clock.now(), id);
      reindex(id);
      emitChanged(ctx, { entity: 'entity', op: 'update', id, cause: 'summary' });
    },
    merge(keepId, dropId, cause = 'merge') {
      if (keepId === dropId) return;
      db.transaction(() => {
        const keep = get(keepId);
        const drop = get(dropId);
        if (!keep || !drop) return;
        addAliases(keep, [drop.name, ...drop.aliases], true);
        db.prepare('UPDATE OR IGNORE entity_aliases SET entity_id = ? WHERE entity_id = ?').run(keepId, dropId);
        db.prepare('DELETE FROM entity_aliases WHERE entity_id = ?').run(dropId);
        // Outgoing links of the dropped entity.
        for (const l of stmt.linksOf.all(dropId)) {
          if (!(l.target_type === 'entity' && l.target_id === keepId)) {
            stmt.mergeLink.run(keepId, l.target_type, l.target_id, l.rel, l.weight, l.valid_from, l.valid_to);
          }
        }
        db.prepare('DELETE FROM entity_links WHERE entity_id = ?').run(dropId);
        // Incoming entity→entity links.
        for (const l of stmt.linksTo.all('entity', dropId)) {
          if (l.entity_id !== keepId) {
            stmt.mergeLink.run(l.entity_id, 'entity', keepId, l.rel, l.weight, l.valid_from, l.valid_to);
          }
        }
        stmt.deleteLinksTo.run('entity', dropId);
        // Memories pointing at the dropped entity.
        const rows = db
          .prepare<{ id: string; entity_ids: string }>(
            `SELECT id, entity_ids FROM memories WHERE entity_ids LIKE ? ESCAPE '\\'`,
          )
          .all(`%${JSON.stringify(dropId).replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        const upd = db.prepare('UPDATE memories SET entity_ids = ? WHERE id = ?');
        for (const r of rows) {
          const ids = parseStringArray(r.entity_ids);
          if (!ids.includes(dropId)) continue;
          upd.run(JSON.stringify(uniq(ids.map((x) => (x === dropId ? keepId : x)))), r.id);
        }
        if (!keep.summary && drop.summary) stmt.setSummary.run(drop.summary, ctx.clock.now(), keepId);
        db.prepare('DELETE FROM entity_embeddings WHERE entity_id = ?').run(dropId);
        db.prepare('DELETE FROM entities WHERE id = ?').run(dropId);
        indexer.unindex({ type: 'entity', id: dropId });
        reindex(keepId);
      })();
      emitChanged(ctx, { entity: 'entity', op: 'delete', id: dropId, cause });
      emitChanged(ctx, { entity: 'entity', op: 'update', id: keepId, cause });
    },
    ensureAliases() {
      const rows = db
        .prepare<EntityRow>(
          'SELECT e.* FROM entities e WHERE NOT EXISTS (SELECT 1 FROM entity_aliases a WHERE a.entity_id = e.id)',
        )
        .all();
      let n = 0;
      for (const r of rows) {
        const e = toEntity(r);
        for (const a of [e.name, ...e.aliases]) {
          const norm = normalizeAlias(a);
          if (norm) n += stmt.addAlias.run(norm, e.id).changes;
        }
      }
      return n;
    },
    reindex,
  };
  return api;
}
