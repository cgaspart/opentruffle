import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  type ComputeInput,
  computeMap,
  inlineRunner,
  layout,
  MAP_DIM,
  NeighborIndex,
  normalizeInPlace,
  ProjectionStartError,
  type ProjectionWorker,
  workerRunner,
} from '../src/index.js';
import { rng } from './helpers.js';

// Projection and clustering are CPU-bound; leave headroom when the whole workspace runs at once.
vi.setConfig({ testTimeout: 30_000 });

function blobs(groups: number, per: number, seed = 1, dim = MAP_DIM): Float32Array {
  const rand = rng(seed);
  const centers = Array.from({ length: groups }, () => Float32Array.from({ length: dim }, () => rand() - 0.5));
  const data = new Float32Array(groups * per * dim);
  for (let i = 0; i < groups * per; i++) {
    const c = centers[i % groups]!;
    for (let d = 0; d < dim; d++) data[i * dim + d] = c[d]! + (rand() - 0.5) * 0.3;
    normalizeInPlace(data, i * dim, dim);
  }
  return data;
}

const centroid2d = (coords: Float64Array, rows: number[]) => {
  let x = 0;
  let y = 0;
  for (const r of rows) {
    x += coords[2 * r]!;
    y += coords[2 * r + 1]!;
  }
  return [x / rows.length, y / rows.length] as const;
};

describe('layout (UMAP projection)', () => {
  it('is deterministic and separates groups', () => {
    const data = blobs(4, 25);
    const a = layout({ data, n: 100, dim: MAP_DIM, prev: null, mode: 'full' });
    const b = layout({ data, n: 100, dim: MAP_DIM, prev: null, mode: 'full' });
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(Array.from(a).every(Number.isFinite)).toBe(true);
    // Each point is closer to its own group's 2-D centre than to any other.
    const groups = [0, 1, 2, 3].map((g) => Array.from({ length: 25 }, (_, k) => k * 4 + g));
    const centres = groups.map((g) => centroid2d(a, g));
    let ok = 0;
    for (let i = 0; i < 100; i++) {
      const d = centres.map(([x, y]) => Math.hypot(a[2 * i]! - x, a[2 * i + 1]! - y));
      if (d.indexOf(Math.min(...d)) === i % 4) ok++;
    }
    expect(ok).toBeGreaterThanOrEqual(98);
  });

  // Several data sets: UMAP's optimisation is chaotic, so one seed can stay put by luck.
  it.each([4, 5, 9, 14])('warm-starts from previous coordinates so the layout stays put (seed %i)', (seed) => {
    const data = blobs(4, 25, seed);
    const first = layout({ data, n: 100, dim: MAP_DIM, prev: null, mode: 'full' });
    const second = layout({ data, n: 100, dim: MAP_DIM, prev: first, mode: 'full' });
    const groups = [0, 1, 2, 3].map((g) => Array.from({ length: 25 }, (_, k) => k * 4 + g));
    let extent = 0;
    for (const v of first) extent = Math.max(extent, Math.abs(v));
    for (const g of groups) {
      const [x1, y1] = centroid2d(first, g);
      const [x2, y2] = centroid2d(second, g);
      expect(Math.hypot(x2 - x1, y2 - y1)).toBeLessThan(extent * 0.25);
    }
  });

  it('place mode keeps previous coordinates and puts new points at the IDW mean of their neighbours', () => {
    const data = blobs(3, 20, 4);
    const base = layout({ data, n: 60, dim: MAP_DIM, prev: null, mode: 'full' });
    const prev = base.slice();
    // Forget the last point of each group.
    for (const r of [57, 58, 59]) {
      prev[2 * r] = Number.NaN;
      prev[2 * r + 1] = Number.NaN;
    }
    const placed = layout({ data, n: 60, dim: MAP_DIM, prev, mode: 'place' });
    for (let i = 0; i < 57; i++) expect([placed[2 * i], placed[2 * i + 1]]).toEqual([base[2 * i], base[2 * i + 1]]);
    for (const r of [57, 58, 59]) {
      const own = Array.from({ length: 19 }, (_, k) => k * 3 + (r % 3));
      const [cx, cy] = centroid2d(base, own);
      const others = [0, 1, 2]
        .filter((g) => g !== r % 3)
        .map((g) =>
          centroid2d(
            base,
            Array.from({ length: 19 }, (_, k) => k * 3 + g),
          ),
        );
      const dOwn = Math.hypot(placed[2 * r]! - cx, placed[2 * r + 1]! - cy);
      for (const [ox, oy] of others)
        expect(dOwn).toBeLessThan(Math.hypot(placed[2 * r]! - ox, placed[2 * r + 1]! - oy));
    }
  });

  it('fits a sample and places the rest by IDW of the 5 nearest projected neighbours', () => {
    const data = blobs(3, 30, 6);
    const coords = layout({ data, n: 90, dim: MAP_DIM, prev: null, mode: 'full', params: { maxSample: 45 } });
    expect(Array.from(coords).every(Number.isFinite)).toBe(true);
    const groups = [0, 1, 2].map((g) => Array.from({ length: 30 }, (_, k) => k * 3 + g));
    const centres = groups.map((g) => centroid2d(coords, g));
    for (let i = 0; i < 90; i++) {
      const d = centres.map(([x, y]) => Math.hypot(coords[2 * i]! - x, coords[2 * i + 1]! - y));
      expect(d.indexOf(Math.min(...d))).toBe(i % 3);
    }
  });

  it('handles empty, single and tiny inputs', () => {
    expect(layout({ data: new Float32Array(0), n: 0, dim: MAP_DIM, prev: null, mode: 'full' })).toHaveLength(0);
    const one = layout({ data: blobs(1, 1), n: 1, dim: MAP_DIM, prev: null, mode: 'full' });
    expect(Array.from(one).every(Number.isFinite)).toBe(true);
    const prev = Float64Array.from([5, 5, Number.NaN, Number.NaN, Number.NaN, Number.NaN]);
    const three = layout({ data: blobs(1, 3, 2), n: 3, dim: MAP_DIM, prev, mode: 'full' });
    expect([three[0], three[1]]).toEqual([5, 5]);
    expect(Math.hypot(three[2]! - 5, three[3]! - 5)).toBeLessThan(1);
  });
});

describe('NeighborIndex', () => {
  it('IVF search finds the same top neighbours as exact search on clustered data', () => {
    const data = blobs(20, 300, 3, 64);
    const members = Int32Array.from({ length: 6000 }, (_, i) => i);
    const exact = new NeighborIndex(data, 64, members, { exactMax: 100_000 });
    const ivf = new NeighborIndex(data, 64, members, { exactMax: 1000 });
    let agree = 0;
    for (let q = 0; q < 50; q++) {
      const v = data.subarray(q * 64, q * 64 + 64);
      const e = exact.search(v, 5, q).map((x) => x[0]);
      const a = ivf.search(v, 5, q).map((x) => x[0]);
      agree += a.filter((r) => e.includes(r)).length;
      expect(a).not.toContain(q);
    }
    expect(agree / 250).toBeGreaterThan(0.9);
  });
});

describe('projection runners', () => {
  it('the worker thread returns exactly what the inline runner computes, and aborts', async () => {
    const data = blobs(5, 12, 8);
    const input: ComputeInput = {
      data,
      n: 60,
      dim: MAP_DIM,
      prev: null,
      mode: 'full',
      views: [
        { name: 'all', rows: Int32Array.from({ length: 60 }, (_, i) => i), cluster: {} },
        { name: 'now', rows: Int32Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), cluster: { maxDepth: 2 } },
      ],
    };
    const viaWorker = await workerRunner().run(input);
    const inline = await inlineRunner.run(input);
    expect(Array.from(viaWorker.coords)).toEqual(Array.from(inline.coords));
    const membersOf = (o: typeof inline, v: string) => o.trees[v]!.map((c) => Array.from(c.members));
    expect(membersOf(viaWorker, 'all')).toEqual(membersOf(inline, 'all'));
    expect(membersOf(viaWorker, 'now')).toEqual(membersOf(inline, 'now'));
    expect(computeMap(input).trees.all).toHaveLength(5);
    // The caller's buffers stay usable after the transfer.
    expect(input.data.length).toBe(60 * MAP_DIM);

    const ac = new AbortController();
    const p = workerRunner().run(input, ac.signal);
    ac.abort();
    await expect(p).rejects.toThrow(/aborted/);
  }, 30_000);

  it('reports a worker that cannot start as ProjectionStartError, a failed computation as a plain error', async () => {
    const input: ComputeInput = {
      data: blobs(2, 4),
      n: 8,
      dim: MAP_DIM,
      prev: null,
      mode: 'full',
      views: [{ name: 'all', rows: Int32Array.from({ length: 8 }, (_, i) => i), cluster: {} }],
    };
    const missing = workerRunner({ url: new URL('./does-not-exist.worker.ts', import.meta.url) }).run(input);
    await expect(missing).rejects.toBeInstanceOf(ProjectionStartError);

    // The worker started, then its computation failed or it crashed: not a start failure.
    for (const [file, msg] of [
      ['./fixtures/failing.worker.mjs', /^map projection failed: boom/],
      ['./fixtures/crashing.worker.mjs', /crashed/],
    ] as const) {
      const err = await workerRunner({ url: new URL(file, import.meta.url) })
        .run(input)
        .then(
          () => null,
          (e: unknown) => e,
        );
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ProjectionStartError);
      expect((err as Error).message).toMatch(msg);
    }
  }, 30_000);

  it('judges an error only at exit, after the messages the worker posted before it', async () => {
    const input: ComputeInput = {
      data: blobs(1, 2),
      n: 2,
      dim: MAP_DIM,
      prev: null,
      mode: 'full',
      views: [{ name: 'all', rows: Int32Array.from([0, 1]), cluster: {} }],
    };
    // Node delivers an uncaught error on the worker's internal port, which can overtake the
    // `ready` the worker posted first on its public port (a busy main thread picks both up in one
    // turn); 'exit' comes after every pending message.
    const outcome = (events: (w: EventEmitter) => void) => {
      const w = new EventEmitter();
      const worker = Object.assign(w, { postMessage: () => {}, terminate: async () => 0 });
      const p = workerRunner({ spawn: () => worker as unknown as ProjectionWorker })
        .run(input)
        .then(
          () => null,
          (e: Error) => e,
        );
      events(w);
      return p;
    };
    const crashedAfterReady = await outcome((w) => {
      w.emit('error', new Error('crashed'));
      w.emit('message', { ready: true });
      w.emit('exit', 1);
    });
    expect(crashedAfterReady).not.toBeInstanceOf(ProjectionStartError);
    expect(crashedAfterReady?.message).toBe('crashed');

    const failedToLoad = await outcome((w) => {
      w.emit('error', new Error('Cannot find module'));
      w.emit('exit', 1);
    });
    expect(failedToLoad).toBeInstanceOf(ProjectionStartError);
    expect(failedToLoad?.message).toMatch(/could not start: Cannot find module/);

    const exitedBeforeReady = await outcome((w) => w.emit('exit', 0));
    expect(exitedBeforeReady).toBeInstanceOf(ProjectionStartError);
  });
});
