/**
 * Vector maths shared by the projection worker, clustering and query (§4.11).
 *
 * Vectors are 1024-d L2-normalised float32 rows (harrier-oss-v1-0.6b, no MRL truncation). Sets
 * of vectors are packed row-major into one Float32Array so they can be transferred to the
 * projection worker without copying.
 *
 * This module is loaded by `project.worker.ts`, which Node runs directly (type stripping) when the
 * package is used from source; it must stay free of non-erasable TypeScript syntax and import
 * nothing but type-only modules.
 */

/** Embedding dimension of the Map (EMBED_ENGINE_DEFAULTS.mapDim; no MRL truncation). */
export const MAP_DIM = 1024;

/** Dot product of row `i` of `a` and row `j` of `b` (both `dim` wide). */
export function dotRows(a: Float32Array, i: number, b: Float32Array, j: number, dim: number): number {
  const ao = i * dim;
  const bo = j * dim;
  let s = 0;
  for (let d = 0; d < dim; d++) s += a[ao + d]! * b[bo + d]!;
  return s;
}

/** Dot product of two equal-length vectors. */
export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let d = 0; d < n; d++) s += a[d]! * b[d]!;
  return s;
}

/** L2-normalise in place; returns the original norm (0 leaves the vector untouched). */
export function normalizeInPlace(v: Float32Array, offset = 0, dim = v.length - offset): number {
  let n = 0;
  for (let d = 0; d < dim; d++) n += v[offset + d]! * v[offset + d]!;
  const norm = Math.sqrt(n);
  if (norm > 0) for (let d = 0; d < dim; d++) v[offset + d] = v[offset + d]! / norm;
  return norm;
}

/** Normalised mean of vectors (the item embedding is the mean of its chunk vectors); null when empty or zero. */
export function meanUnit(vectors: readonly Float32Array[], dim: number): Float32Array | null {
  if (vectors.length === 0) return null;
  const out = new Float32Array(dim);
  for (const v of vectors) {
    if (v.length !== dim) continue;
    for (let d = 0; d < dim; d++) out[d] = out[d]! + v[d]!;
  }
  return normalizeInPlace(out) > 0 ? out : null;
}

/** Copy row `i` of a packed matrix. */
export function row(data: Float32Array, i: number, dim: number): Float32Array {
  return data.slice(i * dim, (i + 1) * dim);
}

/** Pack vectors row-major. */
export function pack(vectors: readonly Float32Array[], dim: number): Float32Array {
  const out = new Float32Array(vectors.length * dim);
  for (let i = 0; i < vectors.length; i++) out.set(vectors[i]!.subarray(0, dim), i * dim);
  return out;
}

/** Float32 vector → BLOB (sqlite-vec compatible little-endian float32). */
export function vecToBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

/** BLOB → Float32 vector (copied, so it does not alias SQLite's buffer). */
export function blobToVec(b: Uint8Array | null | undefined): Float32Array | null {
  if (!b || b.byteLength === 0 || b.byteLength % 4 !== 0) return null;
  const out = new Float32Array(b.byteLength / 4);
  new Uint8Array(out.buffer).set(b);
  return out;
}

/** 32-bit FNV-1a of a string (seeds and signatures). */
export function fnv1a(s: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: a small, fast, seedable PRNG returning floats in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic sample of `k` distinct values from `indices` (partial Fisher–Yates), ascending. */
export function sampleIndices(indices: ArrayLike<number>, k: number, rand: () => number): Int32Array {
  const n = indices.length;
  if (k >= n) return Int32Array.from(indices);
  const pool = Int32Array.from(indices);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rand() * (n - i));
    const t = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = t;
  }
  return pool.slice(0, k).sort();
}

/** Indices of the `k` largest scores, best first (ties → lower index). */
export function topK(scores: ArrayLike<number>, k: number): number[] {
  const idx: number[] = [];
  for (let i = 0; i < scores.length; i++) idx.push(i);
  idx.sort((a, b) => scores[b]! - scores[a]! || a - b);
  return idx.slice(0, k);
}

/**
 * Nearest-neighbour index over rows of a packed matrix by cosine similarity (rows are unit
 * vectors, so the dot product is the cosine). Exact for small sets; above `exactMax` rows it is an
 * inverted-file index (spherical k-means coarse quantiser, `nprobe` cells searched), which keeps
 * placing tens of thousands of unsampled items against a 40K sample tractable.
 */
export class NeighborIndex {
  private readonly data: Float32Array;
  private readonly dim: number;
  /** Row indices (into `data`) that can be returned as neighbours. */
  private readonly members: Int32Array;
  private readonly nprobe: number;
  private readonly lists: Int32Array[] | null;
  private readonly coarse: Float32Array | null;
  private readonly nlist: number;

  // No parameter properties: this file is type-stripped by Node in the projection worker.
  constructor(
    data: Float32Array,
    dim: number,
    members: Int32Array,
    o: { exactMax?: number; nprobe?: number; seed?: number } = {},
  ) {
    this.data = data;
    this.dim = dim;
    this.members = members;
    const exactMax = o.exactMax ?? 4096;
    this.nprobe = o.nprobe ?? 6;
    if (members.length <= exactMax) {
      this.lists = null;
      this.coarse = null;
      this.nlist = 0;
      return;
    }
    const nlist = Math.max(8, Math.round(Math.sqrt(members.length)));
    const rand = seededRandom(o.seed ?? 0x5eed);
    const train = sampleIndices(members, Math.min(members.length, nlist * 24), rand);
    const coarse = new Float32Array(nlist * dim);
    const seeds = sampleIndices(train, nlist, rand);
    for (let c = 0; c < nlist; c++) coarse.set(data.subarray(seeds[c]! * dim, seeds[c]! * dim + dim), c * dim);
    // A few Lloyd iterations on the training sample are enough for a coarse quantiser.
    for (let it = 0; it < 6; it++) {
      const sums = new Float32Array(nlist * dim);
      for (const r of train) {
        const c = this.nearestCell(coarse, nlist, data, r);
        const o2 = c * dim;
        const ro = r * dim;
        for (let d = 0; d < dim; d++) sums[o2 + d] = sums[o2 + d]! + data[ro + d]!;
      }
      for (let c = 0; c < nlist; c++) {
        if (normalizeInPlace(sums, c * dim, dim) > 0) coarse.set(sums.subarray(c * dim, c * dim + dim), c * dim);
      }
    }
    const buckets: number[][] = Array.from({ length: nlist }, () => []);
    for (const r of members) buckets[this.nearestCell(coarse, nlist, data, r)]!.push(r);
    this.lists = buckets.map((b) => Int32Array.from(b));
    this.coarse = coarse;
    this.nlist = nlist;
  }

  private nearestCell(coarse: Float32Array, nlist: number, data: Float32Array, r: number): number {
    let best = 0;
    let bestS = Number.NEGATIVE_INFINITY;
    for (let c = 0; c < nlist; c++) {
      const s = dotRows(coarse, c, data, r, this.dim);
      if (s > bestS) {
        bestS = s;
        best = c;
      }
    }
    return best;
  }

  /** The `k` most similar member rows to `query` (a vector), best first: [row, cosine]. */
  search(query: Float32Array, k: number, exclude?: number): Array<[number, number]> {
    const best: Array<[number, number]> = [];
    const consider = (r: number) => {
      if (r === exclude) return;
      const s = dotRows(query, 0, this.data, r, this.dim);
      if (best.length < k) {
        best.push([r, s]);
        best.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      } else if (s > best[k - 1]![1] || (s === best[k - 1]![1] && r < best[k - 1]![0])) {
        best[k - 1] = [r, s];
        best.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
      }
    };
    if (!this.lists || !this.coarse) {
      for (const r of this.members) consider(r);
      return best;
    }
    const cellScores = new Float64Array(this.nlist);
    for (let c = 0; c < this.nlist; c++) cellScores[c] = dotRows(this.coarse, c, query, 0, this.dim);
    for (const c of topK(cellScores, this.nprobe)) for (const r of this.lists[c]!) consider(r);
    return best;
  }
}
