import { describe, expect, it } from 'vitest';
import { assignStableIds, type ClusterNode, hungarian, MAP_DIM, type PrevCluster } from '../src/index.js';
import { rng } from './helpers.js';

function unit(...pairs: Array<[number, number]>): Float32Array {
  const v = new Float32Array(MAP_DIM);
  for (const [i, w] of pairs) v[i] = w;
  const n = Math.hypot(...v);
  for (let i = 0; i < MAP_DIM; i++) v[i] = v[i]! / n;
  return v;
}

const node = (key: string, depth: number, centroid: Float32Array, children: ClusterNode[] = []): ClusterNode => ({
  key,
  depth,
  members: Int32Array.from([0]),
  centroid,
  children,
});

const prev = (id: string, depth: number, centroid: Float32Array, label = `L-${id}`): PrevCluster => ({
  id,
  depth,
  label,
  label_source: 'llm',
  centroid,
});

function bruteForceMax(w: number[][]): number {
  const rows = w.length;
  const cols = w[0]?.length ?? 0;
  let best = 0;
  const used = new Array(cols).fill(false);
  const rec = (i: number, acc: number) => {
    if (i === rows) {
      best = Math.max(best, acc);
      return;
    }
    rec(i + 1, acc);
    for (let j = 0; j < cols; j++) {
      if (used[j] || w[i]![j]! <= 0) continue;
      used[j] = true;
      rec(i + 1, acc + w[i]![j]!);
      used[j] = false;
    }
  };
  rec(0, 0);
  return best;
}

describe('hungarian', () => {
  it('finds the maximum-weight assignment (vs brute force) on rectangular matrices', () => {
    const rand = rng(42);
    for (let t = 0; t < 60; t++) {
      const r = 1 + Math.floor(rand() * 6);
      const c = 1 + Math.floor(rand() * 6);
      const w = Array.from({ length: r }, () => Array.from({ length: c }, () => (rand() < 0.3 ? 0 : rand())));
      const a = hungarian(w);
      const cols = a.filter((j) => j >= 0);
      expect(new Set(cols).size).toBe(cols.length);
      const total = a.reduce((s, j, i) => s + (j >= 0 ? w[i]![j]! : 0), 0);
      expect(total).toBeCloseTo(bruteForceMax(w), 9);
      a.forEach((j, i) => {
        if (j >= 0) expect(w[i]![j]!).toBeGreaterThan(0);
      });
    }
  });

  it('prefers the globally best pairing over greedy choices', () => {
    // Greedy would take (0,0)=0.9 and leave row 1 with 0; optimal is 0.85 + 0.88.
    expect(
      hungarian([
        [0.9, 0.85],
        [0.88, 0],
      ]),
    ).toEqual([1, 0]);
    expect(hungarian([])).toEqual([]);
    expect(hungarian([[0, 0]])).toEqual([-1]);
  });
});

describe('assignStableIds', () => {
  let n = 0;
  const newId = () => `new-${++n}`;

  it('keeps id and label when the centroid cosine is above 0.8, otherwise mints a new id', () => {
    n = 0;
    const tree = [
      node('0', 0, unit([0, 1], [1, 0.3])), // cos ≈ 0.96 with A
      node('1', 0, unit([2, 1], [3, 1])), // cos ≈ 0.71 with B: too far
      node('2', 0, unit([9, 1])), // nothing near
    ];
    const out = assignStableIds(tree, [prev('A', 0, unit([0, 1])), prev('B', 0, unit([2, 1]))], newId);
    expect(out.map((s) => [s.id, s.label])).toEqual([
      ['A', 'L-A'],
      ['new-1', null],
      ['new-2', null],
    ]);
    expect(out[0]!.cosine).toBeGreaterThan(0.8);
  });

  it('resolves contested matches optimally and never reuses an id', () => {
    n = 0;
    const a = unit([0, 1]);
    const b = unit([0, 1], [1, 0.6]);
    const tree = [node('0', 0, unit([0, 1], [1, 0.25])), node('1', 0, unit([0, 1], [1, 0.75]))];
    const out = assignStableIds(tree, [prev('A', 0, a), prev('B', 0, b)], newId);
    expect(out.map((s) => s.id)).toEqual(['A', 'B']);
  });

  it('matches only within the same depth and sets parent ids top-down', () => {
    n = 0;
    const c = unit([5, 1]);
    const tree = [node('0', 0, unit([4, 1]), [node('0.0', 1, c), node('0.1', 1, unit([6, 1]))])];
    // A depth-0 cluster with the same centroid as the child must not be reused at depth 1.
    const out = assignStableIds(tree, [prev('TOP', 0, c), prev('CHILD', 1, c)], newId);
    expect(out.map((s) => [s.id, s.parentId, s.node.depth])).toEqual([
      ['new-1', null, 0],
      ['CHILD', 'new-1', 1],
      ['new-2', 'new-1', 1],
    ]);
  });

  it('keeps user-renamed and fallback label sources so callers can decide to relabel', () => {
    n = 0;
    const v = unit([1, 1]);
    const out = assignStableIds(
      [node('0', 0, v), node('1', 0, unit([2, 1]))],
      [
        { ...prev('U', 0, v, 'Mine'), label_source: 'user' },
        { ...prev('F', 0, unit([2, 1]), 'Kw'), label_source: 'fallback' },
      ],
      newId,
    );
    expect(out.map((s) => [s.id, s.label, s.labelSource])).toEqual([
      ['U', 'Mine', 'user'],
      ['F', 'Kw', 'fallback'],
    ]);
  });
});
