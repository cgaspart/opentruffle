/**
 * Clusters (§4.11): recursive spherical k-means on 1024-d L2-normalised vectors (no MRL
 * truncation). At each level k is chosen from 4–12 by silhouette; a cluster stops splitting at 60
 * items or fewer, and the tree is at most `maxDepth` deep (`all`: depth 0–3, `now`: 0–2).
 *
 * Deterministic: the same rows in the same order always give the same tree. Every random choice
 * (samples, k-means++ seeds) comes from a PRNG seeded by `seed` and the cluster's position in the
 * tree, ties break on the lower index, and callers order rows by item id.
 *
 * Loaded by the projection worker (type-stripped by Node from source): relative imports use the
 * `.ts` extension (rewritten to `.js` on build) and only erasable syntax is allowed.
 */
import { dotRows, fnv1a, normalizeInPlace, sampleIndices, seededRandom } from './vec.ts';

export interface ClusterParams {
  /** Smallest k tried at each level (spec: 4). */
  kMin: number;
  /** Largest k tried at each level (spec: 12). */
  kMax: number;
  /** Deepest depth index (0 = top-level islands). `all` = 3, `now` = 2. */
  maxDepth: number;
  /** A cluster with this many items or fewer is a leaf (spec: 60). */
  leafMax: number;
  /** Rows used to choose k (k-means on the sample, silhouette over it). */
  selectSample: number;
  /** k-means++ restarts per k on the sample; the fit with the highest total similarity wins. */
  nInit: number;
  /** Lloyd iterations when fitting the sample. */
  maxIter: number;
  /** Lloyd iterations over all rows after the sample fit. */
  refineIter: number;
  seed: number;
}

export const DEFAULT_CLUSTER_PARAMS: ClusterParams = {
  kMin: 4,
  kMax: 12,
  maxDepth: 3,
  leafMax: 60,
  selectSample: 600,
  nInit: 4,
  maxIter: 40,
  refineIter: 8,
  seed: 0x0a11ce,
};

/** One cluster of the tree. `key` is its positional path ("2", "2.0", ...), unique within a tree. */
export interface ClusterNode {
  key: string;
  depth: number;
  /** Row indices, ascending. */
  members: Int32Array;
  /** Unit-length mean of the members' vectors. */
  centroid: Float32Array;
  children: ClusterNode[];
}

interface Fit {
  k: number;
  centroids: Float32Array;
  /** Cluster index per row of the fitted set. */
  assign: Int32Array;
}

/** Spherical k-means++ seeding over `rows` (distance = 1 − cosine). */
function seedCentroids(data: Float32Array, dim: number, rows: Int32Array, k: number, rand: () => number): Float32Array {
  const n = rows.length;
  const centroids = new Float32Array(k * dim);
  const first = rows[Math.floor(rand() * n)]!;
  centroids.set(data.subarray(first * dim, first * dim + dim), 0);
  const d2 = new Float64Array(n).fill(Number.POSITIVE_INFINITY);
  for (let c = 1; c < k; c++) {
    let total = 0;
    for (let i = 0; i < n; i++) {
      const dist = Math.max(0, 1 - dotRows(centroids, c - 1, data, rows[i]!, dim));
      const sq = dist * dist;
      if (sq < d2[i]!) d2[i] = sq;
      total += d2[i]!;
    }
    let pick = 0;
    if (total > 0) {
      let r = rand() * total;
      for (let i = 0; i < n; i++) {
        r -= d2[i]!;
        if (r <= 0) {
          pick = i;
          break;
        }
        pick = i;
      }
    } else {
      pick = Math.floor(rand() * n);
    }
    const p = rows[pick]!;
    centroids.set(data.subarray(p * dim, p * dim + dim), c * dim);
  }
  return centroids;
}

function nearest(centroids: Float32Array, k: number, data: Float32Array, r: number, dim: number): [number, number] {
  let best = 0;
  let bestS = Number.NEGATIVE_INFINITY;
  for (let c = 0; c < k; c++) {
    const s = dotRows(centroids, c, data, r, dim);
    if (s > bestS) {
      bestS = s;
      best = c;
    }
  }
  return [best, bestS];
}

/** Lloyd iterations (spherical): assign by max cosine, centroid = normalised sum. Mutates `centroids`. */
function lloyd(
  data: Float32Array,
  dim: number,
  rows: Int32Array,
  k: number,
  centroids: Float32Array,
  iters: number,
): Int32Array {
  const n = rows.length;
  const assign = new Int32Array(n).fill(-1);
  const sims = new Float64Array(n);
  for (let it = 0; it < Math.max(1, iters); it++) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      const [c, s] = nearest(centroids, k, data, rows[i]!, dim);
      sims[i] = s;
      if (assign[i] !== c) {
        assign[i] = c;
        changed++;
      }
    }
    if (changed === 0 && it > 0) break;
    const sums = new Float32Array(k * dim);
    const counts = new Int32Array(k);
    for (let i = 0; i < n; i++) {
      const c = assign[i]!;
      counts[c] = counts[c]! + 1;
      const ro = rows[i]! * dim;
      const co = c * dim;
      for (let d = 0; d < dim; d++) sums[co + d] = sums[co + d]! + data[ro + d]!;
    }
    for (let c = 0; c < k; c++) {
      if (counts[c]! > 0 && normalizeInPlace(sums, c * dim, dim) > 0) {
        centroids.set(sums.subarray(c * dim, c * dim + dim), c * dim);
        continue;
      }
      // Empty cluster: re-seed with the row worst served by its centroid (ties → lower index).
      let worst = -1;
      let worstS = Number.POSITIVE_INFINITY;
      for (let i = 0; i < n; i++) {
        if (counts[assign[i]!]! > 1 && sims[i]! < worstS) {
          worstS = sims[i]!;
          worst = i;
        }
      }
      if (worst < 0) continue;
      const r = rows[worst]!;
      centroids.set(data.subarray(r * dim, r * dim + dim), c * dim);
      counts[assign[worst]!] = counts[assign[worst]!]! - 1;
      assign[worst] = c;
      counts[c] = 1;
      sims[worst] = 1;
    }
  }
  // Final assignment against the final centroids.
  for (let i = 0; i < n; i++) assign[i] = nearest(centroids, k, data, rows[i]!, dim)[0];
  return assign;
}

/** Mean silhouette (cosine distance) of an assignment over a precomputed distance matrix. */
export function silhouette(dist: Float64Array, n: number, assign: Int32Array, k: number): number {
  const sums = new Float64Array(k);
  const counts = new Int32Array(k);
  for (let i = 0; i < n; i++) counts[assign[i]!] = counts[assign[i]!]! + 1;
  let total = 0;
  for (let i = 0; i < n; i++) {
    sums.fill(0);
    const base = i * n;
    for (let j = 0; j < n; j++) if (j !== i) sums[assign[j]!] = sums[assign[j]!]! + dist[base + j]!;
    const own = assign[i]!;
    if (counts[own]! <= 1) continue; // singleton: s = 0
    const a = sums[own]! / (counts[own]! - 1);
    let b = Number.POSITIVE_INFINITY;
    for (let c = 0; c < k; c++) if (c !== own && counts[c]! > 0) b = Math.min(b, sums[c]! / counts[c]!);
    if (!Number.isFinite(b)) continue;
    const m = Math.max(a, b);
    total += m > 0 ? (b - a) / m : 0;
  }
  return n > 0 ? total / n : 0;
}

/** Choose k in [kMin, kHi] by silhouette on a sample, then fit every row starting from the sample's centroids. */
function fitLevel(data: Float32Array, dim: number, rows: Int32Array, p: ClusterParams, seed: number): Fit | null {
  const n = rows.length;
  const kHi = Math.min(p.kMax, Math.floor(n / 2));
  if (kHi < p.kMin) return null;
  const rand = seededRandom(seed);
  const sample = sampleIndices(rows, Math.min(n, p.selectSample), rand);
  const m = sample.length;
  const dist = new Float64Array(m * m);
  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      const d = Math.max(0, 1 - dotRows(data, sample[i]!, data, sample[j]!, dim));
      dist[i * m + j] = d;
      dist[j * m + i] = d;
    }
  }
  let best: { k: number; score: number; centroids: Float32Array } | null = null;
  for (let k = p.kMin; k <= kHi; k++) {
    let fit: { centroids: Float32Array; assign: Int32Array; objective: number } | null = null;
    for (let run = 0; run < Math.max(1, p.nInit); run++) {
      const runSeed = (seed ^ Math.imul(k, 0x9e3779b1) ^ Math.imul(run + 1, 0x85ebca6b)) >>> 0;
      const centroids = seedCentroids(data, dim, sample, k, seededRandom(runSeed));
      const assign = lloyd(data, dim, sample, k, centroids, p.maxIter);
      let objective = 0;
      for (let i = 0; i < m; i++) objective += dotRows(centroids, assign[i]!, data, sample[i]!, dim);
      if (!fit || objective > fit.objective + 1e-9) fit = { centroids, assign, objective };
    }
    const { centroids, assign } = fit!;
    const score = silhouette(dist, m, assign, k);
    // Strictly better wins, so ties keep the smaller k.
    if (!best || score > best.score + 1e-9) best = { k, score, centroids };
  }
  if (!best) return null;
  const centroids = best.centroids;
  const assign =
    m === n
      ? lloyd(data, dim, rows, best.k, centroids, p.maxIter)
      : lloyd(data, dim, rows, best.k, centroids, p.refineIter);
  return { k: best.k, centroids, assign };
}

function centroidOf(data: Float32Array, dim: number, members: Int32Array): Float32Array {
  const c = new Float32Array(dim);
  for (const r of members) {
    const o = r * dim;
    for (let d = 0; d < dim; d++) c[d] = c[d]! + data[o + d]!;
  }
  normalizeInPlace(c);
  return c;
}

function split(
  data: Float32Array,
  dim: number,
  rows: Int32Array,
  depth: number,
  key: string,
  p: ClusterParams,
): ClusterNode[] {
  const fit = fitLevel(data, dim, rows, p, (p.seed ^ fnv1a(key || 'root')) >>> 0);
  if (!fit) return [];
  const groups: number[][] = Array.from({ length: fit.k }, () => []);
  for (let i = 0; i < rows.length; i++) groups[fit.assign[i]!]!.push(rows[i]!);
  const nonEmpty = groups.filter((g) => g.length > 0);
  if (nonEmpty.length < 2) return [];
  // Order clusters by their smallest row so keys do not depend on k-means label order.
  nonEmpty.sort((a, b) => a[0]! - b[0]!);
  return nonEmpty.map((g, i) => {
    const members = Int32Array.from(g).sort();
    const childKey = key ? `${key}.${i}` : String(i);
    const node: ClusterNode = {
      key: childKey,
      depth,
      members,
      centroid: centroidOf(data, dim, members),
      children: [],
    };
    if (depth < p.maxDepth && members.length > p.leafMax) {
      node.children = split(data, dim, members, depth + 1, childKey, p);
    }
    return node;
  });
}

/**
 * Build the cluster tree over `rows` (default: all rows) and return the top-level clusters.
 * The top level always splits when there are enough rows for kMin clusters of two; with fewer, all
 * rows form one island.
 */
export function clusterTree(
  data: Float32Array,
  dim: number,
  rows: Int32Array,
  params: Partial<ClusterParams> = {},
): ClusterNode[] {
  const p: ClusterParams = { ...DEFAULT_CLUSTER_PARAMS, ...params };
  const sorted = Int32Array.from(rows).sort();
  if (sorted.length === 0) return [];
  const top = split(data, dim, sorted, 0, '', p);
  if (top.length > 0) return top;
  return [{ key: '0', depth: 0, members: sorted, centroid: centroidOf(data, dim, sorted), children: [] }];
}

/** Every node of a tree, parents before children (pre-order). */
export function walk(nodes: readonly ClusterNode[]): ClusterNode[] {
  const out: ClusterNode[] = [];
  const visit = (n: ClusterNode) => {
    out.push(n);
    for (const c of n.children) visit(c);
  };
  for (const n of nodes) visit(n);
  return out;
}

/** Row → path of nodes from top level to leaf. */
export function leafPaths(nodes: readonly ClusterNode[]): Map<number, ClusterNode[]> {
  const out = new Map<number, ClusterNode[]>();
  const visit = (n: ClusterNode, path: ClusterNode[]) => {
    const p = [...path, n];
    if (n.children.length === 0) {
      for (const r of n.members) out.set(r, p);
      return;
    }
    for (const c of n.children) visit(c, p);
  };
  for (const n of nodes) visit(n, []);
  return out;
}
