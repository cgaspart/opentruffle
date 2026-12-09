import type { MapItemType } from '@opentruffle/shared';
import Graph from 'graphology';
import { basePointSize, childrenOf, type MapIndex, pointColor, pointSize, recencyWeight } from './model';

/** Node attributes of the sigma graph: one node per map item, no edges. */
export interface PointAttrs {
  x: number;
  y: number;
  size: number;
  color: string;
  /** Leaf cluster id (or null when unclustered). */
  cluster: string | null;
  type: MapItemType;
}

export type MapGraph = Graph<PointAttrs>;

/**
 * Recency from an older core, whose `GET /map` sends no `occurred_at`: assembled from the Now
 * view (which items are from the last 7 days) and, for as many of those as `useRecency` fetches,
 * their `occurred_at` from `GET /map/items`. Unused when the index has its own `occurredAt`.
 */
export interface Recency {
  /** Ids in the Now view (the last 7 days). */
  recentIds?: ReadonlySet<string> | undefined;
  /** `occurred_at` of recent items, where known. */
  occurredAt?: ReadonlyMap<string, number> | undefined;
}

export interface GraphOptions extends Recency {
  now?: number;
}

export function createMapGraph(): MapGraph {
  return new Graph<PointAttrs>({ type: 'undirected', multi: false, allowSelfLoops: false });
}

/**
 * Recency weight of one point: graded by `occurred_at` when known (from the map itself, else
 * from the fallback lookups); points the map gives no timestamp get the neutral weight. With
 * an older core and no timestamp, the All view grades two steps by Now-view membership; in the
 * Now view membership says nothing (everything is recent), so those get the neutral weight.
 */
export function pointWeight(index: MapIndex, id: string, o: GraphOptions): number {
  const now = o.now ?? Date.now();
  if (index.occurredAt) {
    const own = index.occurredAt.get(id);
    return own === undefined ? 0 : recencyWeight({ occurredAt: own, now });
  }
  const at = o.occurredAt?.get(id);
  if (at !== undefined) return recencyWeight({ occurredAt: at, now });
  if (index.view === 'now') return 0;
  return recencyWeight({ recent: o.recentIds?.has(id) ?? false });
}

/** Target attributes of every point: coloured by top-level cluster and sized by recency. */
export function pointTargets(index: MapIndex, o: GraphOptions = {}): Map<string, PointAttrs> {
  const out = new Map<string, PointAttrs>();
  const base = basePointSize(index.points.length);
  const now = o.now ?? Date.now();
  for (const [id, x, y, cluster, type] of index.points) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || out.has(id)) continue;
    out.set(id, {
      x,
      y,
      size: pointSize(base, pointWeight(index, id, { ...o, now })),
      color: pointColor(index, cluster),
      cluster,
      type,
    });
  }
  return out;
}

/** Builds a graph already at its targets (no animation). */
export function buildGraph(index: MapIndex, o: GraphOptions = {}): MapGraph {
  const graph = createMapGraph();
  for (const [id, attrs] of pointTargets(index, o)) graph.addNode(id, attrs);
  return graph;
}

/** Sigma's bounding box for the map: fixed to the final layout so animations never rescale it. */
export function graphBBox(index: MapIndex): { x: [number, number]; y: [number, number] } | null {
  const b = index.bounds;
  return b ? { x: [b.minX, b.maxX], y: [b.minY, b.maxY] } : null;
}

/** Every cluster id in the subtree under `id` (inclusive). */
export function subtreeIds(index: MapIndex, id: string): Set<string> {
  const out = new Set<string>();
  const stack = [id];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (out.has(cur) || !index.clusters.has(cur)) continue;
    out.add(cur);
    for (const c of childrenOf(index, cur)) stack.push(c.id);
  }
  return out;
}

/** What the canvas emphasises right now (fed to sigma's node reducer). */
export interface DisplayState {
  /** Clusters under the breadcrumb focus (null at "All"). */
  focus: ReadonlySet<string> | null;
  /** The leaf cluster whose items are shown as cards (its dots step back). */
  constellation: string | null;
  /** Ask or search matches. */
  highlight: ReadonlySet<string>;
  selected: string | null;
  accent: string;
}

export interface PointDisplay {
  color?: string;
  size?: number;
  opacity?: number;
  zIndex?: number;
  highlighted?: boolean;
}

export const EMPTY_DISPLAY: DisplayState = {
  focus: null,
  constellation: null,
  highlight: new Set(),
  selected: null,
  accent: '#5546cc',
};

/** Pure node reducer: how one point is drawn given the display state (and sigma's hover state). */
export function pointDisplay(id: string, a: PointAttrs, s: DisplayState, hovered = false): PointDisplay {
  const out: PointDisplay = {};
  let size = a.size;
  let opacity = 1;
  let zIndex = 0;
  // The item cards stand in for these dots, and carry the highlight and selection marks: a dot
  // enlarged behind them (dots are big this far in) only shows as a blob poking out from under a
  // card.
  const underCards = s.constellation !== null && a.cluster === s.constellation;

  if (s.highlight.size > 0) {
    if (s.highlight.has(id)) {
      out.color = s.accent;
      if (!underCards) {
        out.highlighted = true;
        size *= 1.9;
        zIndex = 3;
      }
    } else {
      opacity = 0.2;
    }
  } else if (s.focus && !(a.cluster !== null && s.focus.has(a.cluster))) {
    opacity = 0.28;
  }

  if (underCards) opacity = Math.min(opacity, 0.14);

  if (hovered || (id === s.selected && !underCards)) {
    size *= 1.7;
    opacity = 1;
    zIndex = 4;
  }

  if (size !== a.size) out.size = size;
  if (opacity !== 1) out.opacity = opacity;
  if (zIndex !== 0) out.zIndex = zIndex;
  return out;
}
