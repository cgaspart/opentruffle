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

export interface GraphOptions {
  /** Ids of items in the Now view (recent), used to size points by recency. */
  recentIds?: ReadonlySet<string> | undefined;
}

/** Builds the graph sigma renders: points coloured by top-level cluster and sized by recency. */
export function buildGraph(index: MapIndex, o: GraphOptions = {}): MapGraph {
  const graph = new Graph<PointAttrs>({ type: 'undirected', multi: false, allowSelfLoops: false });
  const base = basePointSize(index.points.length);
  // In the Now view everything is recent, so membership says nothing: size evenly.
  const recent = index.view === 'now' ? undefined : o.recentIds;
  for (const [id, x, y, cluster, type] of index.points) {
    if (!Number.isFinite(x) || !Number.isFinite(y) || graph.hasNode(id)) continue;
    const weight = recencyWeight({ recent: recent?.has(id) ?? false });
    graph.addNode(id, {
      x,
      y,
      size: pointSize(base, weight),
      color: pointColor(index, cluster),
      cluster,
      type,
    });
  }
  return graph;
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

  if (s.highlight.size > 0) {
    if (s.highlight.has(id)) {
      out.color = s.accent;
      out.highlighted = true;
      size *= 1.9;
      zIndex = 3;
    } else {
      opacity = 0.2;
    }
  } else if (s.focus && !(a.cluster !== null && s.focus.has(a.cluster))) {
    opacity = 0.28;
  }

  if (s.constellation !== null && a.cluster === s.constellation && !s.highlight.has(id)) {
    // The item cards stand in for these dots.
    opacity = Math.min(opacity, 0.14);
  }

  if (hovered || id === s.selected) {
    size *= 1.7;
    opacity = 1;
    zIndex = 4;
  }

  if (size !== a.size) out.size = size;
  if (opacity !== 1) out.opacity = opacity;
  if (zIndex !== 0) out.zIndex = zIndex;
  return out;
}
