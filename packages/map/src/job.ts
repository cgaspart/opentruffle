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
import { breakerLabeller, type Labeller } from './label.js';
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
    const vectors = await resolveVectors(ctx.db, ctx.embed, log, sources, repo.storedVectors(), {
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

    // 3. Stable ids, geometry and labels per view.
    const epoch = prevEpoch + 1;
    const built: Record<MapView, BuiltCluster[]> = { all: [], now: [] };
    const leafPath: Record<MapView, Map<number, string>> = { all: new Map(), now: new Map() };
    let labelled = 0;
    const allLabelled: Array<{ centroid: Float32Array; label: string; source: BuiltCluster['label_source'] }> = [];
    for (const view of ['all', 'now'] as const) {
      const tree = out.trees[view] ?? [];
      const prevClusters = repo.prevClusters(view);
      const createdEpoch = new Map(prevClusters.map((p) => [p.id, p.created_epoch]));
      const stable = assignStableIds(tree, prevClusters, ctx.newId);
      const paths = new Map<ClusterNode, string>();
      const pathById = new Map<string, string>();
      const labels = new Map<string, string>();
      for (const s of stable) {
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
                  .filter((x) => x.cos > KEEP_ID_COSINE && x.a.source === 'llm')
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
        const geo = geometry(s.node, coords);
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
        if (view === 'all') allLabelled.push({ centroid: s.node.centroid, label, source: cluster.label_source });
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
    repo.commit({ epoch, builtAt, full: mode === 'full', items: builtItems, clusters: built });
    for (const view of ['all', 'now'] as const) {
      ctx.bus.emit('map.updated', { view, epoch, full: mode === 'full' });
    }
    const result: RebuildResult = {
      epoch,
      full: mode === 'full',
      items: n,
      clusters: { all: built.all.length, now: built.now.length },
      labelled,
      durationMs: ctx.clock.now() - started,
    };
    log.info('map rebuilt', { ...result, clusters: `${result.clusters.all}/${result.clusters.now}` });
    return result;
  }

  const rebuilder: Rebuilder = {
    rebuild(o) {
      const next = chain.then(
        () => run(o),
        () => run(o),
      );
      chain = next.catch(() => undefined);
      return next;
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

const finite = (v: number | undefined): number => (v !== undefined && Number.isFinite(v) ? v : 0);

/** Up to `k` distinct titles of the members closest to the centroid. */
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
    const t = truncate(items[r]!.title, 120);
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

/** Cluster centre (mean of member coordinates) and radius (90th percentile member distance). */
export function geometry(node: ClusterNode, coords: Float64Array): { x: number; y: number; radius: number } {
  let sx = 0;
  let sy = 0;
  let k = 0;
  for (const r of node.members) {
    const x = coords[2 * r]!;
    const y = coords[2 * r + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    sx += x;
    sy += y;
    k++;
  }
  if (k === 0) return { x: 0, y: 0, radius: 1 };
  const cx = sx / k;
  const cy = sy / k;
  const dists: number[] = [];
  for (const r of node.members) {
    const x = coords[2 * r]!;
    const y = coords[2 * r + 1]!;
    if (Number.isFinite(x) && Number.isFinite(y)) dists.push(Math.hypot(x - cx, y - cy));
  }
  dists.sort((a, b) => a - b);
  const p90 = dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.9))] ?? 0;
  return { x: cx, y: cy, radius: Math.max(p90, 0.05) };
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
