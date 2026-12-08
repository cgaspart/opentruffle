import type { MapCluster, MapItem, MapPoint, MapResponse } from '@opentruffle/shared';

export function cluster(p: Partial<MapCluster> & Pick<MapCluster, 'id'>): MapCluster {
  return {
    parent_id: null,
    depth: 0,
    label: p.id,
    size: 10,
    x: 0,
    y: 0,
    radius: 1,
    view: 'all',
    epoch: 1,
    ...p,
  };
}

export function item(p: Partial<MapItem> & Pick<MapItem, 'id'>): MapItem {
  return {
    item_type: 'document',
    item_id: p.id,
    title: p.id,
    preview: null,
    thumb_id: null,
    occurred_at: null,
    x: 0,
    y: 0,
    z: null,
    cluster_path: null,
    epoch: 1,
    ...p,
  };
}

/**
 * Two top-level clusters: "Work" (with sub-clusters "Launch" → leaf "Press", and leaf "Hiring")
 * and "Home" (a leaf). Points sit inside their clusters' circles.
 */
export function sampleMap(): MapResponse {
  const clusters: MapCluster[] = [
    cluster({ id: 'work', label: 'Work', size: 6, x: -10, y: 0, radius: 8 }),
    cluster({ id: 'launch', parent_id: 'work', depth: 1, label: 'Launch', size: 4, x: -12, y: 2, radius: 4 }),
    cluster({ id: 'press', parent_id: 'launch', depth: 2, label: 'Press', size: 4, x: -12, y: 2, radius: 2 }),
    cluster({ id: 'hiring', parent_id: 'work', depth: 1, label: 'Hiring', size: 2, x: -6, y: -3, radius: 2 }),
    cluster({ id: 'home', label: 'Home', size: 3, x: 10, y: 0, radius: 5 }),
  ];
  const items: MapPoint[] = [
    ['i1', -12, 2, 'press', 'document'],
    ['i2', -12.5, 2.4, 'press', 'image'],
    ['i3', -11.5, 1.6, 'press', 'person'],
    ['i4', -12.2, 1.8, 'press', 'context_thread'],
    ['i5', -6, -3, 'hiring', 'memory'],
    ['i6', -6.4, -3.2, 'hiring', 'person'],
    ['i7', 10, 0, 'home', 'calendar_event'],
    ['i8', 11, 1, 'home', 'image'],
    ['i9', 9, -1, 'home', 'memory'],
    ['i10', 0, 0, null, 'document'],
  ];
  return { view: 'all', epoch: 3, built_at: 1_700_000_000_000, clusters, items };
}
