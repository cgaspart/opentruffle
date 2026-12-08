import { describe, expect, it } from 'vitest';
import { buildGraph, EMPTY_DISPLAY, pointDisplay, subtreeIds } from '../../src/views/map/graph.ts';
import {
  assignColors,
  basePointSize,
  buildIndex,
  CLUSTER_PALETTE,
  clusterBox,
  clusterPath,
  crumbsFor,
  initials,
  isLeaf,
  isWithin,
  pointColor,
  pointSize,
  RECENT_MS,
  recencyWeight,
  UNCLUSTERED_COLOR,
} from '../../src/views/map/model.ts';
import { mapSearch, mapSearchFor } from '../../src/views/map/search.ts';
import { cluster, sampleMap } from './fixtures.ts';

describe('buildIndex', () => {
  const index = buildIndex(sampleMap());

  it('indexes roots and children sorted by size', () => {
    expect(index.roots.map((c) => c.id)).toEqual(['work', 'home']);
    expect(index.children.get('work')?.map((c) => c.id)).toEqual(['launch', 'hiring']);
  });

  it('maps every cluster to its top-level ancestor', () => {
    expect(index.topOf.get('press')).toBe('work');
    expect(index.topOf.get('hiring')).toBe('work');
    expect(index.topOf.get('home')).toBe('home');
  });

  it('counts points over whole subtrees', () => {
    expect(index.pointCount.get('work')).toBe(6);
    expect(index.pointCount.get('launch')).toBe(4);
    expect(index.pointCount.get('home')).toBe(3);
  });

  it('builds root-to-cluster paths for the breadcrumb', () => {
    expect(clusterPath(index, 'press').map((c) => c.label)).toEqual(['Work', 'Launch', 'Press']);
    expect(clusterPath(index, null)).toEqual([]);
    expect(clusterPath(index, 'missing')).toEqual([]);
  });

  it('knows leaves and subtree membership', () => {
    expect(isLeaf(index, 'press')).toBe(true);
    expect(isLeaf(index, 'launch')).toBe(false);
    expect(isLeaf(index, 'nope')).toBe(false);
    expect(isWithin(index, 'press', 'work')).toBe(true);
    expect(isWithin(index, 'home', 'work')).toBe(false);
    expect(isWithin(index, null, 'work')).toBe(false);
  });

  it('treats a cluster with a missing parent as a root and survives cycles', () => {
    const idx = buildIndex({
      view: 'all',
      epoch: 1,
      built_at: null,
      clusters: [
        cluster({ id: 'orphan', parent_id: 'gone', depth: 1 }),
        cluster({ id: 'a', parent_id: 'b', depth: 1 }),
        cluster({ id: 'b', parent_id: 'a', depth: 1 }),
      ],
      items: [],
    });
    expect(idx.roots.map((c) => c.id)).toContain('orphan');
    expect(clusterPath(idx, 'a').length).toBeLessThanOrEqual(2);
  });

  it('uses the cluster circle for its box', () => {
    expect(clusterBox(index, 'home')).toEqual({ minX: 5, minY: -5, maxX: 15, maxY: 5 });
    expect(clusterBox(index, 'missing')).toBeNull();
  });
});

describe('colours', () => {
  it('colours points by their top-level cluster', () => {
    const index = buildIndex(sampleMap());
    expect(pointColor(index, 'press')).toBe(pointColor(index, 'hiring'));
    expect(pointColor(index, 'press')).not.toBe(pointColor(index, 'home'));
    expect(pointColor(index, null)).toBe(UNCLUSTERED_COLOR);
  });

  it('assigns stable, distinct palette slots regardless of order', () => {
    const ids = Array.from({ length: 8 }, (_, i) => `cluster-${i}`);
    const a = assignColors(ids);
    const b = assignColors([...ids].reverse());
    expect([...a.entries()].sort()).toEqual([...b.entries()].sort());
    expect(new Set(a.values()).size).toBe(8);
    for (const c of a.values()) expect(CLUSTER_PALETTE).toContain(c);
  });

  it('reuses slots only once the palette is exhausted', () => {
    const ids = Array.from({ length: CLUSTER_PALETTE.length + 3 }, (_, i) => `c${i}`);
    const colors = assignColors(ids);
    expect(colors.size).toBe(ids.length);
    expect(new Set(colors.values()).size).toBe(CLUSTER_PALETTE.length);
  });
});

describe('sizes by recency', () => {
  const now = Date.UTC(2026, 11, 8);
  it('decays with age and levels off for old items', () => {
    expect(recencyWeight({ occurredAt: now, now })).toBe(1);
    const weekOld = recencyWeight({ occurredAt: now - RECENT_MS, now });
    expect(weekOld).toBeGreaterThan(0.3);
    expect(weekOld).toBeLessThan(0.4);
    expect(recencyWeight({ occurredAt: now - RECENT_MS * 10, now })).toBe(0);
  });

  it('falls back to Now-view membership', () => {
    expect(recencyWeight({ recent: true })).toBeGreaterThan(recencyWeight({ recent: false }));
  });

  it('scales the base size, smaller for crowded maps', () => {
    expect(basePointSize(50)).toBeGreaterThan(basePointSize(50_000));
    expect(pointSize(4, 1)).toBeCloseTo(7.6);
    expect(pointSize(4, 0)).toBe(4);
    expect(pointSize(4, 5)).toBeCloseTo(7.6);
  });
});

describe('buildGraph', () => {
  it('adds one node per finite point with colour and recency size', () => {
    const index = buildIndex(sampleMap());
    const g = buildGraph(index, { recentIds: new Set(['i7']) });
    expect(g.order).toBe(10);
    expect(g.size).toBe(0);
    const recent = g.getNodeAttributes('i7');
    const old = g.getNodeAttributes('i8');
    expect(recent.size).toBeGreaterThan(old.size);
    expect(recent.color).toBe(pointColor(index, 'home'));
    expect(g.getNodeAttributes('i1')).toMatchObject({ x: -12, y: 2, cluster: 'press', type: 'document' });
  });

  it('skips non-finite and duplicate points', () => {
    const map = sampleMap();
    map.items.push(['bad', Number.NaN, 1, null, 'memory'], ['i1', 5, 5, null, 'memory']);
    const g = buildGraph(buildIndex(map));
    expect(g.hasNode('bad')).toBe(false);
    expect(g.getNodeAttribute('i1', 'x')).toBe(-12);
  });

  it('sizes evenly in the Now view', () => {
    const map = { ...sampleMap(), view: 'now' as const };
    const g = buildGraph(buildIndex(map), { recentIds: new Set(['i7']) });
    expect(g.getNodeAttribute('i7', 'size')).toBe(g.getNodeAttribute('i8', 'size'));
  });
});

describe('pointDisplay', () => {
  const index = buildIndex(sampleMap());
  const attrs = (id: string) => buildGraph(index).getNodeAttributes(id);

  it('leaves points alone with nothing to emphasise', () => {
    expect(pointDisplay('i1', attrs('i1'), EMPTY_DISPLAY)).toEqual({});
  });

  it('highlights ask matches in the accent colour and dims the rest', () => {
    const s = { ...EMPTY_DISPLAY, highlight: new Set(['i7']), accent: '#123456' };
    const hit = pointDisplay('i7', attrs('i7'), s);
    expect(hit).toMatchObject({ color: '#123456', highlighted: true, zIndex: 3 });
    expect(hit.size).toBeGreaterThan(attrs('i7').size);
    expect(pointDisplay('i1', attrs('i1'), s).opacity).toBe(0.2);
  });

  it('dims points outside the breadcrumb focus', () => {
    const s = { ...EMPTY_DISPLAY, focus: subtreeIds(index, 'work') };
    expect(pointDisplay('i1', attrs('i1'), s)).toEqual({});
    expect(pointDisplay('i7', attrs('i7'), s).opacity).toBe(0.28);
    expect(pointDisplay('i10', attrs('i10'), s).opacity).toBe(0.28);
  });

  it('steps constellation dots back behind their cards', () => {
    const s = { ...EMPTY_DISPLAY, focus: subtreeIds(index, 'press'), constellation: 'press' };
    expect(pointDisplay('i1', attrs('i1'), s).opacity).toBe(0.14);
  });

  it('enlarges hovered and selected points', () => {
    expect(pointDisplay('i1', attrs('i1'), EMPTY_DISPLAY, true)).toMatchObject({ zIndex: 4 });
    const sel = pointDisplay('i1', attrs('i1'), { ...EMPTY_DISPLAY, selected: 'i1', highlight: new Set(['x']) });
    expect(sel.opacity).toBeUndefined();
    expect(sel.size).toBeCloseTo(attrs('i1').size * 1.7);
  });

  it('collects whole subtrees', () => {
    expect([...subtreeIds(index, 'work')].sort()).toEqual(['hiring', 'launch', 'press', 'work']);
    expect(subtreeIds(index, 'missing').size).toBe(0);
  });
});

describe('breadcrumb', () => {
  const path = [
    { id: 'a', label: 'Work' },
    { id: 'b', label: 'Launch' },
    { id: 'c', label: 'Press' },
  ];
  it('starts at All', () => {
    expect(crumbsFor([])).toEqual([{ id: null, label: 'All' }]);
    expect(crumbsFor(path)).toEqual([{ id: null, label: 'All' }, ...path]);
  });
  it('collapses the middle of long paths', () => {
    const long = [...path, { id: 'd', label: 'Coverage' }];
    expect(crumbsFor(long)).toEqual([
      { id: null, label: 'All' },
      'gap',
      { id: 'c', label: 'Press' },
      { id: 'd', label: 'Coverage' },
    ]);
  });
});

describe('search params', () => {
  it('keeps defaults out of the URL', () => {
    expect(mapSearchFor('all', null)).toEqual({});
    expect(mapSearchFor('now', 'press')).toEqual({ view: 'now', c: 'press' });
  });
  it('drops invalid values instead of failing the route', () => {
    expect(mapSearch.parse({ view: 'later', c: '' })).toEqual({ view: undefined, c: undefined });
    expect(mapSearch.parse({ view: 'now', c: 'x' })).toEqual({ view: 'now', c: 'x' });
  });
});

describe('initials', () => {
  it('takes first and last initials', () => {
    expect(initials('Marguerite Duval')).toBe('MD');
    expect(initials('Ana Sofia de Souza')).toBe('AS');
    expect(initials('Cher')).toBe('CH');
    expect(initials('  ')).toBe('?');
    expect(initials('Élodie (Studio)')).toBe('ÉS');
  });
});
