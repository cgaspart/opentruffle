import type { BusEvent, MapClusterItemsResponse, MapQueryResult, MapView, Node } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { EventHub } from '../../src/lib/sse.ts';
import { cubicInOut, GraphAnimator, revealOrigin, type Scheduler } from '../../src/views/map/animate.ts';
import { MapAskSession } from '../../src/views/map/ask.ts';
import { CONSTELLATION_MAX, clusterItems, nextClusterCursor } from '../../src/views/map/data.ts';
import { FlightTracker } from '../../src/views/map/flights.ts';
import { createMapGraph, type PointAttrs, pointTargets } from '../../src/views/map/graph.ts';
import { buildIndex } from '../../src/views/map/model.ts';
import { useMapUi } from '../../src/views/map/store.ts';
import { node } from '../unit/helpers.ts';
import { cluster, item, sampleMap } from './fixtures.ts';

/** A manual clock and frame queue standing in for requestAnimationFrame. */
function fakeScheduler() {
  let t = 0;
  let next = 1;
  const frames = new Map<number, () => void>();
  const sched: Scheduler = {
    raf: (cb) => {
      const h = next++;
      frames.set(h, cb);
      return h;
    },
    caf: (h) => {
      frames.delete(h);
    },
    now: () => t,
  };
  /** Advances the clock and runs the frames that were due. */
  const step = (ms: number) => {
    t += ms;
    const due = [...frames.values()];
    frames.clear();
    for (const cb of due) cb();
  };
  return { sched, step, pending: () => frames.size };
}

const attrs = (p: Partial<PointAttrs>): PointAttrs => ({
  x: 0,
  y: 0,
  size: 4,
  color: '#000',
  cluster: null,
  type: 'document',
  ...p,
});

describe('GraphAnimator', () => {
  it('applies targets at once without a duration (reduced motion)', () => {
    const g = createMapGraph();
    const { sched, pending } = fakeScheduler();
    const a = new GraphAnimator(g, sched);
    const targets = pointTargets(buildIndex(sampleMap()));
    a.sync(targets, { duration: 0 });
    expect(g.order).toBe(targets.size);
    expect(g.getNodeAttributes('i1')).toEqual(targets.get('i1'));
    expect(pending()).toBe(0);
  });

  it('reveals points from the origin, growing from nothing into place', () => {
    const g = createMapGraph();
    const { sched, step } = fakeScheduler();
    const a = new GraphAnimator(g, sched);
    const index = buildIndex(sampleMap());
    const targets = pointTargets(index);
    const origin = revealOrigin(index);
    let done = 0;
    a.sync(targets, { duration: 1000, origin, onDone: () => done++ });
    const start = origin('i7');
    expect(g.getNodeAttributes('i7')).toMatchObject({ x: start.x, y: start.y, size: 0 });
    // Colours are right from the first frame.
    expect(g.getNodeAttribute('i7', 'color')).toBe(targets.get('i7')!.color);
    step(500);
    const mid = g.getNodeAttributes('i7');
    const k = cubicInOut(0.5);
    expect(mid.x).toBeCloseTo(start.x + (10 - start.x) * k);
    expect(mid.size).toBeCloseTo(targets.get('i7')!.size * k);
    expect(a.running).toBe(true);
    step(600);
    expect(g.getNodeAttributes('i7')).toEqual(targets.get('i7'));
    expect(a.running).toBe(false);
    expect(done).toBe(1);
  });

  it('moves kept points, grows added ones in place and shrinks removed ones before dropping them', () => {
    const g = createMapGraph();
    const { sched, step } = fakeScheduler();
    const a = new GraphAnimator(g, sched);
    a.sync(
      new Map([
        ['keep', attrs({ x: 0, y: 0, color: '#111' })],
        ['gone', attrs({ x: 5, y: 5 })],
      ]),
      { duration: 0 },
    );
    a.sync(
      new Map([
        ['keep', attrs({ x: 10, y: -10, color: '#222', cluster: 'c' })],
        ['new', attrs({ x: 3, y: 3, size: 6 })],
      ]),
      { duration: 100 },
    );
    expect(g.getNodeAttributes('keep')).toMatchObject({ x: 0, y: 0, color: '#222', cluster: 'c' });
    expect(g.getNodeAttributes('new')).toMatchObject({ x: 3, y: 3, size: 0 });
    expect(g.hasNode('gone')).toBe(true);
    step(50);
    expect(g.getNodeAttribute('gone', 'size')).toBeCloseTo(4 * (1 - cubicInOut(0.5)));
    step(60);
    expect(g.hasNode('gone')).toBe(false);
    expect(g.getNodeAttributes('keep')).toMatchObject({ x: 10, y: -10 });
    expect(g.getNodeAttribute('new', 'size')).toBe(6);
  });

  it('starts an interrupting move from where the points are', () => {
    const g = createMapGraph();
    const { sched, step } = fakeScheduler();
    const a = new GraphAnimator(g, sched);
    a.sync(new Map([['p', attrs({ x: 0 })]]), { duration: 0 });
    a.sync(new Map([['p', attrs({ x: 100 })]]), { duration: 100 });
    step(50);
    const x = g.getNodeAttribute('p', 'x');
    expect(x).toBeCloseTo(50);
    a.sync(new Map([['p', attrs({ x: 0 })]]), { duration: 100 });
    expect(g.getNodeAttribute('p', 'x')).toBe(x);
    step(100);
    expect(g.getNodeAttribute('p', 'x')).toBe(0);
  });

  it('keeps a point that was on its way out when the next layout has it again', () => {
    const g = createMapGraph();
    const { sched, step } = fakeScheduler();
    const a = new GraphAnimator(g, sched);
    a.sync(new Map([['p', attrs({ size: 4 })]]), { duration: 0 });
    a.sync(new Map(), { duration: 100 });
    step(50);
    a.sync(new Map([['p', attrs({ size: 4 })]]), { duration: 100 });
    step(200);
    expect(g.getNodeAttribute('p', 'size')).toBe(4);
    a.dispose();
    expect(g.hasNode('p')).toBe(true);
  });

  it('scatters the reveal deterministically around the map centre', () => {
    const index = buildIndex(sampleMap());
    const o = revealOrigin(index);
    expect(o('i1')).toEqual(o('i1'));
    expect(o('i1')).not.toEqual(o('i2'));
    const b = index.bounds!;
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    const spread = Math.max(b.maxX - b.minX, b.maxY - b.minY) * 0.08;
    for (const id of ['i1', 'i5', 'i9']) {
      const p = o(id);
      expect(Math.hypot(p.x - cx, p.y - cy)).toBeLessThanOrEqual(spread + 1e-9);
    }
  });
});

describe('FlightTracker', () => {
  it('lands only the latest flight and tells listeners', () => {
    const f = new FlightTracker();
    let landed = 0;
    const off = f.onLand(() => landed++);
    const a = f.start();
    const b = f.start();
    f.land(a);
    expect(f.flying).toBe(true);
    expect(landed).toBe(0);
    f.land(b);
    expect(f.flying).toBe(false);
    expect(landed).toBe(1);
    // An instant jump (no id) counts as a landing too, and retires any flight in the air.
    const c = f.start();
    f.land();
    expect(landed).toBe(2);
    f.land(c);
    expect(landed).toBe(2);
    off();
    f.land();
    expect(landed).toBe(2);
  });
});

describe('constellation paging', () => {
  const page = (ids: string[], next: string | null): MapClusterItemsResponse => ({
    cluster: cluster({ id: 'press' }),
    breadcrumb: [{ id: 'press', label: 'Press', depth: 0 }],
    items: ids.map((id) => item({ id })),
    next_cursor: next,
  });

  it('follows next_cursor until the cap', () => {
    const p1 = page(['a', 'b'], 'c2');
    expect(nextClusterCursor(p1, [p1])).toBe('c2');
    expect(nextClusterCursor(page([], null), [p1])).toBeUndefined();
    const big = page(
      Array.from({ length: CONSTELLATION_MAX }, (_, i) => `i${i}`),
      'more',
    );
    expect(nextClusterCursor(big, [big])).toBeUndefined();
    expect(nextClusterCursor(p1, [p1], 2)).toBeUndefined();
  });

  it('flattens pages in order without repeats', () => {
    const data = { pages: [page(['a', 'b'], 'x'), page(['b', 'c'], null)], pageParams: [null, 'x'] };
    expect(clusterItems(data).map((i) => i.id)).toEqual(['a', 'b', 'c']);
    expect(clusterItems(undefined)).toEqual([]);
  });
});

let seq = 0;
const ev = <T extends BusEvent['type']>(type: T, payload: Extract<BusEvent, { type: T }>['payload']): BusEvent =>
  ({ seq: ++seq, ts: 0, type, payload }) as BusEvent;
const answerNode = (p: Partial<Node> = {}): Node =>
  node({ id: 50, thread_id: 77, run_id: 'run_a', role: 'assistant', kind: 'message', status: 'streaming', ...p });

function askHarness(result: MapQueryResult) {
  const hub = new EventHub();
  let view: MapView = 'all';
  const focused: string[] = [];
  let resolvePost: (r: MapQueryResult) => void = () => {};
  const posted: unknown[] = [];
  useMapUi.getState().reset();
  const session = new MapAskSession({
    subscribe: (fn) => hub.on('*', fn),
    post: (body) => {
      posted.push(body);
      return new Promise((r) => {
        resolvePost = r;
      });
    },
    ui: () => useMapUi.getState(),
    view: () => view,
    onFocus: (id) => focused.push(id),
    errorMessage: (e) => String(e),
  });
  return {
    hub,
    session,
    focused,
    posted,
    setView: (v: MapView) => {
      view = v;
    },
    respond: () => resolvePost(result),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('MapAskSession', () => {
  const result: MapQueryResult = { highlight_ids: ['p1', 'p2'], focus_cluster_id: 'press', answer_run_id: 'run_a' };

  it('highlights, focuses and streams the answer', async () => {
    const h = askHarness(result);
    const done = h.session.ask('press embargo?');
    expect(useMapUi.getState().answer?.phase).toBe('searching');
    h.respond();
    await done;
    expect(h.posted).toEqual([{ q: 'press embargo?', view: 'all' }]);
    expect(useMapUi.getState().askHighlight).toEqual(['p1', 'p2']);
    expect(h.focused).toEqual(['press']);
    h.hub.emit(ev('node.created', { node: answerNode() }));
    h.hub.emit(ev('node.delta', { node_id: 50, run_id: 'run_a', channel: 'text', delta: 'Embargo is March 3.' }));
    expect(useMapUi.getState().answer?.messages[0]?.content).toBe('Embargo is March 3.');
  });

  it('drops a question once dismissed (a view switch): no late answer, highlight or focus', async () => {
    const h = askHarness(result);
    const done = h.session.ask('press embargo?');
    // The view switches while the POST is in flight.
    h.setView('now');
    h.session.dismiss();
    expect(useMapUi.getState().answer).toBeNull();
    h.respond();
    await done;
    await flush();
    h.hub.emit(ev('node.created', { node: answerNode() }));
    h.hub.emit(ev('run.status', { run_id: 'run_a', thread_id: 77, trigger: 'worker', status: 'ok' }));
    const s = useMapUi.getState();
    expect(s.answer).toBeNull();
    expect(s.askHighlight).toEqual([]);
    expect(s.askFocus).toBeNull();
    expect(h.focused).toEqual([]);
    expect(h.session.active).toBe(false);
  });

  it('drops a late POST answer when the view changed under it, even before the dismissal', async () => {
    const h = askHarness(result);
    const done = h.session.ask('press embargo?');
    h.setView('now');
    h.respond();
    await done;
    expect(h.focused).toEqual([]);
    expect(useMapUi.getState().askHighlight).toEqual([]);
  });

  it('stops listening after the session is dismissed once the answer is streaming', async () => {
    const h = askHarness(result);
    const done = h.session.ask('q');
    h.respond();
    await done;
    h.hub.emit(ev('node.created', { node: answerNode() }));
    h.session.dismiss();
    h.hub.emit(ev('node.delta', { node_id: 50, run_id: 'run_a', channel: 'text', delta: 'late' }));
    expect(useMapUi.getState().answer).toBeNull();
  });
});

describe('item flights', () => {
  it('are consumed once, by nonce', () => {
    useMapUi.getState().reset();
    const s = useMapUi.getState();
    s.flyTo({ kind: 'item', id: 'a', x: 1, y: 2 });
    const first = useMapUi.getState().fly!;
    s.flyTo({ kind: 'item', id: 'b', x: 3, y: 4 });
    // Clearing an older request leaves the newer one alone.
    useMapUi.getState().clearFly(first.nonce);
    expect(useMapUi.getState().fly?.id).toBe('b');
    useMapUi.getState().clearFly(useMapUi.getState().fly!.nonce);
    expect(useMapUi.getState().fly).toBeNull();
  });
});
