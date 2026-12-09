/**
 * Map tables (§3.3 map_items / map_clusters, 0500_map.sql): reads for the HTTP routes and the
 * query, and the atomic commit of a rebuilt epoch.
 */
import type { MapCluster, MapItem, MapItemType, MapPoint, MapView, SqlDb } from '@opentruffle/shared';
import type { ItemOwner, StoredVector } from './items.js';
import type { LabelSource, PrevCluster } from './stable-ids.js';
import { blobToVec, dot, MAP_DIM, normalizeQueryVec, vecToBlob } from './vec.js';

interface ItemDbRow {
  id: string;
  item_type: MapItemType;
  item_id: string;
  title: string;
  preview: string | null;
  thumb_id: string | null;
  occurred_at: number | null;
  x: number | null;
  y: number | null;
  z: number | null;
  cluster_path: string | null;
  now_cluster_path: string | null;
  epoch: number;
  /** The backing attachment's media type (ITEM_COLS subquery). */
  mime?: string | null;
}

interface ClusterDbRow {
  id: string;
  parent_id: string | null;
  depth: number;
  label: string;
  size: number;
  x: number;
  y: number;
  radius: number;
  centroid: Uint8Array;
  view: MapView;
  epoch: number;
  label_source: LabelSource;
  path: string | null;
  created_epoch: number | null;
}

export interface MapState {
  view: MapView;
  epoch: number;
  built_at: number;
  full: boolean;
  items: number;
  clusters: number;
}

/** A stored cluster with its centroid (for the query and stable ids). */
export interface StoredCluster extends MapCluster {
  centroid: Float32Array | null;
  label_source: LabelSource;
  path: string;
  created_epoch: number | null;
}

/** An item of a committed epoch. */
export interface BuiltItem {
  id: string;
  item_type: MapItemType;
  item_id: string;
  title: string;
  preview: string | null;
  thumb_id: string | null;
  occurred_at: number | null;
  x: number;
  y: number;
  z: number;
  cluster_path: string | null;
  now_cluster_path: string | null;
  embedding: Float32Array;
  sig: string;
  owners: readonly ItemOwner[];
}

export interface BuiltCluster {
  id: string;
  parent_id: string | null;
  depth: number;
  label: string;
  label_source: LabelSource;
  size: number;
  x: number;
  y: number;
  radius: number;
  centroid: Float32Array;
  path: string;
  created_epoch: number;
}

export interface Commit {
  epoch: number;
  builtAt: number;
  full: boolean;
  items: readonly BuiltItem[];
  clusters: Record<MapView, readonly BuiltCluster[]>;
}

export interface NearestRow {
  id: string;
  sim: number;
  path: string | null;
}

/** Path for a view: the `all` path lives in cluster_path, the `now` path in now_cluster_path. */
const pathCol = (view: MapView) => (view === 'now' ? 'now_cluster_path' : 'cluster_path');

const toItem = (r: ItemDbRow, view: MapView): MapItem => ({
  id: r.id,
  item_type: r.item_type,
  item_id: r.item_id,
  title: r.title,
  preview: r.preview,
  thumb_id: r.thumb_id,
  occurred_at: r.occurred_at,
  x: r.x,
  y: r.y,
  z: r.z,
  cluster_path: view === 'now' ? r.now_cluster_path : r.cluster_path,
  epoch: r.epoch,
  mime: r.mime ?? null,
});

const toCluster = (r: ClusterDbRow): StoredCluster => ({
  id: r.id,
  parent_id: r.parent_id,
  depth: r.depth,
  label: r.label,
  size: r.size,
  x: r.x,
  y: r.y,
  radius: r.radius,
  view: r.view,
  epoch: r.epoch,
  centroid: blobToVec(r.centroid),
  label_source: r.label_source,
  path: r.path ?? r.id,
  created_epoch: r.created_epoch,
});

/** Public shape (no centroid or bookkeeping). */
export const publicCluster = (c: StoredCluster): MapCluster => ({
  id: c.id,
  parent_id: c.parent_id,
  depth: c.depth,
  label: c.label,
  size: c.size,
  x: c.x,
  y: c.y,
  radius: c.radius,
  view: c.view,
  epoch: c.epoch,
});

/** Item columns plus the backing attachment's mime (null for items that are not attachments). */
const ITEM_COLS =
  'id, item_type, item_id, title, preview, thumb_id, occurred_at, x, y, z, cluster_path, now_cluster_path, epoch, ' +
  '(SELECT a.mime FROM attachments a WHERE a.id = map_items.item_id) AS mime';

export interface Repo {
  state(view: MapView): MapState | null;
  /** Highest epoch committed (0 before the first build). */
  currentEpoch(): number;
  storedVectors(): Map<string, StoredVector>;
  prevCoords(): Map<string, [number, number]>;
  prevClusters(view: MapView): Array<PrevCluster & { created_epoch: number | null }>;
  clusters(view: MapView): StoredCluster[];
  cluster(id: string): StoredCluster | null;
  /** Ancestors then the cluster itself, top level first. */
  breadcrumb(id: string): StoredCluster[];
  points(view: MapView): MapPoint[];
  /** `points` plus each point's `occurred_at` (index-aligned), for `GET /map`. */
  compact(view: MapView): { points: MapPoint[]; occurredAt: (number | null)[] };
  items(ids: readonly string[], view?: MapView): MapItem[];
  /** Items of a cluster (any depth), most representative (closest to the centroid) first. */
  clusterItems(c: StoredCluster, offset: number, limit: number): { items: MapItem[]; total: number };
  /** Items most similar to `vec` in a view. */
  nearest(vec: Float32Array, view: MapView, limit: number): NearestRow[];
  /** Items whose title or preview contain every term. */
  lexical(terms: readonly string[], view: MapView, limit: number): string[];
  /** Item ids behind chunk owners (Map search over retrieval hits). */
  itemsForOwners(owners: readonly ItemOwner[]): Map<string, string>;
  ownersOf(itemId: string): ItemOwner[];
  /** Ids of every stored item. */
  itemIds(): Set<string>;
  /**
   * Remove these items now, without waiting for a rebuild (a forgotten memory must not stay on the
   * map), and move every view to a new epoch so cached maps are fetched again. Returns the ids of
   * the items that were stored.
   */
  removeItems(itemIds: readonly string[]): string[];
  commit(c: Commit): void;
}

export function createRepo(db: SqlDb): Repo {
  let vecSql: boolean | null = null;
  const hasVecSql = (): boolean => {
    if (vecSql === null) {
      try {
        db.prepare('SELECT vec_distance_cosine(?, ?) AS d').get(
          vecToBlob(new Float32Array([1, 0])),
          vecToBlob(new Float32Array([1, 0])),
        );
        vecSql = true;
      } catch {
        vecSql = false;
      }
    }
    return vecSql;
  };
  const viewFilter = (view: MapView) => (view === 'now' ? 'AND now_cluster_path IS NOT NULL' : '');

  const repo: Repo = {
    state(view) {
      const r = db
        .prepare<{ view: MapView; epoch: number; built_at: number; full: number; items: number; clusters: number }>(
          'SELECT * FROM map_state WHERE view = ?',
        )
        .get(view);
      return r ? { ...r, full: r.full === 1 } : null;
    },

    currentEpoch() {
      return db.prepare<{ e: number | null }>('SELECT MAX(epoch) AS e FROM map_state').get()?.e ?? 0;
    },

    storedVectors() {
      const out = new Map<string, StoredVector>();
      for (const r of db
        .prepare<{ id: string; sig: string | null; embedding: Uint8Array | null }>(
          'SELECT id, sig, embedding FROM map_items',
        )
        .iterate()) {
        out.set(r.id, { sig: r.sig, embedding: blobToVec(r.embedding) });
      }
      return out;
    },

    prevCoords() {
      const out = new Map<string, [number, number]>();
      for (const r of db
        .prepare<{ id: string; x: number; y: number }>(
          'SELECT id, x, y FROM map_items WHERE x IS NOT NULL AND y IS NOT NULL',
        )
        .iterate()) {
        out.set(r.id, [r.x, r.y]);
      }
      return out;
    },

    prevClusters(view) {
      return repo
        .clusters(view)
        .filter((c) => c.centroid)
        .map((c) => ({
          id: c.id,
          depth: c.depth,
          label: c.label,
          label_source: c.label_source,
          centroid: c.centroid!,
          created_epoch: c.created_epoch,
        }));
    },

    clusters(view) {
      return db
        .prepare<ClusterDbRow>('SELECT * FROM map_clusters WHERE view = ? ORDER BY depth, path, id')
        .all(view)
        .map(toCluster);
    },

    cluster(id) {
      const r = db.prepare<ClusterDbRow>('SELECT * FROM map_clusters WHERE id = ?').get(id);
      return r ? toCluster(r) : null;
    },

    breadcrumb(id) {
      const out: StoredCluster[] = [];
      const seen = new Set<string>();
      let cur = repo.cluster(id);
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        out.unshift(cur);
        cur = cur.parent_id ? repo.cluster(cur.parent_id) : null;
      }
      return out;
    },

    points(view) {
      return repo.compact(view).points;
    },

    compact(view) {
      const col = pathCol(view);
      const points: MapPoint[] = [];
      const occurredAt: (number | null)[] = [];
      for (const r of db
        .prepare<{
          id: string;
          x: number;
          y: number;
          path: string | null;
          item_type: MapItemType;
          occurred_at: number | null;
        }>(
          `SELECT id, x, y, ${col} AS path, item_type, occurred_at FROM map_items
           WHERE x IS NOT NULL AND y IS NOT NULL ${viewFilter(view)} ORDER BY id`,
        )
        .iterate()) {
        const leaf = r.path ? (r.path.split('/').pop() ?? null) : null;
        points.push([r.id, r.x, r.y, leaf, r.item_type]);
        occurredAt.push(typeof r.occurred_at === 'number' && Number.isFinite(r.occurred_at) ? r.occurred_at : null);
      }
      return { points, occurredAt };
    },

    items(ids, view = 'all') {
      if (ids.length === 0) return [];
      const byId = new Map<string, MapItem>();
      const stmt = db.prepare<ItemDbRow>(`SELECT ${ITEM_COLS} FROM map_items WHERE id = ?`);
      for (const id of new Set(ids)) {
        const r = stmt.get(id);
        if (r) byId.set(id, toItem(r, view));
      }
      return [...new Set(ids)].map((id) => byId.get(id)).filter((x): x is MapItem => !!x);
    },

    clusterItems(c, offset, limit) {
      const col = pathCol(c.view);
      // Membership: the cluster id is one segment of the item's path.
      const where = `('/' || ${col} || '/') LIKE ?`;
      const like = `%/${c.id.replace(/[%_\\]/g, (m) => `\\${m}`)}/%`;
      const total =
        db.prepare<{ n: number }>(`SELECT COUNT(*) AS n FROM map_items WHERE ${where} ESCAPE '\\'`).get(like)?.n ?? 0;
      const centroid = normalizeQueryVec(c.centroid, MAP_DIM);
      if (centroid && hasVecSql()) {
        const rows = db
          .prepare<ItemDbRow>(
            `SELECT ${ITEM_COLS} FROM map_items WHERE ${where} ESCAPE '\\'
             ORDER BY vec_distance_cosine(embedding, ?) ASC, id LIMIT ? OFFSET ?`,
          )
          .all(like, vecToBlob(centroid), limit, offset);
        return { items: rows.map((r) => toItem(r, c.view)), total };
      }
      const rows = db
        .prepare<ItemDbRow & { embedding: Uint8Array | null }>(
          `SELECT ${ITEM_COLS}, embedding FROM map_items WHERE ${where} ESCAPE '\\'`,
        )
        .all(like);
      const scored = rows.map((r) => {
        const v = blobToVec(r.embedding);
        const s = v && centroid && v.length === MAP_DIM ? dot(v, centroid) : -1;
        return { r, s: Number.isFinite(s) ? s : -1 };
      });
      scored.sort((a, b) => b.s - a.s || (a.r.id < b.r.id ? -1 : 1));
      return { items: scored.slice(offset, offset + limit).map((x) => toItem(x.r, c.view)), total };
    },

    nearest(vec, view, limit) {
      const unit = normalizeQueryVec(vec, MAP_DIM);
      if (!unit) return [];
      const col = pathCol(view);
      if (hasVecSql()) {
        return db
          .prepare<{ id: string; d: number; path: string | null }>(
            `SELECT id, ${col} AS path, vec_distance_cosine(embedding, ?) AS d FROM map_items
             WHERE embedding IS NOT NULL ${viewFilter(view)} ORDER BY d ASC, id LIMIT ?`,
          )
          .all(vecToBlob(unit), limit)
          .map((r) => ({ id: r.id, sim: 1 - r.d, path: r.path }))
          .filter((r) => Number.isFinite(r.sim));
      }
      const all: NearestRow[] = [];
      for (const r of db
        .prepare<{ id: string; path: string | null; embedding: Uint8Array }>(
          `SELECT id, ${col} AS path, embedding FROM map_items WHERE embedding IS NOT NULL ${viewFilter(view)}`,
        )
        .iterate()) {
        const v = blobToVec(r.embedding);
        if (v && v.length === MAP_DIM) {
          const sim = dot(v, unit);
          if (Number.isFinite(sim)) all.push({ id: r.id, sim, path: r.path });
        }
      }
      return all.sort((a, b) => b.sim - a.sim || (a.id < b.id ? -1 : 1)).slice(0, limit);
    },

    lexical(terms, view, limit) {
      const ts = [...new Set(terms.map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 2))].slice(0, 8);
      if (ts.length === 0) return [];
      const conds = ts.map(
        () => "(lower(title) LIKE ? ESCAPE '\\' OR lower(COALESCE(preview, '')) LIKE ? ESCAPE '\\')",
      );
      const args = ts.flatMap((t) => {
        const p = `%${t.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
        return [p, p];
      });
      return db
        .prepare<{ id: string }>(
          `SELECT id FROM map_items WHERE ${conds.join(' AND ')} ${viewFilter(view)}
           ORDER BY (CASE WHEN lower(title) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END), occurred_at DESC, id LIMIT ?`,
        )
        .all(...args, args[0], limit)
        .map((r) => r.id);
    },

    itemsForOwners(owners) {
      const out = new Map<string, string>();
      const stmt = db.prepare<{ item_id: string }>(
        'SELECT item_id FROM map_item_owners WHERE owner_type = ? AND owner_id = ? ORDER BY item_id LIMIT 1',
      );
      for (const o of owners) {
        const k = `${o.type}:${o.id}`;
        if (out.has(k)) continue;
        const r = stmt.get(o.type, o.id);
        if (r) out.set(k, r.item_id);
      }
      return out;
    },

    ownersOf(itemId) {
      return db
        .prepare<{ owner_type: ItemOwner['type']; owner_id: string }>(
          'SELECT owner_type, owner_id FROM map_item_owners WHERE item_id = ? ORDER BY owner_type, owner_id',
        )
        .all(itemId)
        .map((r) => ({ type: r.owner_type, id: r.owner_id }));
    },

    itemIds() {
      const out = new Set<string>();
      for (const r of db.prepare<{ id: string }>('SELECT id FROM map_items').iterate()) out.add(r.id);
      return out;
    },

    removeItems(itemIds) {
      const delItem = db.prepare('DELETE FROM map_items WHERE id = ?');
      const delOwners = db.prepare('DELETE FROM map_item_owners WHERE item_id = ?');
      return db
        .transaction(() => {
          const removed: string[] = [];
          for (const id of new Set(itemIds)) {
            delOwners.run(id);
            if (delItem.run(id).changes > 0) removed.push(id);
          }
          if (removed.length > 0) db.prepare('UPDATE map_state SET epoch = epoch + 1').run();
          return removed;
        })
        .immediate();
    },

    commit(c) {
      const upsert = db.prepare(
        `INSERT INTO map_items(id, item_type, item_id, title, preview, thumb_id, occurred_at, x, y, z,
           cluster_path, now_cluster_path, epoch, embedding, sig, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET item_type = excluded.item_type, item_id = excluded.item_id,
           title = excluded.title, preview = excluded.preview, thumb_id = excluded.thumb_id,
           occurred_at = excluded.occurred_at, x = excluded.x, y = excluded.y, z = excluded.z,
           cluster_path = excluded.cluster_path, now_cluster_path = excluded.now_cluster_path,
           epoch = excluded.epoch, embedding = excluded.embedding, sig = excluded.sig,
           updated_at = CASE WHEN map_items.sig IS excluded.sig THEN map_items.updated_at ELSE excluded.updated_at END`,
      );
      const insOwner = db.prepare(
        'INSERT OR IGNORE INTO map_item_owners(owner_type, owner_id, item_id) VALUES (?, ?, ?)',
      );
      const insCluster = db.prepare(
        `INSERT INTO map_clusters(id, parent_id, depth, label, size, x, y, radius, centroid, view, epoch,
           label_source, path, created_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const setState = db.prepare(
        `INSERT INTO map_state(view, epoch, built_at, full, items, clusters) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(view) DO UPDATE SET epoch = excluded.epoch, built_at = excluded.built_at,
           full = excluded.full, items = excluded.items, clusters = excluded.clusters`,
      );
      db.transaction(() => {
        for (const it of c.items) {
          upsert.run(
            it.id,
            it.item_type,
            it.item_id,
            it.title,
            it.preview,
            it.thumb_id,
            it.occurred_at,
            it.x,
            it.y,
            it.z,
            it.cluster_path,
            it.now_cluster_path,
            c.epoch,
            vecToBlob(it.embedding),
            it.sig,
            c.builtAt,
          );
        }
        db.prepare('DELETE FROM map_items WHERE epoch <> ?').run(c.epoch);
        db.exec('DELETE FROM map_item_owners');
        for (const it of c.items) for (const o of it.owners) insOwner.run(o.type, o.id, it.id);
        for (const view of ['all', 'now'] as const) {
          db.prepare('DELETE FROM map_clusters WHERE view = ?').run(view);
          for (const cl of c.clusters[view]) {
            insCluster.run(
              cl.id,
              cl.parent_id,
              cl.depth,
              cl.label,
              cl.size,
              cl.x,
              cl.y,
              cl.radius,
              vecToBlob(cl.centroid),
              view,
              c.epoch,
              cl.label_source,
              cl.path,
              cl.created_epoch,
            );
          }
          const count = view === 'now' ? c.items.filter((i) => i.now_cluster_path !== null).length : c.items.length;
          setState.run(view, c.epoch, c.builtAt, c.full ? 1 : 0, count, c.clusters[view].length);
        }
      }).immediate();
    },
  };
  return repo;
}
