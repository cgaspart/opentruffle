/**
 * Cluster identity across epochs (§4.11): new clusters are matched to the previous epoch's
 * clusters of the same view and depth by Hungarian matching of centroids; a pair with cosine
 * above 0.8 keeps the previous id and label. Unmatched clusters get fresh ids and need a label.
 */
import { type ClusterNode, walk } from './cluster.js';
import { dot } from './vec.js';

/** Cosine above which a matched cluster keeps its id and label. */
export const KEEP_ID_COSINE = 0.8;

/**
 * Maximum-weight assignment (Kuhn–Munkres / Hungarian, O(n³)) on a rectangular weight matrix.
 * Returns, for every row, the matched column or −1. Pairs with weight ≤ 0 are never matched.
 */
export function hungarian(weights: readonly (readonly number[])[]): number[] {
  const rows = weights.length;
  const cols = rows > 0 ? Math.max(...weights.map((r) => r.length)) : 0;
  if (rows === 0 || cols === 0) return new Array(rows).fill(-1);
  const n = Math.max(rows, cols);
  const cleanWeight = (i: number, j: number): number => {
    const w = i < rows && j < (weights[i]?.length ?? 0) ? weights[i]![j]! : 0;
    return Number.isFinite(w) && w > 0 ? w : 0;
  };
  let maxW = 0;
  for (let i = 0; i < rows; i++) {
    const r = weights[i]!;
    for (let j = 0; j < r.length; j++) {
      const w = cleanWeight(i, j);
      if (w > maxW) maxW = w;
    }
  }
  // Minimise cost = maxW − weight on the square, zero-padded matrix (1-indexed potentials).
  const cost = (i: number, j: number): number => maxW - cleanWeight(i, j);
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1); // p[j] = row matched to column j (1-indexed), 0 = none
  const way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0]!;
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = cost(i0 - 1, j - 1) - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }
      if (j1 === 0 || !Number.isFinite(delta)) break;
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    if (j0 === 0) continue;
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }
  const out = new Array<number>(rows).fill(-1);
  for (let j = 1; j <= n; j++) {
    const i = p[j]! - 1;
    if (i >= 0 && i < rows && cleanWeight(i, j - 1) > 0) out[i] = j - 1;
  }
  return out;
}

/** A cluster of the previous epoch (same view). */
export interface PrevCluster {
  id: string;
  depth: number;
  label: string;
  label_source: LabelSource;
  centroid: Float32Array;
}

export type LabelSource = 'llm' | 'fallback' | 'user';

export interface StableCluster {
  node: ClusterNode;
  id: string;
  parentId: string | null;
  /** Kept label (matched), or null when the cluster needs a new one. */
  label: string | null;
  labelSource: LabelSource | null;
  /** The previous cluster this one continues, if any. */
  matched: PrevCluster | null;
  /** Cosine to the matched centroid (0 when new). */
  cosine: number;
}

export interface StableIdOptions {
  threshold?: number;
  /** Previous clusters considered per sibling group (best first). Bounds the O(n³) matching. */
  maxCandidates?: number;
}

/**
 * Assign ids to every node of `tree`. Siblings are matched as a group against the unused previous
 * clusters at the same depth that are within reach (cosine above the threshold to at least one
 * sibling), so ids follow a cluster even when its parent changed. Parents are processed first.
 */
export function assignStableIds(
  tree: readonly ClusterNode[],
  prev: readonly PrevCluster[],
  newId: () => string,
  o: StableIdOptions = {},
): StableCluster[] {
  const threshold = o.threshold ?? KEEP_ID_COSINE;
  const maxCandidates = o.maxCandidates ?? 64;
  const prevByDepth = new Map<number, PrevCluster[]>();
  for (const p of prev) {
    const list = prevByDepth.get(p.depth) ?? [];
    list.push(p);
    prevByDepth.set(p.depth, list);
  }
  const used = new Set<string>();
  const out = new Map<ClusterNode, StableCluster>();

  const matchGroup = (siblings: readonly ClusterNode[], parentId: string | null) => {
    if (siblings.length === 0) return;
    const depth = siblings[0]!.depth;
    const pool = (prevByDepth.get(depth) ?? []).filter((p) => !used.has(p.id));
    const sims = siblings.map((s) =>
      pool.map((p) => {
        const d = dot(s.centroid, p.centroid);
        return Number.isFinite(d) ? d : 0;
      }),
    );
    const reach = pool
      .map((p, j) => {
        let best = Number.NEGATIVE_INFINITY;
        for (const r of sims) {
          const v = r[j]!;
          if (Number.isFinite(v) && v > best) best = v;
        }
        return { p, j, best };
      })
      .filter((c) => Number.isFinite(c.best) && c.best > threshold)
      .sort((a, b) => b.best - a.best || (a.p.id < b.p.id ? -1 : 1))
      .slice(0, maxCandidates);
    const weights = sims.map((r) => reach.map((c) => (r[c.j]! > threshold ? r[c.j]! : 0)));
    const assignment = reach.length > 0 ? hungarian(weights) : siblings.map(() => -1);
    siblings.forEach((node, i) => {
      const col = assignment[i]!;
      const m = col >= 0 ? reach[col]!.p : null;
      if (m) used.add(m.id);
      out.set(node, {
        node,
        id: m ? m.id : newId(),
        parentId,
        label: m ? m.label : null,
        labelSource: m ? m.label_source : null,
        matched: m,
        cosine: m ? weights[i]![col]! : 0,
      });
    });
  };

  // Breadth-first so every parent has its id before its children are matched.
  let level: Array<{ siblings: readonly ClusterNode[]; parentId: string | null }> = [
    { siblings: tree, parentId: null },
  ];
  while (level.length) {
    const next: typeof level = [];
    for (const g of level) {
      matchGroup(g.siblings, g.parentId);
      for (const s of g.siblings) if (s.children.length) next.push({ siblings: s.children, parentId: out.get(s)!.id });
    }
    level = next;
  }
  return walk(tree).map((n) => out.get(n)!);
}
