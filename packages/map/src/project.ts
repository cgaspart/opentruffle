/**
 * Projection (§4.11): umap-js with nNeighbors 15, minDist 0.1 and a fixed seed, run on up to 40K
 * sampled items; the rest are placed at the inverse-distance-weighted mean of their 5 nearest
 * projected neighbours. Each epoch is initialised from the previous coordinates so the layout
 * stays stable.
 *
 * `computeMap` runs the projection and the cluster trees for both views. It is CPU-heavy and runs
 * in a worker thread (`project.worker.ts`) through a `ProjectionRunner`; the inline runner is for
 * tests and for hosts where workers are unavailable.
 *
 * Loaded by the projection worker (type-stripped by Node from source): relative imports use the
 * `.ts` extension (rewritten to `.js` on build) and only erasable syntax is allowed.
 */
import { Worker, type WorkerOptions } from 'node:worker_threads';
import umapPkg from 'umap-js';
import { type ClusterNode, type ClusterParams, clusterTree } from './cluster.ts';
import { NeighborIndex, sampleIndices, seededRandom } from './vec.ts';

const { UMAP } = umapPkg;

export interface ProjectionParams {
  nNeighbors: number;
  minDist: number;
  /** Items in the UMAP fit; the rest are placed by IDW (spec: 40K). */
  maxSample: number;
  /** Neighbours used for IDW placement (spec: 5). */
  placeNeighbors: number;
  seed: number;
  /** Optimisation epochs for a cold fit (default: umap-js' own choice, 200 or 500). */
  coldEpochs?: number;
  /** Optimisation epochs when most points start from their previous coordinates. */
  warmEpochs: number;
  /** Learning rate for warm-started fits (lower keeps the previous layout). */
  warmLearningRate: number;
}

export const DEFAULT_PROJECTION_PARAMS: ProjectionParams = {
  nNeighbors: 15,
  minDist: 0.1,
  maxSample: 40_000,
  placeNeighbors: 5,
  seed: 0x6d6170,
  warmEpochs: 150,
  warmLearningRate: 0.35,
};

/**
 * `full`: refit UMAP (warm-started from the previous coordinates). `place`: keep every previous
 * coordinate and only place items that have none (incremental rebuilds).
 */
export type LayoutMode = 'full' | 'place';

export interface LayoutInput {
  /** Row-major unit vectors, `n × dim`. */
  data: Float32Array;
  n: number;
  dim: number;
  /** Previous coordinates `[x0, y0, x1, y1, ...]`; NaN for items that have none. */
  prev: Float64Array | null;
  mode: LayoutMode;
  params?: Partial<ProjectionParams>;
}

const hasPrev = (prev: Float64Array | null, i: number): boolean =>
  !!prev && Number.isFinite(prev[2 * i]) && Number.isFinite(prev[2 * i + 1]);

/** Inverse-distance weights over cosine distance; an exact duplicate takes the neighbour's place. */
function idw(neighbors: Array<[number, number]>, coords: Float64Array): [number, number] | null {
  let wx = 0;
  let wy = 0;
  let ws = 0;
  for (const [r, sim] of neighbors) {
    const x = coords[2 * r]!;
    const y = coords[2 * r + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const d = Math.max(0, 1 - sim);
    if (d < 1e-6) return [x, y];
    const w = 1 / d;
    wx += w * x;
    wy += w * y;
    ws += w;
  }
  return ws > 0 ? [wx / ws, wy / ws] : null;
}

/** Small deterministic offset so items placed on the same spot do not overlap exactly. */
function jitter(rand: () => number, scale: number): number {
  return (rand() - 0.5) * scale;
}

/** Layout extent (for jitter and fallbacks). */
function extent(coords: Float64Array, rows: ArrayLike<number>): number {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let k = 0; k < rows.length; k++) {
    const i = rows[k]!;
    const x = coords[2 * i]!;
    const y = coords[2 * i + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const e = Math.max(maxX - minX, maxY - minY);
  return Number.isFinite(e) && e > 0 ? e : 1;
}

/** Place `targets` at the IDW mean of their nearest neighbours among `anchors` (rows with coordinates). */
function placeByNeighbors(
  data: Float32Array,
  dim: number,
  coords: Float64Array,
  anchors: Int32Array,
  targets: Int32Array,
  k: number,
  rand: () => number,
): void {
  if (targets.length === 0) return;
  if (anchors.length === 0) {
    // Nothing to anchor to: a deterministic spiral around the origin.
    for (let t = 0; t < targets.length; t++) {
      const i = targets[t]!;
      const a = t * 2.399963229728653; // golden angle
      const r = Math.sqrt(t + 0.5);
      coords[2 * i] = r * Math.cos(a);
      coords[2 * i + 1] = r * Math.sin(a);
    }
    return;
  }
  const index = new NeighborIndex(data, dim, anchors);
  const scale = extent(coords, anchors) * 0.004;
  for (const i of targets) {
    const q = data.subarray(i * dim, i * dim + dim);
    const p = idw(index.search(q, k, i), coords);
    coords[2 * i] = (p ? p[0] : 0) + jitter(rand, scale);
    coords[2 * i + 1] = (p ? p[1] : 0) + jitter(rand, scale);
  }
}

/** Tiny sets cannot be fitted by UMAP: keep previous coordinates and place the rest on a spiral/IDW. */
function layoutTiny(input: LayoutInput, rand: () => number, k: number): Float64Array {
  const { data, n, dim, prev } = input;
  const coords = new Float64Array(2 * n).fill(Number.NaN);
  const anchors: number[] = [];
  const targets: number[] = [];
  for (let i = 0; i < n; i++) {
    if (hasPrev(prev, i)) {
      coords[2 * i] = prev![2 * i]!;
      coords[2 * i + 1] = prev![2 * i + 1]!;
      anchors.push(i);
    } else {
      targets.push(i);
    }
  }
  placeByNeighbors(data, dim, coords, Int32Array.from(anchors), Int32Array.from(targets), k, rand);
  return coords;
}

/** Compute 2-D coordinates for every row. Deterministic for a given input. */
export function layout(input: LayoutInput): Float64Array {
  const p: ProjectionParams = { ...DEFAULT_PROJECTION_PARAMS, ...input.params };
  const { data, n, dim, prev } = input;
  const rand = seededRandom(p.seed);
  if (n === 0) return new Float64Array(0);

  let prevCount = 0;
  for (let i = 0; i < n; i++) if (hasPrev(prev, i)) prevCount++;

  if (input.mode === 'place' && prevCount > 0) return layoutTiny(input, rand, p.placeNeighbors);
  // UMAP needs a neighbourhood: below this, keep/spiral-place.
  if (n < 8) return layoutTiny(input, rand, p.placeNeighbors);

  // 1. The UMAP sample (all items up to maxSample).
  const all = new Int32Array(n);
  for (let i = 0; i < n; i++) all[i] = i;
  const sample = n > p.maxSample ? sampleIndices(all, p.maxSample, seededRandom(p.seed ^ 0x51)) : all;
  const m = sample.length;
  const X: number[][] = new Array(m);
  for (let s = 0; s < m; s++) {
    const r = sample[s]!;
    const slice = data.subarray(r * dim, r * dim + dim);
    const rowArr = new Array<number>(dim);
    for (let d = 0; d < dim; d++) {
      const v = slice[d]!;
      rowArr[d] = Number.isFinite(v) ? v : 0;
    }
    X[s] = rowArr;
  }

  // 2. Warm start when most of the sample has previous coordinates.
  let samplePrev = 0;
  for (const r of sample) if (hasPrev(prev, r)) samplePrev++;
  const warm = samplePrev > 0 && samplePrev >= m * 0.5;

  const umap = new UMAP({
    nComponents: 2,
    nNeighbors: Math.min(p.nNeighbors, m - 1),
    minDist: p.minDist,
    random: seededRandom(p.seed ^ 0xa5a5),
    ...(warm
      ? { nEpochs: p.warmEpochs, learningRate: p.warmLearningRate }
      : p.coldEpochs
        ? { nEpochs: p.coldEpochs }
        : {}),
  });
  const nEpochs = umap.initializeFit(X);

  if (samplePrev > 0) {
    // umap-js keeps its working embedding by reference: overwrite the random init in place.
    const emb = umap.getEmbedding();
    const init = new Float64Array(2 * n).fill(Number.NaN);
    const anchors: number[] = [];
    const targets: number[] = [];
    for (const r of sample) {
      if (hasPrev(prev, r)) {
        init[2 * r] = prev![2 * r]!;
        init[2 * r + 1] = prev![2 * r + 1]!;
        anchors.push(r);
      } else {
        targets.push(r);
      }
    }
    placeByNeighbors(data, dim, init, Int32Array.from(anchors), Int32Array.from(targets), p.placeNeighbors, rand);
    for (let s = 0; s < m; s++) {
      const r = sample[s]!;
      const e = emb[s]!;
      e[0] = init[2 * r]!;
      e[1] = init[2 * r + 1]!;
    }
  }
  for (let e = 0; e < nEpochs; e++) umap.step();
  const emb = umap.getEmbedding();

  const coords = new Float64Array(2 * n).fill(Number.NaN);
  for (let s = 0; s < m; s++) {
    const r = sample[s]!;
    coords[2 * r] = emb[s]![0]!;
    coords[2 * r + 1] = emb[s]![1]!;
  }
  if (!warm) recenter(coords, sample);

  // 3. Everything outside the sample: IDW of the 5 nearest projected neighbours.
  if (m < n) {
    const inSample = new Uint8Array(n);
    for (const r of sample) inSample[r] = 1;
    const rest: number[] = [];
    for (let i = 0; i < n; i++) if (!inSample[i]) rest.push(i);
    placeByNeighbors(data, dim, coords, sample, Int32Array.from(rest), p.placeNeighbors, rand);
  }
  return coords;
}

/** Centre a cold layout on the origin (warm layouts keep the previous frame). */
function recenter(coords: Float64Array, rows: Int32Array): void {
  let sx = 0;
  let sy = 0;
  let count = 0;
  for (const r of rows) {
    const x = coords[2 * r]!;
    const y = coords[2 * r + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    sx += x;
    sy += y;
    count++;
  }
  const cx = count > 0 ? sx / count : 0;
  const cy = count > 0 ? sy / count : 0;
  for (const r of rows) {
    const x = coords[2 * r]!;
    const y = coords[2 * r + 1]!;
    coords[2 * r] = Number.isFinite(x) ? x - cx : 0;
    coords[2 * r + 1] = Number.isFinite(y) ? y - cy : 0;
  }
}

// ---------------------------------------------------------------------------
// Map computation (projection + cluster trees), run in a worker
// ---------------------------------------------------------------------------

export interface ViewTask {
  name: string;
  /** Rows in this view (ascending). */
  rows: Int32Array;
  cluster: Partial<ClusterParams>;
}

export interface ComputeInput extends LayoutInput {
  views: ViewTask[];
}

export interface ComputeOutput {
  coords: Float64Array;
  trees: Record<string, ClusterNode[]>;
}

/** Projection plus one cluster tree per view. Pure and deterministic. */
export function computeMap(input: ComputeInput): ComputeOutput {
  const coords = layout(input);
  const trees: Record<string, ClusterNode[]> = {};
  for (const v of input.views) trees[v.name] = clusterTree(input.data, input.dim, v.rows, v.cluster);
  return { coords, trees };
}

/** Runs `computeMap` somewhere (a worker thread in production). */
export interface ProjectionRunner {
  run(input: ComputeInput, signal?: AbortSignal): Promise<ComputeOutput>;
}

/** Runs in the calling thread (tests, tiny maps, hosts without worker support). */
export const inlineRunner: ProjectionRunner = {
  async run(input, signal) {
    if (signal?.aborted) throw abortError();
    return computeMap(input);
  },
};

const abortError = () => Object.assign(new Error('map projection aborted'), { name: 'AbortError' });

/** The worker entry: `.ts` when running from source (Node type stripping), `.js` from dist. */
export const WORKER_URL = new URL(
  import.meta.url.endsWith('.ts') ? './project.worker.ts' : './project.worker.js',
  import.meta.url,
);

/** Marker in `workerData` so importing the worker module elsewhere never starts a listener. */
export const WORKER_MARKER = 'opentruffle-map-projection';

/**
 * The projection worker could not start (construction failed, or it failed or exited before its
 * module loaded and it reported ready). Distinct from a computation that failed inside a running
 * worker, which is never worth repeating elsewhere.
 */
export class ProjectionStartError extends Error {
  override name = 'ProjectionStartError';
}

type WorkerMessage = { ready: true } | { ok: true; out: ComputeOutput } | { ok: false; error: string };

/** The part of a `node:worker_threads` Worker the runner uses. */
export type ProjectionWorker = Pick<Worker, 'on' | 'once' | 'off' | 'postMessage' | 'terminate'>;

/**
 * A fresh worker thread per computation (rebuilds are hours apart, so there is nothing to keep
 * warm). Aborting terminates the worker. Typed arrays are transferred, not copied. The worker
 * posts `{ready}` once its module has loaded; a failure before that is a `ProjectionStartError`.
 */
/** Default projection worker caps: bounded V8 heap and wall-clock timeout (MD-21). */
export const DEFAULT_WORKER_LIMITS = { maxOldGenerationSizeMb: 2048 } as const;
export const DEFAULT_WORKER_TIMEOUT_MS = 10 * 60_000;

export function workerRunner(
  o: {
    resourceLimits?: { maxOldGenerationSizeMb?: number };
    /** Wall-clock timeout in ms before terminating a hung projection worker (default 10 min). */
    timeoutMs?: number;
    /** Worker entry (defaults to `WORKER_URL`). */
    url?: URL;
    /** Starts the worker (defaults to `new Worker(url, options)`); for tests. */
    spawn?: (url: URL, options: WorkerOptions) => ProjectionWorker;
  } = {},
): ProjectionRunner {
  const limits = o.resourceLimits ?? DEFAULT_WORKER_LIMITS;
  const timeoutMs = o.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
  return {
    run(input, signal) {
      return new Promise<ComputeOutput>((resolve, reject) => {
        if (signal?.aborted) return reject(abortError());
        let worker: ProjectionWorker;
        try {
          worker = (o.spawn ?? ((url, options) => new Worker(url, options)))(o.url ?? WORKER_URL, {
            workerData: { marker: WORKER_MARKER },
            resourceLimits: limits,
          });
        } catch (err) {
          return reject(
            new ProjectionStartError(`map projection worker could not start: ${errText(err)}`, { cause: err }),
          );
        }
        let ready = false;
        let settled = false;
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                finish(() => reject(new Error(`map projection worker timed out after ${timeoutMs} ms`)));
              }, timeoutMs)
            : undefined;
        timer?.unref?.();
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          worker.off('message', onMessage);
          fn();
          void worker.terminate();
        };
        const fail = (err: Error) =>
          finish(() =>
            reject(
              ready || (err as { code?: string }).code === 'ERR_WORKER_OUT_OF_MEMORY'
                ? err
                : new ProjectionStartError(`map projection worker could not start: ${err.message}`, { cause: err }),
            ),
          );
        const onAbort = () => finish(() => reject(abortError()));
        signal?.addEventListener('abort', onAbort, { once: true });
        const onMessage = (msg: WorkerMessage) => {
          if ('ready' in msg) {
            ready = true;
            return;
          }
          finish(() => (msg.ok ? resolve(msg.out) : reject(new Error(`map projection failed: ${msg.error}`))));
        };
        worker.on('message', onMessage);
        // An uncaught error reaches us on the worker's internal port, which is not ordered with
        // the messages it posted before it (`ready`): judged now, a crash right after the worker
        // reported ready can look like a start failure. 'exit' always follows 'error', and Node
        // delivers every pending message before it, so the error is judged there.
        let error: Error | null = null;
        worker.once('error', (err) => {
          error = err;
        });
        worker.once('exit', (code) => fail(error ?? new Error(`map projection worker exited with code ${code}`)));
        try {
          const transfer: ArrayBuffer[] = [];
          // Copy so the caller's buffers stay usable after the transfer.
          const msg: ComputeInput = {
            ...input,
            data: input.data.slice(),
            prev: input.prev ? input.prev.slice() : null,
            views: input.views.map((v) => ({ ...v, rows: v.rows.slice() })),
          };
          transfer.push(msg.data.buffer as ArrayBuffer);
          if (msg.prev) transfer.push(msg.prev.buffer as ArrayBuffer);
          for (const v of msg.views) transfer.push(v.rows.buffer as ArrayBuffer);
          worker.postMessage(msg, transfer);
        } catch (err) {
          finish(() => reject(err));
        }
      });
    },
  };
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
