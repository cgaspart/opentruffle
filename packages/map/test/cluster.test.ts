import { describe, expect, it, vi } from 'vitest';
import { type ClusterNode, clusterTree, leafPaths, MAP_DIM, normalizeInPlace, silhouette, walk } from '../src/index.js';
import { rng } from './helpers.js';

// Projection and clustering are CPU-bound; leave headroom when the whole workspace runs at once.
vi.setConfig({ testTimeout: 30_000 });

/** `groups` well-separated blobs of `per` unit vectors (row i belongs to blob i % groups). */
function blobs(groups: number, per: number, seed = 1, spread = 0.3, dim = MAP_DIM): Float32Array {
  const rand = rng(seed);
  const centers = Array.from({ length: groups }, () => Float32Array.from({ length: dim }, () => rand() - 0.5));
  const n = groups * per;
  const data = new Float32Array(n * dim);
  for (let i = 0; i < n; i++) {
    const c = centers[i % groups]!;
    for (let d = 0; d < dim; d++) data[i * dim + d] = c[d]! + (rand() - 0.5) * spread;
    normalizeInPlace(data, i * dim, dim);
  }
  return data;
}

const rows = (n: number) => Int32Array.from({ length: n }, (_, i) => i);
const shape = (t: ClusterNode[]): unknown =>
  t.map((c) => ({ key: c.key, depth: c.depth, members: Array.from(c.members), children: shape(c.children) }));

describe('clusterTree (recursive spherical k-means)', () => {
  it('recovers well-separated groups, choosing k by silhouette', () => {
    for (const groups of [4, 6, 9]) {
      const data = blobs(groups, 10, groups);
      const tree = clusterTree(data, MAP_DIM, rows(groups * 10));
      expect(tree).toHaveLength(groups);
      for (const c of tree) {
        expect(c.members.length).toBe(10);
        expect(new Set(Array.from(c.members, (r) => r % groups)).size).toBe(1);
        expect(c.children).toEqual([]);
      }
    }
  });

  it('is deterministic: identical input gives an identical tree', () => {
    // 64-d keeps this fast; the algorithm does not depend on the dimension.
    const data = blobs(7, 30, 3, 1.2, 64);
    const a = clusterTree(data, 64, rows(210), { leafMax: 20 });
    const b = clusterTree(data.slice(), 64, rows(210), { leafMax: 20 });
    expect(shape(a)).toEqual(shape(b));
    expect(a.map((c) => Array.from(c.centroid))).toEqual(b.map((c) => Array.from(c.centroid)));
    // Row order passed in does not matter.
    const c = clusterTree(data, 64, rows(210).reverse(), { leafMax: 20 });
    expect(shape(c)).toEqual(shape(a));
  }, 30_000);

  it('splits clusters above leafMax down to maxDepth, never below kMin per split', () => {
    const data = blobs(5, 80, 11, 2.5, 64);
    const tree = clusterTree(data, 64, rows(400), { leafMax: 60, maxDepth: 2 });
    const all = walk(tree);
    expect(Math.max(...all.map((c) => c.depth))).toBeLessThanOrEqual(2);
    for (const c of all) {
      if (c.children.length) {
        expect(c.members.length).toBeGreaterThan(60);
        expect(c.children.length).toBeGreaterThanOrEqual(2);
        expect(c.children.length).toBeLessThanOrEqual(12);
        const sum = c.children.reduce((s, k) => s + k.members.length, 0);
        expect(sum).toBe(c.members.length);
      } else if (c.depth < 2) {
        expect(c.members.length <= 60 || c.members.length < 8).toBe(true);
      }
    }
    // Every row has exactly one leaf path, top-level first.
    const paths = leafPaths(tree);
    expect(paths.size).toBe(400);
    for (const p of paths.values()) {
      expect(p[0]!.depth).toBe(0);
      p.forEach((n, i) => {
        expect(n.depth).toBe(i);
      });
    }
    expect(all.every((c) => Math.abs(Math.hypot(...c.centroid) - 1) < 1e-4)).toBe(true);
  }, 30_000);

  it('handles tiny and empty sets', () => {
    expect(clusterTree(new Float32Array(0), MAP_DIM, new Int32Array(0))).toEqual([]);
    const data = blobs(3, 2, 5);
    const tree = clusterTree(data, MAP_DIM, rows(6));
    expect(tree).toHaveLength(1);
    expect(Array.from(tree[0]!.members)).toEqual([0, 1, 2, 3, 4, 5]);
    // Identical vectors cannot form kMin non-empty clusters: one island.
    const same = new Float32Array(20 * MAP_DIM);
    for (let i = 0; i < 20; i++) same[i * MAP_DIM] = 1;
    const t2 = clusterTree(same, MAP_DIM, rows(20));
    expect(walk(t2).reduce((s, c) => s + (c.children.length ? 0 : c.members.length), 0)).toBe(20);
  });

  it('silhouette scores a perfect split at 1 and a random split near 0', () => {
    // Two groups of 3 with distance 0 within and 1 across.
    const n = 6;
    const dist = new Float64Array(n * n);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) dist[i * n + j] = i < 3 === j < 3 ? 0 : 1;
    expect(silhouette(dist, n, Int32Array.from([0, 0, 0, 1, 1, 1]), 2)).toBeCloseTo(1);
    expect(silhouette(dist, n, Int32Array.from([0, 1, 0, 1, 0, 1]), 2)).toBeLessThan(0.1);
  });
});
