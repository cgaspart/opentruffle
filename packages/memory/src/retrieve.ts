import {
  type ChunkOwner,
  type ChunkOwnerType,
  type Citation,
  type MemoryKind,
  type MemoryTrust,
  RERANK_ENGINE_DEFAULTS,
  RETRIEVAL,
  type RetrievedItem,
  RetrieveOpts,
  type Retriever,
} from '@opentruffle/shared';
import type { MemoryContext } from './context.js';
import type { Entities } from './entities.js';
import { ftsQuery } from './fts.js';
import { graphLeg } from './graph.js';
import type { Indexer } from './indexer.js';
import { isRetracted, type MemoryRow, NOT_RETRACTED_SQL, type ProfileRow } from './repo.js';
import { rerankScores } from './rerank.js';
import { parseTemporal } from './temporal.js';
import { nodeTrust } from './trust.js';
import {
  blobVec,
  cosine,
  estimateTokens,
  parseStringArray,
  placeholders,
  truncate,
  uniq,
  validityMarker,
  vecBlob,
  words,
} from './util.js';

const DAY = 86_400_000;
/** Raw rows fetched per leg before eligibility filtering (filters may drop many). */
const OVERSAMPLE = 4;
/** Default result count when neither `limit` nor `budget_tokens` is given. */
export const DEFAULT_LIMIT = 20;
/** Weight of the reranker's relevance vs the fused rank in the blended score. */
const RERANK_WEIGHT = 0.7;
/** Max rows scanned during filtered cosine fallback when global KNN is starved by other owner types. */
const MAX_FILTERED_VEC_SCAN = 10_000;

function interleave<T>(groups: T[][]): T[] {
  const nonEmpty = groups.filter((g) => g.length > 0);
  const out: T[] = [];
  for (let i = 0; ; i++) {
    let added = false;
    for (const g of nonEmpty) {
      if (i < g.length) {
        out.push(g[i]!);
        added = true;
      }
    }
    if (!added) break;
  }
  return out;
}

export type LegName = 'lexical' | 'semantic' | 'graph' | 'temporal';

interface ChunkHit {
  id: number;
  owner_type: string;
  owner_id: string;
  text: string;
  occurred_at: number | null;
}

interface NodeMeta {
  id: number;
  thread_id: number;
  role: string;
  kind: string;
  source_app: string | null;
  source_uri: string | null;
  occurred_at: number | null;
  created_at: number;
}

interface ContextItemMeta {
  id: string;
  app_id: string;
  uris: string;
  occurred_at: number | null;
  ingested_at: number;
}

interface Candidate {
  key: string;
  owner: ChunkOwner;
  chunkId: number;
  text: string;
  chunkOccurredAt: number | null;
  ranks: Partial<Record<LegName, number>>;
  graphScore?: number;
  memory?: MemoryRow;
  profile?: ProfileRow;
  node?: NodeMeta;
  contextItem?: ContextItemMeta;
  entity?: { id: string; name: string; kind: string; updated_at: number };
  attachment?: { id: string; filename: string | null; created_at: number; userOwned?: boolean };
  /** Owner timestamp (occurred_at / valid_from / created_at). */
  ts: number | null;
  prior: number;
  fused: number;
  rerank?: number;
  score: number;
  historical: boolean;
}

/** Exclusions used by recall: nodes already in the thread's active context. */
export interface RecallExclusion {
  threadId: number;
  /** Nodes of `threadId` with id greater than this are in the active context. */
  afterNodeId: number;
}

export interface SearchExtras {
  exclude?: RecallExclusion | undefined;
  signal?: AbortSignal | undefined;
}

export interface SearchDebug {
  temporal: ReturnType<typeof parseTemporal>;
  legs: Record<LegName, number>;
  reranked: boolean;
  window: { from?: number; to?: number; asOf?: number; historical: boolean };
}

export interface Retrieval extends Retriever {
  /** `search` plus diagnostics (leg sizes, parsed time scope, whether reranking ran). */
  searchDetailed(
    q: string,
    o: RetrieveOpts,
    extras?: SearchExtras,
  ): Promise<{ items: RetrievedItem[]; debug: SearchDebug }>;
  embedQuery(q: string): Promise<Float32Array | null>;
}

const keyOf = (o: ChunkOwner) => `${o.type}:${o.id}`;

/** Type/kind boost (§4.6 step 5). */
export function typeBoost(type: string, kind?: MemoryKind | null): number {
  const tb = RETRIEVAL.typeBoost as Record<string, number>;
  if (type === 'memory') return (kind && (RETRIEVAL.kindBoost as Record<string, number>)[kind]) || tb.memory!;
  return tb[type] ?? 1;
}

export const trustBoost = (t: MemoryTrust | null | undefined): number =>
  t ? (RETRIEVAL.trustBoost as Record<string, number>)[t]! : 1;

/** 45-day half-life recency factor relative to `ref`. */
export function recencyDecay(ts: number | null, ref: number): number {
  if (ts === null) return 1;
  const ageDays = Math.max(0, ref - ts) / DAY;
  return 0.5 ** (ageDays / RETRIEVAL.nodeHalfLifeDays);
}

/** Maximal Marginal Relevance selection (λ·relevance − (1−λ)·max similarity to selected). */
export function mmrSelect<T>(
  items: T[],
  relevance: (t: T) => number,
  similarity: (a: T, b: T) => number,
  k: number,
  lambda: number = RETRIEVAL.mmrLambda,
): T[] {
  const max = Math.max(...items.map(relevance), 1e-9);
  const pool = items.slice();
  const out: T[] = [];
  while (out.length < k && pool.length) {
    let bestI = 0;
    let best = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < pool.length; i++) {
      const rel = relevance(pool[i]!) / max;
      let sim = 0;
      for (const s of out) sim = Math.max(sim, similarity(pool[i]!, s));
      const v = lambda * rel - (1 - lambda) * sim;
      if (v > best) {
        best = v;
        bestI = i;
      }
    }
    out.push(pool.splice(bestI, 1)[0]!);
  }
  return out;
}

/** Reciprocal Rank Fusion contribution of a 1-based rank. */
export const rrf = (rank: number | undefined, k: number = RETRIEVAL.rrfK): number =>
  rank === undefined ? 0 : 1 / (k + rank);

export function createRetrieval(ctx: MemoryContext, indexer: Indexer, entities: Entities): Retrieval {
  const { db } = ctx;
  const queryCache = new Map<string, Float32Array>();

  async function embedQuery(q: string): Promise<Float32Array | null> {
    const hit = queryCache.get(q);
    if (hit) {
      queryCache.delete(q);
      queryCache.set(q, hit);
      return hit;
    }
    try {
      const [v] = await ctx.embed.embed([q], 'query');
      if (!v) return null;
      queryCache.set(q, v);
      if (queryCache.size > 64) queryCache.delete(queryCache.keys().next().value!);
      return v;
    } catch (err) {
      ctx.log.warn('query embedding failed; semantic leg skipped', { err: String(err) });
      return null;
    }
  }

  const typeSql = (types: readonly string[] | undefined, alias = 'c') =>
    types?.length
      ? { sql: ` AND ${alias}.owner_type IN (${placeholders(types.length)})`, args: [...types] }
      : { sql: '', args: [] };

  function lexicalLeg(q: string, types: readonly string[] | undefined, n: number): ChunkHit[] {
    const fq = ftsQuery(q);
    if (!fq) return [];
    const t = typeSql(types);
    try {
      return db
        .prepare<ChunkHit>(
          `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks_fts f JOIN chunks c ON c.id = f.rowid
           WHERE chunks_fts MATCH ?${t.sql} ORDER BY bm25(chunks_fts) LIMIT ?`,
        )
        .all(fq, ...t.args, n);
    } catch (err) {
      ctx.log.warn('lexical leg failed', { err: String(err) });
      return [];
    }
  }

  function filteredSemanticLeg(vec: Float32Array, types: readonly string[], n: number): ChunkHit[] {
    const t = typeSql(types);
    try {
      return db
        .prepare<ChunkHit>(
          `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at
           FROM (
             SELECT id, owner_type, owner_id, text, occurred_at
             FROM chunks c
             WHERE c.embedded = 1${t.sql}
             ORDER BY c.occurred_at DESC, c.id DESC
             LIMIT ?
           ) c
           JOIN chunks_vec cv ON cv.rowid = c.id
           ORDER BY vec_distance_cosine(cv.embedding, ?) ASC
           LIMIT ?`,
        )
        .all(...t.args, MAX_FILTERED_VEC_SCAN, vecBlob(vec), n);
    } catch {
      const rows = db
        .prepare<ChunkHit & { embedding: Buffer }>(
          `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at, cv.embedding
           FROM (
             SELECT id, owner_type, owner_id, text, occurred_at
             FROM chunks c
             WHERE c.embedded = 1${t.sql}
             ORDER BY c.occurred_at DESC, c.id DESC
             LIMIT ?
           ) c
           JOIN chunks_vec cv ON cv.rowid = c.id`,
        )
        .all(...t.args, MAX_FILTERED_VEC_SCAN);
      return rows
        .map((r) => ({ r, sim: cosine(vec, blobVec(r.embedding)) }))
        .sort((a, b) => b.sim - a.sim)
        .slice(0, n)
        .map(({ r }) => ({
          id: r.id,
          owner_type: r.owner_type,
          owner_id: r.owner_id,
          text: r.text,
          occurred_at: r.occurred_at,
        }));
    }
  }

  function semanticLeg(vec: Float32Array, types: readonly string[] | undefined, n: number): ChunkHit[] {
    try {
      const knn = db
        .prepare<{ rowid: number; distance: number }>(
          'SELECT rowid, distance FROM chunks_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance',
        )
        .all(vecBlob(vec), n);
      if (knn.length === 0) return [];
      const ids = knn.map((r) => Number(r.rowid));
      const t = typeSql(types);
      const rows = db
        .prepare<ChunkHit>(
          `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks c
           WHERE c.id IN (${placeholders(ids.length)})${t.sql}`,
        )
        .all(...ids, ...t.args);
      const byId = new Map(rows.map((r) => [r.id, r]));
      const filtered = ids.map((id) => byId.get(id)).filter((x): x is ChunkHit => !!x);
      // When global KNN saturated k and a narrow `types` filter yielded fewer hits than needed,
      // high-volume document/node chunks may have starved the requested types: scan filtered types.
      if (types?.length && knn.length >= n && filtered.length < n) {
        return filteredSemanticLeg(vec, types, n);
      }
      return filtered;
    } catch (err) {
      ctx.log.warn('semantic leg failed', { err: String(err) });
      return [];
    }
  }

  function temporalLeg(
    scope: { from?: number | undefined; to?: number | undefined; asOf?: number | undefined },
    types: readonly string[] | undefined,
    n: number,
  ): ChunkHit[] {
    const t = typeSql(types);
    const wantMemory = !types?.length || types.includes('memory');
    const wantProfile = !types?.length || types.includes('profile');
    const wantOther = !types?.length || types.some((x) => x !== 'memory' && x !== 'profile' && x !== 'entity');
    if (scope.asOf !== undefined) {
      const mems = wantMemory
        ? db
            .prepare<ChunkHit>(
              `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks c
               JOIN memories m ON c.owner_type = 'memory' AND m.id = c.owner_id
               WHERE c.seq = 0 AND ${NOT_RETRACTED_SQL('m')}
                 AND COALESCE(m.valid_from, m.created_at) <= ?
                 AND (m.valid_to IS NULL OR (m.valid_to > COALESCE(m.valid_from, m.created_at) AND m.valid_to > ?))
               ORDER BY COALESCE(m.valid_from, m.created_at) DESC LIMIT ?`,
            )
            .all(scope.asOf, scope.asOf, n)
        : [];
      const profs = wantProfile
        ? db
            .prepare<ChunkHit>(
              `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks c
               JOIN profile_entries p ON c.owner_type = 'profile' AND p.id = c.owner_id
               WHERE c.seq = 0 AND ${NOT_RETRACTED_SQL('p')}
                 AND COALESCE(p.valid_from, p.created_at) <= ?
                 AND (p.valid_to IS NULL OR (p.valid_to > COALESCE(p.valid_from, p.created_at) AND p.valid_to > ?))
               ORDER BY COALESCE(p.valid_from, p.created_at) DESC LIMIT ?`,
            )
            .all(scope.asOf, scope.asOf, n)
        : [];
      const others = wantOther
        ? db
            .prepare<ChunkHit>(
              `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks c
               WHERE c.seq = 0 AND c.owner_type NOT IN ('memory', 'profile', 'entity') AND c.occurred_at <= ?${t.sql}
               ORDER BY c.occurred_at DESC LIMIT ?`,
            )
            .all(scope.asOf, ...t.args, n)
        : [];
      return interleave([mems, profs, others]);
    }
    if (scope.from === undefined && scope.to === undefined) return [];
    const from = scope.from ?? 0;
    const to = scope.to ?? Number.MAX_SAFE_INTEGER;
    // Half-open non-empty interval overlap: [start, end) overlaps [from, to] iff
    // start <= to AND (end IS NULL OR (end > start AND end > from)).
    const mems = wantMemory
      ? db
          .prepare<ChunkHit>(
            `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks c
             JOIN memories m ON c.owner_type = 'memory' AND m.id = c.owner_id
             WHERE c.seq = 0 AND ${NOT_RETRACTED_SQL('m')}
               AND COALESCE(m.valid_from, m.created_at) <= ?
               AND (m.valid_to IS NULL OR (m.valid_to > COALESCE(m.valid_from, m.created_at) AND m.valid_to > ?))
             ORDER BY COALESCE(m.valid_from, m.created_at) DESC LIMIT ?`,
          )
          .all(to, from, n)
      : [];
    const profs = wantProfile
      ? db
          .prepare<ChunkHit>(
            `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks c
             JOIN profile_entries p ON c.owner_type = 'profile' AND p.id = c.owner_id
             WHERE c.seq = 0 AND ${NOT_RETRACTED_SQL('p')}
               AND COALESCE(p.valid_from, p.created_at) <= ?
               AND (p.valid_to IS NULL OR (p.valid_to > COALESCE(p.valid_from, p.created_at) AND p.valid_to > ?))
             ORDER BY COALESCE(p.valid_from, p.created_at) DESC LIMIT ?`,
          )
          .all(to, from, n)
      : [];
    const others = wantOther
      ? db
          .prepare<ChunkHit>(
            `SELECT c.id, c.owner_type, c.owner_id, c.text, c.occurred_at FROM chunks c
             WHERE c.seq = 0 AND c.owner_type NOT IN ('memory', 'profile', 'entity')
               AND c.occurred_at BETWEEN ? AND ?${t.sql}
             ORDER BY c.occurred_at DESC LIMIT ?`,
          )
          .all(from, to, ...t.args, n)
      : [];
    return interleave([mems, profs, others]);
  }

  const firstChunk = db.prepare<ChunkHit>(
    'SELECT id, owner_type, owner_id, text, occurred_at FROM chunks WHERE owner_type = ? AND owner_id = ? ORDER BY seq LIMIT 1',
  );

  function loadMeta(cands: Map<string, Candidate>): void {
    const ids = (type: string) => uniq([...cands.values()].filter((c) => c.owner.type === type).map((c) => c.owner.id));
    const fetch = <R>(sql: (n: number) => string, list: (string | number)[]): R[] => {
      const out: R[] = [];
      for (let i = 0; i < list.length; i += 500) {
        const part = list.slice(i, i + 500);
        out.push(...db.prepare<R>(sql(part.length)).all(...part));
      }
      return out;
    };
    const mem = new Map(
      fetch<MemoryRow>((n) => `SELECT * FROM memories WHERE id IN (${placeholders(n)})`, ids('memory')).map((r) => [
        r.id,
        r,
      ]),
    );
    const prof = new Map(
      fetch<ProfileRow>((n) => `SELECT * FROM profile_entries WHERE id IN (${placeholders(n)})`, ids('profile')).map(
        (r) => [r.id, r],
      ),
    );
    const nodeIds = ids('node')
      .map(Number)
      .filter((n) => Number.isInteger(n));
    const nodes = new Map(
      fetch<NodeMeta>(
        (n) =>
          `SELECT id, thread_id, role, kind, source_app, source_uri, occurred_at, created_at FROM nodes WHERE id IN (${placeholders(n)})`,
        nodeIds,
      ).map((r) => [String(r.id), r]),
    );
    const items = new Map(
      fetch<ContextItemMeta>(
        (n) => `SELECT id, app_id, uris, occurred_at, ingested_at FROM context_items WHERE id IN (${placeholders(n)})`,
        ids('context_item'),
      ).map((r) => [r.id, r]),
    );
    const ents = new Map(
      fetch<{ id: string; name: string; kind: string; updated_at: number }>(
        (n) => `SELECT id, name, kind, updated_at FROM entities WHERE id IN (${placeholders(n)})`,
        ids('entity'),
      ).map((r) => [r.id, r]),
    );
    const attIds = uniq([...ids('attachment'), ...ids('caption'), ...ids('document')]);
    const attProv = new Map(
      fetch<{ attachment_id: string; user_nodes: number; ext_nodes: number }>(
        (n) =>
          `SELECT na.attachment_id,
                  SUM(CASE WHEN n.role = 'user' AND n.kind = 'message' AND n.source_app IS NULL THEN 1 ELSE 0 END) AS user_nodes,
                  SUM(CASE WHEN n.source_app IS NOT NULL OR n.role != 'user' OR n.kind != 'message' THEN 1 ELSE 0 END) AS ext_nodes
           FROM node_attachments na
           JOIN nodes n ON n.id = na.node_id
           WHERE na.attachment_id IN (${placeholders(n)})
           GROUP BY na.attachment_id`,
        attIds,
      ).map((r) => [r.attachment_id, r.user_nodes > 0 && r.ext_nodes === 0]),
    );
    const atts = new Map(
      fetch<{ id: string; filename: string | null; created_at: number }>(
        (n) => `SELECT id, filename, created_at FROM attachments WHERE id IN (${placeholders(n)})`,
        attIds,
      ).map((r) => [r.id, { ...r, userOwned: attProv.get(r.id) === true }]),
    );
    for (const c of cands.values()) {
      const id = c.owner.id;
      switch (c.owner.type) {
        case 'memory': {
          const r = mem.get(id);
          if (r) {
            c.memory = r;
            c.ts = r.valid_from ?? r.created_at;
          }
          break;
        }
        case 'profile': {
          const r = prof.get(id);
          if (r) {
            c.profile = r;
            c.ts = r.valid_from ?? r.created_at;
          }
          break;
        }
        case 'node': {
          const r = nodes.get(id);
          if (r) {
            c.node = r;
            c.ts = r.occurred_at ?? r.created_at;
          }
          break;
        }
        case 'context_item': {
          const r = items.get(id);
          if (r) {
            c.contextItem = r;
            c.ts = r.occurred_at ?? r.ingested_at;
          }
          break;
        }
        case 'entity': {
          const r = ents.get(id);
          if (r) {
            c.entity = r;
            c.ts = r.updated_at;
          }
          break;
        }
        default: {
          const r = atts.get(id);
          if (r) c.attachment = r;
          c.ts = c.chunkOccurredAt ?? r?.created_at ?? null;
        }
      }
    }
  }

  interface Scope {
    from?: number | undefined;
    to?: number | undefined;
    asOf?: number | undefined;
    includeHistorical: boolean;
    now: number;
  }

  /** Bi-temporal validity of a memory/profile row under the query scope (§4.6 leg 4). */
  function validUnder(
    r: {
      retired_at: number | null;
      valid_from: number | null;
      valid_to: number | null;
      retire_reason: string | null;
      created_at: number;
    },
    s: Scope,
  ): { ok: boolean; historical: boolean } {
    if (isRetracted(r)) return { ok: false, historical: false };
    const start = r.valid_from ?? r.created_at;
    const end = r.valid_to;
    const active = r.retired_at === null && (end === null || end > s.now);
    if (s.asOf !== undefined) {
      const ok = start <= s.asOf && (end === null || (end > start && end > s.asOf));
      return { ok, historical: ok && !active };
    }
    if (s.from !== undefined || s.to !== undefined) {
      const from = s.from ?? 0;
      const to = s.to ?? Number.MAX_SAFE_INTEGER;
      const overlaps = start <= to && (end === null || (end > start && end > from));
      if (!overlaps) return { ok: false, historical: false };
      if (active) return { ok: true, historical: false };
      return { ok: s.includeHistorical || to < s.now, historical: true };
    }
    if (active) return { ok: true, historical: false };
    return { ok: s.includeHistorical, historical: true };
  }

  function eligible(c: Candidate, o: RetrieveOpts, s: Scope, extras: SearchExtras): boolean {
    const type = c.owner.type;
    if (o.types?.length && !o.types.includes(type)) return false;
    const typesExplicit = !!o.types?.length;
    if (o.kinds?.length && type !== 'memory' && !typesExplicit) return false;
    if (o.tags?.length && type !== 'memory') return false;
    const inWindow = (ts: number | null): boolean => {
      if (ts === null) return s.from === undefined && s.to === undefined && s.asOf === undefined;
      if (s.asOf !== undefined) return ts <= s.asOf;
      if (s.from !== undefined && ts < s.from) return false;
      if (s.to !== undefined && ts > s.to) return false;
      return true;
    };
    switch (type) {
      case 'memory': {
        const r = c.memory;
        if (!r) return false;
        if (o.kinds?.length && !o.kinds.includes(r.kind)) return false;
        if (o.tags?.length) {
          const tags = parseStringArray(r.tags);
          if (!o.tags.some((t) => tags.includes(t))) return false;
        }
        const v = validUnder(r, s);
        c.historical = v.historical;
        return v.ok;
      }
      case 'profile': {
        const r = c.profile;
        if (!r) return false;
        const v = validUnder(r, s);
        c.historical = v.historical;
        return v.ok;
      }
      case 'node': {
        const n = c.node;
        if (!n) return false;
        if (o.thread_id !== undefined && n.thread_id !== o.thread_id) return false;
        if (extras.exclude && n.thread_id === extras.exclude.threadId && n.id > extras.exclude.afterNodeId)
          return false;
        // Derived context (recall packs, bulletin digests) is not history.
        if (n.role === 'context' && !n.source_app) return false;
        return inWindow(c.ts);
      }
      case 'context_item':
        return !!c.contextItem && inWindow(c.ts);
      case 'entity':
        return !!c.entity;
      default:
        return inWindow(c.ts);
    }
  }

  function citationFor(c: Candidate): Citation {
    const base: Citation = { owner_type: c.owner.type, owner_id: c.owner.id, quote: truncate(c.text, 240) };
    if (c.node) {
      return {
        ...base,
        node_id: c.node.id,
        thread_id: c.node.thread_id,
        ...(c.node.source_app ? { app_id: c.node.source_app } : {}),
        ...(c.node.source_uri ? { uri: c.node.source_uri } : {}),
        ...(c.ts !== null ? { occurred_at: c.ts } : {}),
      };
    }
    if (c.memory) {
      return { ...base, title: c.memory.kind, ...(c.ts !== null ? { occurred_at: c.ts } : {}) };
    }
    if (c.profile) return { ...base, title: c.profile.key, quote: truncate(c.profile.value, 240) };
    if (c.contextItem) {
      const uri = parseStringArray(c.contextItem.uris)[0];
      return {
        ...base,
        app_id: c.contextItem.app_id,
        title: c.contextItem.app_id,
        ...(uri ? { uri } : {}),
        ...(c.ts !== null ? { occurred_at: c.ts } : {}),
      };
    }
    if (c.entity) return { ...base, title: c.entity.name };
    if (c.attachment?.filename) return { ...base, title: c.attachment.filename };
    return base;
  }

  function candidateTrust(c: Candidate): MemoryTrust | undefined {
    if (c.memory) return c.memory.trust;
    if (c.profile) return c.profile.trust;
    if (c.contextItem) return 'external';
    if (c.node) {
      return nodeTrust({ role: c.node.role, kind: c.node.kind, source_app: c.node.source_app }) === 'external'
        ? 'external'
        : undefined;
    }
    if (c.owner.type === 'caption' || c.owner.type === 'attachment' || c.owner.type === 'document') {
      // Attachments/captions/documents without explicit direct user-message provenance come from
      // external apps/connectors or untrusted uploads: treat as external (0.85 penalty + unverified).
      return c.attachment?.userOwned ? undefined : 'external';
    }
    return undefined;
  }

  function toItem(c: Candidate): RetrievedItem {
    const validFrom = c.memory
      ? (c.memory.valid_from ?? c.memory.created_at)
      : c.profile
        ? (c.profile.valid_from ?? c.profile.created_at)
        : undefined;
    const validTo = c.memory ? c.memory.valid_to : c.profile ? c.profile.valid_to : undefined;
    const text = c.historical ? `${c.text} ${validityMarker(validFrom, validTo)}` : c.text;
    const trust = candidateTrust(c);
    return {
      owner: c.owner,
      chunk_id: c.chunkId,
      text,
      score: c.score,
      occurred_at: c.ts,
      ...(c.memory ? { kind: c.memory.kind } : {}),
      ...(trust ? { trust } : {}),
      ...(validFrom !== undefined ? { valid_from: validFrom, valid_to: validTo ?? null } : {}),
      citation: citationFor(c),
    };
  }

  function chunkVectors(ids: number[]): Map<number, Float32Array> {
    const out = new Map<number, Float32Array>();
    if (ids.length === 0) return out;
    try {
      const rows = db
        .prepare<{ rowid: number; embedding: Buffer }>(
          `SELECT rowid, embedding FROM chunks_vec WHERE rowid IN (${placeholders(ids.length)})`,
        )
        .all(...ids.map((i) => BigInt(i)));
      for (const r of rows) out.set(Number(r.rowid), blobVec(r.embedding));
    } catch (err) {
      ctx.log.debug('chunk vectors unavailable for MMR', { err: String(err) });
    }
    return out;
  }

  async function searchDetailed(
    q: string,
    raw: RetrieveOpts,
    extras: SearchExtras = {},
  ): Promise<{ items: RetrievedItem[]; debug: SearchDebug }> {
    const o = RetrieveOpts.parse(raw ?? {});
    const now = ctx.clock.now();
    const temporal = parseTemporal(q, now, ctx.settings.get('timezone'));
    const from = o.from ?? (o.as_of === undefined ? temporal.from : undefined);
    const to = o.to ?? (o.as_of === undefined ? temporal.to : undefined);
    const asOf = o.as_of ?? (o.from === undefined && o.to === undefined ? temporal.asOf : undefined);
    const scope: Scope = {
      from,
      to,
      asOf,
      includeHistorical:
        o.include_historical ?? (asOf !== undefined || temporal.historical || (to !== undefined && to < now)),
      now,
    };
    const limit = o.limit ?? (o.budget_tokens ? 40 : DEFAULT_LIMIT);
    const types = o.types?.length ? o.types : undefined;
    const lexQ = temporal.stripped.trim() || q;
    const legs: Record<LegName, number> = { lexical: 0, semantic: 0, graph: 0, temporal: 0 };

    const cands = new Map<string, Candidate>();
    const legHits: Record<LegName, string[]> = { lexical: [], semantic: [], graph: [], temporal: [] };
    const addHit = (leg: LegName, h: ChunkHit, graphScore?: number) => {
      const owner = { type: h.owner_type as ChunkOwnerType, id: h.owner_id };
      const key = keyOf(owner);
      let c = cands.get(key);
      if (!c) {
        c = {
          key,
          owner,
          chunkId: h.id,
          text: h.text,
          chunkOccurredAt: h.occurred_at,
          ranks: {},
          ts: null,
          prior: 1,
          fused: 0,
          score: 0,
          historical: false,
        };
        cands.set(key, c);
      }
      if (graphScore !== undefined) c.graphScore = Math.max(c.graphScore ?? 0, graphScore);
      if (!legHits[leg].includes(key)) legHits[leg].push(key);
    };

    // Leg 1: lexical (FTS5 BM25).
    for (const h of lexicalLeg(lexQ, types, RETRIEVAL.ftsTopK * OVERSAMPLE)) addHit('lexical', h);
    // Leg 2: semantic (sqlite-vec cosine, Harrier query instruction).
    if (o.vector !== false) {
      const vec = await embedQuery(q);
      if (vec) for (const h of semanticLeg(vec, types, RETRIEVAL.vecTopK * OVERSAMPLE)) addHit('semantic', h);
    }
    // Leg 3: entity graph hop.
    const hops = o.graph_hops ?? RETRIEVAL.graphMaxHops;
    if (hops > 0) {
      try {
        for (const g of graphLeg(ctx, entities, q, { hops, limit: RETRIEVAL.graphTopK * OVERSAMPLE, from, to, asOf })) {
          if (types && !types.includes(g.owner.type)) continue;
          const h = firstChunk.get(g.owner.type, g.owner.id);
          if (h) addHit('graph', h, g.score);
        }
      } catch (err) {
        // A failing leg degrades recall; it never fails the search.
        ctx.log.warn('graph leg failed', { err: String(err) });
      }
    }
    // Leg 4: temporal.
    for (const h of temporalLeg({ from, to, asOf }, types, RETRIEVAL.ftsTopK * OVERSAMPLE)) addHit('temporal', h);

    loadMeta(cands);
    const ok = new Set<string>();
    for (const c of cands.values()) if (eligible(c, o, scope, extras)) ok.add(c.key);

    const caps: Record<LegName, number> = {
      lexical: RETRIEVAL.ftsTopK,
      semantic: RETRIEVAL.vecTopK,
      graph: RETRIEVAL.graphTopK,
      temporal: RETRIEVAL.ftsTopK,
    };
    for (const leg of Object.keys(legHits) as LegName[]) {
      let keys = legHits[leg].filter((k) => ok.has(k));
      if (leg === 'graph')
        keys = keys.sort((a, b) => (cands.get(b)!.graphScore ?? 0) - (cands.get(a)!.graphScore ?? 0));
      keys = keys.slice(0, caps[leg]);
      legs[leg] = keys.length;
      keys.forEach((k, i) => {
        cands.get(k)!.ranks[leg] = i + 1;
      });
    }

    // Step 5: RRF fusion, type/kind and trust weighting, recency decay.
    const ref = to ?? asOf ?? now;
    const pool: Candidate[] = [];
    for (const key of ok) {
      const c = cands.get(key)!;
      const rrfSum = rrf(c.ranks.lexical) + rrf(c.ranks.semantic) + rrf(c.ranks.graph) + rrf(c.ranks.temporal);
      if (rrfSum === 0) continue;
      const kind = c.memory?.kind;
      let prior = typeBoost(c.owner.type, kind) * trustBoost(candidateTrust(c));
      if (c.memory) prior *= 0.75 + 0.25 * Math.min(1, Math.max(0, c.memory.confidence));
      const raw =
        c.owner.type === 'node' ||
        c.owner.type === 'context_item' ||
        c.owner.type === 'attachment' ||
        c.owner.type === 'caption' ||
        c.owner.type === 'document' ||
        kind === 'episode';
      if (raw) prior *= recencyDecay(c.ts, ref);
      c.prior = prior;
      c.fused = rrfSum * prior;
      c.score = c.fused;
      pool.push(c);
    }
    pool.sort((a, b) => b.fused - a.fused);

    // Step 6: cross-encoder rerank of the top 40 (skipped cleanly when unavailable).
    let reranked = false;
    let ranked = pool;
    if (o.rerank !== false && ctx.rerank && pool.length > 1) {
      const top = pool.slice(0, RETRIEVAL.rerankTopK);
      const scores = await rerankScores(
        ctx.rerank,
        q,
        top.map((c) => c.text),
        {
          timeoutMs: RERANK_ENGINE_DEFAULTS.timeoutMs,
          ...(extras.signal ? { signal: extras.signal } : {}),
          onError: (err) => ctx.log.warn('rerank unavailable; keeping fused ranking', { err: String(err) }),
        },
      );
      if (scores) {
        reranked = true;
        const maxFused = Math.max(...top.map((c) => c.fused), 1e-9);
        top.forEach((c, i) => {
          c.rerank = scores[i]!;
          c.score = RERANK_WEIGHT * scores[i]! * c.prior + (1 - RERANK_WEIGHT) * (c.fused / maxFused);
        });
        top.sort((a, b) => b.score - a.score);
        const floor = Math.min(...top.map((c) => c.score));
        const rest = pool.slice(RETRIEVAL.rerankTopK);
        const maxRest = Math.max(...rest.map((c) => c.fused), 1e-9);
        for (const c of rest) c.score = floor * 0.99 * (c.fused / maxRest);
        ranked = [...top, ...rest];
      }
    }

    // Step 7: MMR diversity, then pack into the token budget.
    const lambda = o.mmr_lambda ?? RETRIEVAL.mmrLambda;
    const vecs = chunkVectors(ranked.slice(0, Math.max(limit * 3, 60)).map((c) => c.chunkId));
    const toks = new Map<string, Set<string>>();
    const tokSet = (c: Candidate) => {
      let s = toks.get(c.key);
      if (!s) {
        s = new Set(words(c.text));
        toks.set(c.key, s);
      }
      return s;
    };
    const sim = (a: Candidate, b: Candidate): number => {
      const va = vecs.get(a.chunkId);
      const vb = vecs.get(b.chunkId);
      if (va && vb) return Math.max(0, cosine(va, vb));
      const A = tokSet(a);
      const B = tokSet(b);
      let inter = 0;
      for (const x of A) if (B.has(x)) inter++;
      return A.size + B.size === 0 ? 0 : inter / (A.size + B.size - inter);
    };
    const selected = mmrSelect(ranked.slice(0, Math.max(limit * 3, 60)), (c) => c.score, sim, limit, lambda);

    let items = selected.map(toItem);
    if (o.budget_tokens) {
      const packed: RetrievedItem[] = [];
      let used = 0;
      for (const it of items) {
        const t = estimateTokens(it.text);
        if (used + t > o.budget_tokens) continue;
        packed.push(it);
        used += t;
      }
      items = packed;
    }
    return {
      items,
      debug: {
        temporal,
        legs,
        reranked,
        window: {
          ...(from !== undefined ? { from } : {}),
          ...(to !== undefined ? { to } : {}),
          ...(asOf !== undefined ? { asOf } : {}),
          historical: scope.includeHistorical,
        },
      },
    };
  }

  return {
    async search(q, o) {
      return (await searchDetailed(q, o)).items;
    },
    searchDetailed,
    index(owner, text, occurredAt) {
      indexer.index(owner, text, occurredAt ?? null);
    },
    embedQuery,
  };
}
