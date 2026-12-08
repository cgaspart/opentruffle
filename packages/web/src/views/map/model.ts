import type { MapCluster, MapItemType, MapPoint, MapResponse, MapView } from '@opentruffle/shared';

/**
 * The Map's client-side model (§4.11, §5.3): an index over the clusters and points of one view,
 * used by the canvas (colours, sizes, dimming), the label overlay, the breadcrumb and the camera.
 * Everything here is pure so it can be tested without a browser.
 */

/** Points coloured by top-level cluster. Mid-tone hues that read on the light and dark canvas. */
export const CLUSTER_PALETTE = [
  '#7c6cf0', // violet
  '#ef7a96', // rose
  '#f29a5e', // peach
  '#3ea7a0', // teal
  '#d8a133', // amber
  '#5b8def', // blue
  '#b562d8', // orchid
  '#5daf6b', // green
  '#e3637b', // coral
  '#4fb6d8', // sky
  '#a78a5e', // sand
  '#8c7fc0', // lavender
] as const;

/** Colour of points that belong to no cluster (not yet clustered, or orphaned). */
export const UNCLUSTERED_COLOR = '#9a94ad';

/** A breadcrumb/cluster path never runs deeper than this (spec: depth ≤ 3; guards bad data). */
const MAX_PATH = 8;

export interface MapIndex {
  view: MapView;
  epoch: number;
  builtAt: number | null;
  clusters: ReadonlyMap<string, MapCluster>;
  /** Child clusters by parent id; roots are under `null`. Sorted by size (desc), then id. */
  children: ReadonlyMap<string | null, readonly MapCluster[]>;
  roots: readonly MapCluster[];
  points: readonly MapPoint[];
  /**
   * `occurred_at` of the points that have one, from `MapResponse.occurred_at`; null when the core
   * did not send it (older cores), and recency then comes from `useRecency`.
   */
  occurredAt: ReadonlyMap<string, number> | null;
  /** Top-level ancestor of every cluster. */
  topOf: ReadonlyMap<string, string>;
  /** Palette colour of every top-level cluster. */
  colorOf: ReadonlyMap<string, string>;
  /** Number of points under each cluster (its whole subtree). */
  pointCount: ReadonlyMap<string, number>;
  /** Extent of the finite points (null when there are none). */
  bounds: Box | null;
}

const bySizeThenId = (a: MapCluster, b: MapCluster) => b.size - a.size || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** FNV-1a: a small stable string hash for palette slots. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Palette colours for the top-level clusters. A cluster keeps its colour across epochs (its id is
 * stable, §4.11 Hungarian matching): the slot comes from a hash of the id, and collisions move to
 * the next free slot, visiting ids in sorted order so the result is deterministic.
 */
export function assignColors(rootIds: readonly string[], palette: readonly string[] = CLUSTER_PALETTE) {
  const out = new Map<string, string>();
  const taken = new Set<number>();
  for (const id of [...rootIds].sort()) {
    let slot = hashString(id) % palette.length;
    if (taken.size < palette.length) {
      while (taken.has(slot)) slot = (slot + 1) % palette.length;
    }
    taken.add(slot);
    out.set(id, palette[slot]!);
  }
  return out;
}

export function buildIndex(map: MapResponse): MapIndex {
  const clusters = new Map<string, MapCluster>();
  for (const c of map.clusters) clusters.set(c.id, c);

  const children = new Map<string | null, MapCluster[]>();
  for (const c of clusters.values()) {
    // A parent missing from the payload makes the cluster a root rather than dropping it.
    const parent = c.parent_id !== null && clusters.has(c.parent_id) ? c.parent_id : null;
    let list = children.get(parent);
    if (!list) {
      list = [];
      children.set(parent, list);
    }
    list.push(c);
  }
  for (const list of children.values()) list.sort(bySizeThenId);
  const roots = children.get(null) ?? [];

  const topOf = new Map<string, string>();
  for (const c of clusters.values()) {
    const path = pathIn(clusters, c.id);
    topOf.set(c.id, path[0]?.id ?? c.id);
  }

  const pointCount = new Map<string, number>();
  const leafCount = new Map<string, number>();
  for (const p of map.items) {
    const leaf = p[3];
    if (leaf !== null) leafCount.set(leaf, (leafCount.get(leaf) ?? 0) + 1);
  }
  for (const [leaf, n] of leafCount) {
    for (const c of pathIn(clusters, leaf)) pointCount.set(c.id, (pointCount.get(c.id) ?? 0) + n);
  }

  let occurredAt: Map<string, number> | null = null;
  if (map.occurred_at && map.occurred_at.length === map.items.length) {
    occurredAt = new Map();
    map.items.forEach((p, i) => {
      const at = map.occurred_at![i];
      if (typeof at === 'number' && Number.isFinite(at)) occurredAt!.set(p[0], at);
    });
  }

  return {
    view: map.view,
    epoch: map.epoch,
    builtAt: map.built_at,
    clusters,
    children,
    roots,
    points: map.items,
    occurredAt,
    topOf,
    colorOf: assignColors(roots.map((r) => r.id)),
    pointCount,
    bounds: pointsBox(map.items.filter((p) => Number.isFinite(p[1]) && Number.isFinite(p[2]))),
  };
}

/** Root → cluster chain (inclusive). Unknown ids give `[]`; cycles and bad parents are cut. */
function pathIn(clusters: ReadonlyMap<string, MapCluster>, id: string): MapCluster[] {
  const out: MapCluster[] = [];
  const seen = new Set<string>();
  let cur = clusters.get(id);
  while (cur && !seen.has(cur.id) && out.length < MAX_PATH) {
    seen.add(cur.id);
    out.unshift(cur);
    cur = cur.parent_id !== null ? clusters.get(cur.parent_id) : undefined;
  }
  return out;
}

export function clusterPath(index: MapIndex, id: string | null | undefined): MapCluster[] {
  return id ? pathIn(index.clusters, id) : [];
}

export function childrenOf(index: MapIndex, id: string | null): readonly MapCluster[] {
  return index.children.get(id) ?? [];
}

/** A cluster with no sub-clusters: zooming into it shows the constellation of its items. */
export function isLeaf(index: MapIndex, id: string): boolean {
  return index.clusters.has(id) && childrenOf(index, id).length === 0;
}

/** True when `id` is `ancestor` or sits below it. */
export function isWithin(index: MapIndex, id: string | null, ancestor: string): boolean {
  if (id === null) return false;
  return pathIn(index.clusters, id).some((c) => c.id === ancestor);
}

/** Colour of a point by its leaf cluster's top-level ancestor. */
export function pointColor(index: MapIndex, leaf: string | null): string {
  if (leaf === null) return UNCLUSTERED_COLOR;
  const top = index.topOf.get(leaf);
  return (top && index.colorOf.get(top)) || UNCLUSTERED_COLOR;
}

/** Colour of a cluster (for its label dot): its top-level ancestor's colour. */
export function clusterColor(index: MapIndex, id: string): string {
  const top = index.topOf.get(id);
  return (top && index.colorOf.get(top)) || UNCLUSTERED_COLOR;
}

/** Bounding box in graph coordinates. */
export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** A framed cluster is never smaller than this share of the whole map's extent. */
export const MIN_FOCUS_SHARE = 0.015;

/**
 * The circle the camera frames for a cluster. A cluster with no usable radius (a singleton leaf,
 * or bad data) falls back to its points' extent, and every circle gets a floor relative to the
 * map's size so the camera never dives to its minimum zoom.
 */
export function focusCircle(index: MapIndex, id: string): Circle | null {
  let cache = circleCache.get(index);
  if (!cache) {
    cache = new Map();
    circleCache.set(index, cache);
  }
  if (cache.has(id)) return cache.get(id) ?? null;
  const out = computeFocusCircle(index, id);
  cache.set(id, out);
  return out;
}

export interface Circle {
  x: number;
  y: number;
  radius: number;
}

const circleCache = new WeakMap<MapIndex, Map<string, Circle | null>>();

function computeFocusCircle(index: MapIndex, id: string): Circle | null {
  const c = index.clusters.get(id);
  if (!c) return null;
  let { x, y } = c;
  let radius = c.radius;
  if (!(radius > 0) || !Number.isFinite(radius)) {
    const box = pointsBox(index.points.filter((p) => isWithin(index, p[3], id)));
    radius = 0;
    if (box) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        x = (box.minX + box.maxX) / 2;
        y = (box.minY + box.maxY) / 2;
      }
      radius = Math.max(Math.abs(box.maxX - x), Math.abs(x - box.minX), Math.abs(box.maxY - y), Math.abs(y - box.minY));
    }
  }
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const all = index.bounds;
  const extent = all ? Math.max(all.maxX - all.minX, all.maxY - all.minY) : 0;
  const floor = extent > 0 ? extent * MIN_FOCUS_SHARE : 1;
  return { x, y, radius: Math.max(radius, floor) };
}

const subtreeCache = new WeakMap<MapIndex, Map<string, MapPoint[]>>();

/** The points under a cluster (its whole subtree), with finite coordinates. Cached per index. */
export function subtreePoints(index: MapIndex, id: string): readonly MapPoint[] {
  let cache = subtreeCache.get(index);
  if (!cache) {
    cache = new Map();
    for (const p of index.points) {
      if (p[3] === null || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) continue;
      for (const c of pathIn(index.clusters, p[3])) {
        const list = cache.get(c.id);
        if (list) list.push(p);
        else cache.set(c.id, [p]);
      }
    }
    subtreeCache.set(index, cache);
  }
  return cache.get(id) ?? [];
}

export function pointsBox(points: readonly MapPoint[]): Box | null {
  if (points.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    minX = Math.min(minX, p[1]);
    maxX = Math.max(maxX, p[1]);
    minY = Math.min(minY, p[2]);
    maxY = Math.max(maxY, p[2]);
  }
  return { minX, minY, maxX, maxY };
}

// ---------------------------------------------------------------------------
// Cluster labels
// ---------------------------------------------------------------------------

/** How many levels below the focus get labels (deeper ones fade in as they are zoomed into). */
export const LABEL_LEVELS = 2;

/** Clusters that may carry a label for the current focus: its subtree, `LABEL_LEVELS` deep. */
export function labelCandidates(index: MapIndex, focusId: string | null): MapCluster[] {
  const focus = focusId ? index.clusters.get(focusId) : undefined;
  const baseDepth = focus ? focus.depth : -1;
  const out: MapCluster[] = [];
  let level: readonly MapCluster[] = focus ? childrenOf(index, focus.id) : index.roots;
  for (let d = 0; d < LABEL_LEVELS && level.length > 0; d++) {
    const next: MapCluster[] = [];
    for (const c of level) {
      if (c.depth <= baseDepth) continue;
      out.push(c);
      next.push(...childrenOf(index, c.id));
    }
    level = next;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Breadcrumb
// ---------------------------------------------------------------------------

/** Middle crumbs collapse into "…" past this many after "All". */
export const MAX_CRUMBS = 3;

export interface Crumb {
  id: string | null;
  label: string;
}

/** "All › Project › Campaign": the root crumb plus the focus path, collapsing the middle. */
export function crumbsFor(path: readonly Pick<MapCluster, 'id' | 'label'>[], max = MAX_CRUMBS): (Crumb | 'gap')[] {
  const all: Crumb[] = [{ id: null, label: 'All' }, ...path.map((c) => ({ id: c.id, label: c.label }))];
  if (all.length <= max + 1) return all;
  return [all[0]!, 'gap', ...all.slice(all.length - max + 1)];
}

// ---------------------------------------------------------------------------
// Point sizes ("sized by recency")
// ---------------------------------------------------------------------------

/** Items from the last 7 days count as recent (the same window as the Now view, §4.11). */
export const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** Base point radius (screen px at the default zoom), smaller for crowded maps. */
export function basePointSize(count: number): number {
  if (count <= 200) return 5;
  if (count <= 2000) return 4;
  if (count <= 10_000) return 3;
  return 2.2;
}

/**
 * Recency weight in [0, 1]: 1 for something from just now, decaying over the Now window and
 * levelling off for older items. `recent` is the fallback when only Now-view membership is known
 * (an older core whose `GET /map` sends no `occurred_at`).
 */
export function recencyWeight(o: { occurredAt?: number | null; recent?: boolean; now?: number }): number {
  if (o.occurredAt !== undefined && o.occurredAt !== null) {
    const age = Math.max(0, (o.now ?? Date.now()) - o.occurredAt);
    if (age >= RECENT_MS * 4) return 0;
    return Math.exp(-age / RECENT_MS);
  }
  return o.recent ? 0.75 : 0;
}

export function pointSize(base: number, weight: number): number {
  return base * (1 + 0.9 * Math.min(1, Math.max(0, weight)));
}

// ---------------------------------------------------------------------------
// Item kinds
// ---------------------------------------------------------------------------

export const ITEM_TYPE_LABEL: Record<MapItemType, string> = {
  document: 'Document',
  attachment: 'File',
  image: 'Image',
  context_thread: 'Thread',
  memory: 'Memory',
  person: 'Person',
  project: 'Project',
  entity: 'Entity',
  calendar_event: 'Event',
  conversation: 'Conversation',
  moodboard: 'Mood board',
  table: 'Table',
  video: 'Video',
};

/** Initials for a person card ("Marguerite Duval" → "MD"). */
export function initials(name: string): string {
  const words = name
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '?';
  const first = words[0]!;
  if (words.length === 1) return first.slice(0, 2).toUpperCase();
  return `${first[0]}${words[words.length - 1]![0]}`.toUpperCase();
}
