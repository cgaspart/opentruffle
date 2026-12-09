/**
 * Map rebuild (`map.rebuild` job, MapApi.rebuild; §4.8 system automations: every 6h incremental,
 * nightly full).
 *
 * 1. Collect items and resolve their vectors (stored embedding while the sources are unchanged).
 * 2. In the projection worker: layout (full = UMAP warm-started from the previous coordinates;
 *    incremental = previous coordinates kept, new items placed by IDW) and the cluster trees of
 *    both views (`all`, and `now` = the last 7 days clustered separately with depth 2).
 * 3. Stable cluster ids by Hungarian matching against the previous epoch; labels for new clusters
 *    (and keyword-fallback labels) from the core model on slot 3.
 * 4. Commit the epoch atomically and emit `map.updated` per view.
 */
import { JOB_TYPES, type JobCtx, type MapView } from '@opentruffle/shared';
import { z } from 'zod';
import { type ClusterNode, leafPaths } from './cluster.js';
import { type MapContext, type MapTuning, truncate } from './context.js';
import { type CollectOptions, collectItems, type ItemSource, resolveVectors } from './items.js';
import { breakerLabeller, disambiguateLabels, type Labeller } from './label.js';
import {
  type ComputeOutput,
  inlineRunner,
  type LayoutMode,
  type ProjectionParams,
  type ProjectionRunner,
  ProjectionStartError,
} from './project.js';
import type { BuiltCluster, BuiltItem, Repo } from './repo.js';
import { assignStableIds, KEEP_ID_COSINE } from './stable-ids.js';
import { dot, dotRows, MAP_DIM, pack } from './vec.js';

export const RebuildPayload = z.object({ full: z.boolean().optional() }).loose();

export interface RebuildResult {
  epoch: number;
  full: boolean;
  items: number;
  clusters: Record<MapView, number>;
  /** Clusters labelled in this rebuild (model or fallback). */
  labelled: number;
  durationMs: number;
}

export interface RebuildOptions {
  full: boolean;
  signal?: AbortSignal;
  /** Called between stages (job lease renewal). */
  heartbeat?: () => void;
}

export interface Rebuilder {
  rebuild(o: RebuildOptions): Promise<RebuildResult>;
  /**
   * These items were removed from the map (their source was forgotten): a rebuild in flight, which
   * collected its items before that, must not commit them again. Returns whether one is in flight.
   */
  forget(itemIds: readonly string[]): boolean;
  /** `map.rebuild` job handler. */
  job(payload: unknown, jctx: JobCtx): Promise<RebuildResult>;
}

export interface RebuilderDeps {
  ctx: MapContext;
  repo: Repo;
  labeller: Labeller;
  runner: ProjectionRunner;
  tuning: MapTuning;
  collect: CollectOptions;
  projection?: Partial<ProjectionParams>;
  /** Base seed for clustering (fixed: same data → same clusters). */
  clusterSeed?: number;
}

/**
 * Above this many items a projection is never computed on the server's main thread: a worker that
 * cannot start makes the rebuild fail (and the job retry) instead of blocking HTTP and SSE.
 */
export const INLINE_FALLBACK_MAX_ITEMS = 2000;

const abortError = () => Object.assign(new Error('map rebuild aborted'), { name: 'AbortError' });

export function createRebuilder(d: RebuilderDeps): Rebuilder {
  const { ctx, repo, tuning } = d;
  const log = ctx.log;
  // Rebuilds never overlap: each one starts after the previous settles.
  let chain: Promise<unknown> = Promise.resolve();
  /** Items forgotten while the rebuild in flight was computing (null when none runs). */
  let forgotten: Set<string> | null = null;

  async function compute(input: Parameters<ProjectionRunner['run']>[0], signal?: AbortSignal): Promise<ComputeOutput> {
    try {
      return await d.runner.run(input, signal);
    } catch (err) {
      if (signal?.aborted || (err as Error)?.name === 'AbortError') throw err;
      // Only a worker that never started is retried in-process, and only for small maps: a
      // computation that failed (or ran out of memory) in the worker would fail the same way here,
      // and a large one would block the server's event loop for minutes.
      if (d.runner === inlineRunner || !(err instanceof ProjectionStartError) || input.n > INLINE_FALLBACK_MAX_ITEMS) {
        throw err;
      }
      log.warn('map: projection worker could not start; computing in-process', { err: String(err), n: input.n });
      return inlineRunner.run(input, signal);
    }
  }

  async function run(o: RebuildOptions): Promise<RebuildResult> {
    const started = ctx.clock.now();
    const labeller = breakerLabeller(d.labeller, log, {
      maxFailures: tuning.labelMaxFailures,
      timeoutMs: tuning.labelTimeoutMs,
    });
    const check = () => {
      if (o.signal?.aborted) throw abortError();
      o.heartbeat?.();
    };

    // 1. Items and vectors.
    const sources = collectItems(ctx.db, d.collect);
    const stored = repo.storedVectors();
    const removed = new Set<string>();
    forgotten = removed;
    const vectors = await resolveVectors(ctx.db, ctx.embed, log, sources, stored, {
      ...(o.signal ? { signal: o.signal } : {}),
    });
    check();
    const items = sources.filter((s) => vectors.has(s.id));
    const n = items.length;
    const data = pack(
      items.map((s) => vectors.get(s.id)!),
      MAP_DIM,
    );

    // 2. Projection and cluster trees.
    const prevCoords = repo.prevCoords();
    const prev = new Float64Array(2 * n).fill(Number.NaN);
    let withPrev = 0;
    items.forEach((s, i) => {
      const p = prevCoords.get(s.id);
      if (!p) return;
      prev[2 * i] = p[0];
      prev[2 * i + 1] = p[1];
      withPrev++;
    });
    const prevEpoch = repo.currentEpoch();
    const mode: LayoutMode = o.full || prevEpoch === 0 || withPrev < n * 0.5 ? 'full' : 'place';
    const now = ctx.clock.now();
    const cutoff = now - tuning.nowWindowMs;
    const horizon = now + tuning.nowWindowMs;
    const allRows = Int32Array.from(items.keys());
    const nowRows = Int32Array.from(
      items.flatMap((s, i) =>
        s.occurred_at !== null && s.occurred_at >= cutoff && s.occurred_at <= horizon ? [i] : [],
      ),
    );
    const seed = d.clusterSeed ?? 0x0a11ce;
    const out = await compute(
      {
        data,
        n,
        dim: MAP_DIM,
        prev: withPrev > 0 ? prev : null,
        mode,
        ...(d.projection ? { params: d.projection } : {}),
        views: [
          { name: 'all', rows: allRows, cluster: { maxDepth: tuning.maxDepth.all, seed } },
          { name: 'now', rows: nowRows, cluster: { maxDepth: tuning.maxDepth.now, seed: seed ^ 0x6e6f77 } },
        ],
      },
      o.signal,
    );
    check();
    const coords = out.coords;
    const extent = layoutExtent(coords);

    // 3. Stable ids, geometry and labels per view.
    const epoch = prevEpoch + 1;
    const built: Record<MapView, BuiltCluster[]> = { all: [], now: [] };
    const leafPath: Record<MapView, Map<number, string>> = { all: new Map(), now: new Map() };
    let labelled = 0;
    const allLabelled: Array<{
      id: string;
      centroid: Float32Array;
      label: string;
      source: BuiltCluster['label_source'];
    }> = [];
    for (const view of ['all', 'now'] as const) {
      const tree = out.trees[view] ?? [];
      const prevClusters = repo.prevClusters(view);
      const createdEpoch = new Map(prevClusters.map((p) => [p.id, p.created_epoch]));
      const stable = assignStableIds(tree, prevClusters, ctx.newId);
      const paths = new Map<ClusterNode, string>();
      const pathById = new Map<string, string>();
      const labels = new Map<string, string>();
      const nodeById = new Map<string, ClusterNode>();
      // Label breadth-first by depth and disambiguate siblings at each depth before labelling
      // their children, so child clusters always see the disambiguated parentLabel.
      const byDepth = new Map<number, typeof stable>();
      for (const s of stable) {
        const list = byDepth.get(s.node.depth);
        if (list) list.push(s);
        else byDepth.set(s.node.depth, [s]);
      }
      const depths = [...byDepth.keys()].sort((a, b) => a - b);
      for (const depth of depths) {
        const depthClusters: BuiltCluster[] = [];
        for (const s of byDepth.get(depth)!) {
          const parentPath = s.parentId ? pathById.get(s.parentId) : undefined;
          const path = parentPath ? `${parentPath}/${s.id}` : s.id;
          paths.set(s.node, path);
          pathById.set(s.id, path);
          let label = s.label;
          let source = s.labelSource;
          if (label === null || source === 'fallback') {
            const reuse =
              view === 'now'
                ? allLabelled
                    .map((a) => ({ a, cos: dot(a.centroid, s.node.centroid) }))
                    .filter((x) => Number.isFinite(x.cos) && x.cos > KEEP_ID_COSINE && x.a.source === 'llm')
                    .sort((x, y) => y.cos - x.cos)[0]?.a
                : undefined;
            if (reuse) {
              label = reuse.label;
              source = reuse.source;
            } else {
              const res = await labeller.label(
                {
                  titles: representativeTitles(s.node, items, data, tuning.labelTitles),
                  parentLabel: s.parentId ? (labels.get(s.parentId) ?? null) : null,
                },
                o.signal,
              );
              label = res.label;
              source = res.source;
              labelled++;
            }
            check();
          }
          labels.set(s.id, label);
          const geo = geometry(s.node, coords, extent);
          const cluster: BuiltCluster = {
            id: s.id,
            parent_id: s.parentId,
            depth: s.node.depth,
            label,
            label_source: source ?? 'llm',
            size: s.node.members.length,
            x: geo.x,
            y: geo.y,
            radius: geo.radius,
            centroid: s.node.centroid,
            path,
            created_epoch: (s.matched ? createdEpoch.get(s.matched.id) : null) ?? epoch,
          };
          built[view].push(cluster);
          depthClusters.push(cluster);
          nodeById.set(s.id, s.node);
          if (view === 'all') {
            allLabelled.push({ id: s.id, centroid: s.node.centroid, label, source: cluster.label_source });
          }
        }
        const renamed = uniqueSiblingLabels(depthClusters, (id) => {
          const node = nodeById.get(id);
          return node ? representativeTitles(node, items, data, tuning.labelTitles) : [];
        });
        for (const [id, next] of renamed) labels.set(id, next);
        if (view === 'all' && renamed.size > 0) {
          for (const a of allLabelled) a.label = renamed.get(a.id) ?? a.label;
        }
      }
      for (const [row, nodes] of leafPaths(tree)) leafPath[view].set(row, paths.get(nodes[nodes.length - 1]!)!);
    }

    // Leaf depth for the constellation parallax: 0 at the leaf centroid, 1 at its farthest member.
    const zs = depthWithinLeaf(out.trees.all ?? [], data);

    const builtItems: BuiltItem[] = items.map((s, i) => ({
      id: s.id,
      item_type: s.item_type,
      item_id: s.item_id,
      title: s.title,
      preview: s.preview,
      thumb_id: s.thumb_id,
      occurred_at: s.occurred_at,
      x: finite(coords[2 * i]),
      y: finite(coords[2 * i + 1]),
      z: zs.get(i) ?? 0,
      cluster_path: leafPath.all.get(i) ?? null,
      now_cluster_path: leafPath.now.get(i) ?? null,
      embedding: vectors.get(s.id)!,
      sig: s.sig,
      owners: s.owners,
    }));

    // 4. Commit and announce.
    check();
    const builtAt = ctx.clock.now();
    // The items were collected before the projection and the labels (seconds to minutes ago).
    // Whatever was taken off the map since then (a forgotten memory, a purged source) stays off:
    // items reported through `forget`, and items that were stored at the start and are gone now.
    const live = repo.itemIds();
    const committed = builtItems.filter((it) => !removed.has(it.id) && (!stored.has(it.id) || live.has(it.id)));
    // A removal moves the views to a new epoch; never commit under an epoch a client may hold.
    const commitEpoch = Math.max(epoch, repo.currentEpoch() + 1);
    if (commitEpoch !== epoch) {
      for (const view of ['all', 'now'] as const) {
        for (const c of built[view]) if (c.created_epoch === epoch) c.created_epoch = commitEpoch;
      }
    }
    repo.commit({ epoch: commitEpoch, builtAt, full: mode === 'full', items: committed, clusters: built });
    for (const view of ['all', 'now'] as const) {
      ctx.bus.emit('map.updated', { view, epoch: commitEpoch, full: mode === 'full' });
    }
    const result: RebuildResult = {
      epoch: commitEpoch,
      full: mode === 'full',
      items: committed.length,
      clusters: { all: built.all.length, now: built.now.length },
      labelled,
      durationMs: ctx.clock.now() - started,
    };
    log.info('map rebuilt', { ...result, clusters: `${result.clusters.all}/${result.clusters.now}` });
    return result;
  }

  const runOnce = async (o: RebuildOptions): Promise<RebuildResult> => {
    try {
      return await run(o);
    } finally {
      forgotten = null;
    }
  };

  const rebuilder: Rebuilder = {
    rebuild(o) {
      const next = chain.then(
        () => runOnce(o),
        () => runOnce(o),
      );
      chain = next.catch(() => undefined);
      return next;
    },
    forget(itemIds) {
      if (!forgotten) return false;
      for (const id of itemIds) forgotten.add(id);
      return true;
    },
    async job(payload, jctx) {
      const p = RebuildPayload.safeParse(payload ?? {});
      return rebuilder.rebuild({
        full: p.success ? p.data.full === true : false,
        signal: jctx.signal,
        heartbeat: () => jctx.extendLease(),
      });
    },
  };
  return rebuilder;
}

/** Renames sibling clusters that share a label (`disambiguateLabels`), in place. */
export function uniqueSiblingLabels(clusters: BuiltCluster[], titlesOf: (id: string) => string[]): Map<string, string> {
  const byParent = new Map<string | null, BuiltCluster[]>();
  for (const c of clusters) {
    const list = byParent.get(c.parent_id);
    if (list) list.push(c);
    else byParent.set(c.parent_id, [c]);
  }
  const renamed = new Map<string, string>();
  for (const siblings of byParent.values()) {
    if (siblings.length < 2) continue;
    const seen = new Set<string>();
    let dup = false;
    for (const c of siblings) {
      const k = c.label.trim().replace(/\s+/g, ' ').toLowerCase();
      if (seen.has(k)) dup = true;
      seen.add(k);
    }
    if (!dup) continue;
    const changed = disambiguateLabels(
      siblings.map((c) => ({ id: c.id, label: c.label, size: c.size, titles: titlesOf(c.id) })),
    );
    for (const c of siblings) {
      const next = changed.get(c.id);
      if (next === undefined) continue;
      c.label = next;
      renamed.set(c.id, next);
    }
  }
  return renamed;
}

const finite = (v: number | undefined): number => (v !== undefined && Number.isFinite(v) ? v : 0);

/** Up to `k` distinct titles (as the labeller reads them) of the members closest to the centroid. */
export function representativeTitles(
  node: ClusterNode,
  items: readonly ItemSource[],
  data: Float32Array,
  k: number,
): string[] {
  const scored = Array.from(node.members, (r) => ({ r, s: dotCentroid(node.centroid, data, r) }));
  scored.sort((a, b) => b.s - a.s || a.r - b.r);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const { r } of scored) {
    const t = truncate(items[r]!.labelTitle ?? items[r]!.title, 120);
    const key = t.toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= k) break;
  }
  return out;
}

const dotCentroid = (centroid: Float32Array, data: Float32Array, r: number): number =>
  dotRows(centroid, 0, data, r, MAP_DIM);

/** Members sampled at most when looking for a cluster's dense core (keeps it O(n·k)). */
const CORE_SAMPLE = 512;
/** Two members are linked into one place when closer than this many typical neighbour gaps... */
const LINK_NN = 4;
/** ...but never less than this share of the layout's extent... */
const LINK_MIN_SHARE = 0.03;
/** ...nor more (a real gap between two places on the map is always wider than this). */
const LINK_MAX_SHARE = 0.12;

/** Width or height of the finite coordinates, whichever is larger. */
export function layoutExtent(coords: Float64Array): number {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i + 1 < coords.length; i += 2) {
    const x = coords[i]!;
    const y = coords[i + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return maxX >= minX ? Math.max(maxX - minX, maxY - minY) : 0;
}

/**
 * Cluster centre and radius, from the cluster's dense core rather than all of its members.
 *
 * A cluster found in embedding space can land in more than one place on the 2D layout (the
 * projection keeps neighbourhoods, not clusters). A plain mean then falls in the empty space
 * between the places, and a percentile radius spans the gap: the label floats over nothing and
 * the focus circle covers half the map. So the members are linked into places (single linkage,
 * with a gap scaled to the cluster's own neighbour spacing and to the layout's extent), and the
 * largest place is the core: the centre is its mean and the radius its 90th-percentile member
 * distance. A cluster in one place gets the same geometry as before.
 *
 * `extent` is the whole layout's size (`layoutExtent`); without it only the members' own spacing
 * decides what counts as a gap.
 */
export function geometry(
  node: ClusterNode,
  coords: Float64Array,
  extent?: number,
): { x: number; y: number; radius: number } {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const r of node.members) {
    const x = coords[2 * r]!;
    const y = coords[2 * r + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    xs.push(x);
    ys.push(y);
  }
  const n = xs.length;
  if (n === 0) return { x: 0, y: 0, radius: 1 };
  const core = denseCore(xs, ys, extent);
  let sx = 0;
  let sy = 0;
  for (const i of core) {
    sx += xs[i]!;
    sy += ys[i]!;
  }
  const cx = sx / core.length;
  const cy = sy / core.length;
  const dists = core.map((i) => Math.hypot(xs[i]! - cx, ys[i]! - cy)).sort((a, b) => a - b);
  const p90 = dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.9))] ?? 0;
  return { x: cx, y: cy, radius: Math.max(p90, 0.05) };
}

/** Indices of the members in the largest connected place (see `geometry`). */
function denseCore(xs: readonly number[], ys: readonly number[], extent?: number): number[] {
  const n = xs.length;
  const all = Array.from({ length: n }, (_, i) => i);
  if (n <= 1) return all;
  // A deterministic sample (even stride) stands in for very large clusters.
  const step = n > CORE_SAMPLE ? n / CORE_SAMPLE : 1;
  const sample: number[] = [];
  for (let k = 0; k < Math.min(n, CORE_SAMPLE); k++) sample.push(Math.floor(k * step));
  const m = sample.length;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < n; i++) {
    minX = Math.min(minX, xs[i]!);
    maxX = Math.max(maxX, xs[i]!);
    minY = Math.min(minY, ys[i]!);
    maxY = Math.max(maxY, ys[i]!);
  }
  const own = Math.max(maxX - minX, maxY - minY);
  if (!(own > 0)) return all;
  const ext = extent !== undefined && extent > 0 ? extent : own;

  // Typical spacing: the median nearest-neighbour distance within the sample (squared distances).
  const nnSq = new Float64Array(m).fill(Number.POSITIVE_INFINITY);
  for (let a = 0; a < m; a++) {
    const xa = xs[sample[a]!]!;
    const ya = ys[sample[a]!]!;
    for (let b = a + 1; b < m; b++) {
      const dx = xa - xs[sample[b]!]!;
      const dy = ya - ys[sample[b]!]!;
      const d2 = dx * dx + dy * dy;
      if (d2 < nnSq[a]!) nnSq[a] = d2;
      if (d2 < nnSq[b]!) nnSq[b] = d2;
    }
  }
  const sortedNnSq = Array.from(nnSq)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const medianNn = Math.sqrt(sortedNnSq[Math.floor((sortedNnSq.length - 1) / 2)] ?? 0);
  // Without the layout's extent there is no scale for "a real gap", so only the spacing decides.
  const loose = Math.max(LINK_MIN_SHARE * ext, LINK_NN * medianNn);
  const link = extent !== undefined && extent > 0 ? Math.min(LINK_MAX_SHARE * ext, loose) : loose;
  const linkSq = link * link;

  // Single linkage over the sample (union-find).
  const parent = new Int32Array(m);
  for (let i = 0; i < m; i++) parent[i] = i;
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  for (let a = 0; a < m; a++) {
    const xa = xs[sample[a]!]!;
    const ya = ys[sample[a]!]!;
    for (let b = a + 1; b < m; b++) {
      const dx = xa - xs[sample[b]!]!;
      const dy = ya - ys[sample[b]!]!;
      if (dx * dx + dy * dy > linkSq) continue;
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
    }
  }
  const counts = new Map<number, number>();
  for (let a = 0; a < m; a++) counts.set(find(a), (counts.get(find(a)) ?? 0) + 1);
  if (counts.size === 1) return all;
  // The largest place wins; ties go to the one holding the earliest member (deterministic).
  let best = -1;
  let bestCount = -1;
  for (const [root, c] of counts) {
    if (c > bestCount || (c === bestCount && root < best)) {
      best = root;
      bestCount = c;
    }
  }
  // If the points are spread thinly with no dominant dense core, fall back to all points rather
  // than collapsing the cluster to a tiny 1-point island.
  if (bestCount < Math.max(2, Math.ceil(0.2 * m))) return all;
  const inCore = sample.filter((_, a) => find(a) === best);
  if (m === n) return inCore;
  // Unsampled members join the core when within `link` of a core sample (uniform 2D grid, O(n)).
  if (!(link > 0)) return inCore;
  const invCell = 1 / link;
  const grid = new Map<string, number[]>();
  for (const j of inCore) {
    const cx = Math.floor(xs[j]! * invCell);
    const cy = Math.floor(ys[j]! * invCell);
    const key = `${cx},${cy}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(j);
    else grid.set(key, [j]);
  }
  const core: number[] = [];
  for (let i = 0; i < n; i++) {
    const xi = xs[i]!;
    const yi = ys[i]!;
    const cx = Math.floor(xi * invCell);
    const cy = Math.floor(yi * invCell);
    let hit = false;
    for (let dxCell = -1; dxCell <= 1 && !hit; dxCell++) {
      for (let dyCell = -1; dyCell <= 1 && !hit; dyCell++) {
        const bucket = grid.get(`${cx + dxCell},${cy + dyCell}`);
        if (!bucket) continue;
        for (const j of bucket) {
          const dx = xi - xs[j]!;
          const dy = yi - ys[j]!;
          if (dx * dx + dy * dy <= linkSq) {
            hit = true;
            break;
          }
        }
      }
    }
    if (hit) core.push(i);
  }
  return core.length > 0 ? core : inCore;
}

function depthWithinLeaf(tree: readonly ClusterNode[], data: Float32Array): Map<number, number> {
  const out = new Map<number, number>();
  const visit = (n: ClusterNode) => {
    if (n.children.length) {
      for (const c of n.children) visit(c);
      return;
    }
    const dist = Array.from(n.members, (r) => Math.max(0, 1 - dotCentroid(n.centroid, data, r)));
    let max = 0;
    for (const v of dist) if (v > max) max = v;
    n.members.forEach((r, i) => {
      out.set(r, max > 0 ? Math.round((dist[i]! / max) * 1000) / 1000 : 0);
    });
  };
  for (const n of tree) visit(n);
  return out;
}

/** Enqueue a rebuild (deduped: one pending rebuild at a time). */
export function enqueueRebuild(ctx: MapContext, full: boolean, runAt?: number): string {
  return ctx.jobs.enqueue(
    JOB_TYPES.mapRebuild,
    { full },
    { dedupeKey: full ? 'map.rebuild:full' : 'map.rebuild', priority: 20, ...(runAt ? { runAt } : {}) },
  );
}
