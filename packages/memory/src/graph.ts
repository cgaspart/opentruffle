import { type ChunkOwner, type ChunkOwnerType, RETRIEVAL } from '@opentruffle/shared';
import type { MemoryContext } from './context.js';
import type { Entities, EntityLinkRow } from './entities.js';
import { ftsQuery } from './fts.js';

/**
 * Leg 3 of TEMPR recall (§4.6): entities mentioned in the query (alias index + FTS over entity
 * chunks) seed a 1–2 hop traversal over `entity_links` with per-hop decay 0.65. Only edges that
 * are open (`valid_to IS NULL`) — or, for time-scoped queries, valid inside the window or at
 * `as_of` — are followed.
 */

export interface GraphOptions {
  hops?: number;
  limit?: number;
  from?: number | undefined;
  to?: number | undefined;
  asOf?: number | undefined;
}

export interface GraphHit {
  owner: ChunkOwner;
  score: number;
  hops: number;
  /** Seed entity ids that led here. */
  via: string;
}

const OWNER_TYPES = new Set<string>([
  'node',
  'memory',
  'profile',
  'context_item',
  'attachment',
  'caption',
  'document',
  'entity',
] satisfies ChunkOwnerType[]);

const MAX_EDGES_PER_NODE = 100;
const MAX_FRONTIER_PER_HOP = 25;
const MAX_VISITED_EDGES = 1_000;

/** SQL predicate (and args) for edges valid under the query's time scope. */
export function linkValidity(o: GraphOptions, alias = 'l', now: number = Date.now()): { sql: string; args: number[] } {
  if (o.asOf !== undefined) {
    return {
      sql: `(${alias}.valid_from IS NULL OR ${alias}.valid_from <= ?) AND (${alias}.valid_to IS NULL OR ((${alias}.valid_from IS NULL OR ${alias}.valid_to > ${alias}.valid_from) AND ${alias}.valid_to > ?))`,
      args: [o.asOf, o.asOf],
    };
  }
  if (o.from !== undefined || o.to !== undefined) {
    return {
      sql: `(${alias}.valid_from IS NULL OR ${alias}.valid_from <= ?) AND (${alias}.valid_to IS NULL OR ((${alias}.valid_from IS NULL OR ${alias}.valid_to > ${alias}.valid_from) AND ${alias}.valid_to > ?))`,
      args: [o.to ?? Number.MAX_SAFE_INTEGER, o.from ?? 0],
    };
  }
  return {
    sql: `(${alias}.valid_to IS NULL OR (${alias}.valid_to > ? AND (${alias}.valid_from IS NULL OR ${alias}.valid_to > ${alias}.valid_from)))`,
    args: [now],
  };
}

/** Seed entities for a query: alias matches (weight 1) then FTS matches on entity chunks (0.6). */
export function seedEntities(ctx: MemoryContext, entities: Entities, query: string): Map<string, number> {
  const seeds = new Map<string, number>();
  for (const { entity } of entities.mentionedIn(query, 8)) seeds.set(entity.id, 1);
  const fq = ftsQuery(query);
  if (fq) {
    try {
      const rows = ctx.db
        .prepare<{ owner_id: string }>(
          `SELECT c.owner_id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid
           WHERE chunks_fts MATCH ? AND c.owner_type = 'entity' ORDER BY bm25(chunks_fts) LIMIT 5`,
        )
        .all(fq);
      for (const r of rows) if (!seeds.has(r.owner_id)) seeds.set(r.owner_id, 0.6);
    } catch (err) {
      ctx.log.debug('entity fts failed', { err: String(err) });
    }
  }
  return seeds;
}

export function graphLeg(ctx: MemoryContext, entities: Entities, query: string, o: GraphOptions = {}): GraphHit[] {
  const hops = Math.min(Math.max(o.hops ?? RETRIEVAL.graphMaxHops, 0), 3);
  const limit = o.limit ?? RETRIEVAL.graphTopK;
  if (hops === 0) return [];
  const seeds = seedEntities(ctx, entities, query);
  if (seeds.size === 0) return [];
  const decay = RETRIEVAL.graphHopDecay;
  const v = linkValidity(o, 'l', ctx.clock.now());
  const outgoing = ctx.db.prepare<EntityLinkRow>(
    `SELECT * FROM entity_links l WHERE l.entity_id = ? AND ${v.sql} ORDER BY l.weight DESC LIMIT ?`,
  );
  const incoming = ctx.db.prepare<EntityLinkRow>(
    `SELECT * FROM entity_links l WHERE l.target_type = 'entity' AND l.target_id = ? AND ${v.sql} ORDER BY l.weight DESC LIMIT ?`,
  );

  const results = new Map<string, GraphHit>();
  const add = (type: string, id: string, score: number, hop: number, via: string) => {
    if (!OWNER_TYPES.has(type)) return;
    const key = `${type}:${id}`;
    const cur = results.get(key);
    if (!cur || score > cur.score)
      results.set(key, { owner: { type: type as ChunkOwnerType, id }, score, hops: hop, via });
  };

  let frontier = new Map<string, { score: number; via: string }>();
  for (const [id, s] of seeds) {
    frontier.set(id, { score: s, via: id });
    add('entity', id, s, 0, id);
  }
  const visited = new Set(frontier.keys());
  let edgesVisited = 0;
  for (let hop = 1; hop <= hops && frontier.size && edgesVisited < MAX_VISITED_EDGES; hop++) {
    const next = new Map<string, { score: number; via: string }>();
    const reach = (eid: string, score: number, via: string) => {
      add('entity', eid, score, hop, via);
      if (visited.has(eid)) return;
      const cur = next.get(eid);
      if (!cur || score > cur.score) next.set(eid, { score, via });
    };
    for (const [eid, { score, via }] of frontier) {
      if (edgesVisited >= MAX_VISITED_EDGES) break;
      for (const l of outgoing.all(eid, ...v.args, MAX_EDGES_PER_NODE)) {
        if (++edgesVisited > MAX_VISITED_EDGES) break;
        const w = Math.max(0, Math.min(l.weight ?? 1, 1));
        if (l.target_type === 'entity') reach(l.target_id, score * w * decay, via);
        else add(l.target_type, l.target_id, score * w, hop, via);
      }
      if (edgesVisited >= MAX_VISITED_EDGES) break;
      for (const l of incoming.all(eid, ...v.args, MAX_EDGES_PER_NODE)) {
        if (++edgesVisited > MAX_VISITED_EDGES) break;
        const w = Math.max(0, Math.min(l.weight ?? 1, 1));
        reach(l.entity_id, score * w * decay, via);
      }
    }
    for (const k of next.keys()) visited.add(k);
    frontier = new Map([...next.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, MAX_FRONTIER_PER_HOP));
  }
  return [...results.values()].sort((a, b) => b.score - a.score || a.hops - b.hops).slice(0, limit);
}
