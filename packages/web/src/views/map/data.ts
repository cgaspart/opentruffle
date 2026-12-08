import type { MapItem, MapQueryRequest, MapResponse, MapView } from '@opentruffle/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../lib/api';
import { useEvent } from '../../lib/events';
import { buildIndex } from './model';

/** Query keys of the Map (all under `['map']`, so a rebuild invalidates them together). */
export const mapKeys = {
  root: ['map'] as const,
  view: (view: MapView) => ['map', 'view', view] as const,
  cluster: (id: string) => ['map', 'cluster', id] as const,
  items: (ids: readonly string[]) => ['map', 'items', [...ids].sort().join(',')] as const,
  search: (view: MapView, q: string) => ['map', 'search', view, q] as const,
};

/** Items per constellation page. Leaf clusters stop splitting at 60 items (§4.11). */
export const CONSTELLATION_LIMIT = 80;
/** `GET /map/items` accepts at most this many ids. */
export const ITEMS_BATCH = 500;
export const SEARCH_LIMIT = 60;

const toIndex = (d: MapResponse) => buildIndex(d);
const toIdSet = (d: MapResponse) => new Set(d.items.map((p) => p[0]));

/** `GET /map?view=` as a ready-to-use index. */
export function useMapIndex(view: MapView) {
  return useQuery({
    queryKey: mapKeys.view(view),
    queryFn: ({ signal }) => api.call('GET /map', { query: { view }, signal }),
    select: toIndex,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
  });
}

/**
 * Ids in the Now view (last 7 days), used to size All-time points by recency: the compact point
 * array carries no timestamps. Failures only lose the sizing.
 */
export function useRecentIds(enabled: boolean) {
  return useQuery({
    queryKey: mapKeys.view('now'),
    queryFn: ({ signal }) => api.call('GET /map', { query: { view: 'now' }, signal }),
    select: toIdSet,
    staleTime: 5 * 60_000,
    enabled,
    retry: false,
  });
}

/** Items of one (leaf) cluster for the constellation, with the server's breadcrumb. */
export function useClusterItems(id: string | null) {
  return useQuery({
    queryKey: mapKeys.cluster(id ?? ''),
    queryFn: ({ signal }) =>
      api.call('GET /map/clusters/:id/items', {
        params: { id: id! },
        query: { limit: CONSTELLATION_LIMIT },
        signal,
      }),
    enabled: id !== null,
    staleTime: 60_000,
  });
}

/** Items by id (peek of a clicked point, ask matches). */
export function useMapItems(ids: readonly string[]) {
  const batch = [...new Set(ids)].slice(0, ITEMS_BATCH);
  return useQuery({
    queryKey: mapKeys.items(batch),
    queryFn: ({ signal }) => api.call('GET /map/items', { query: { ids: batch.join(',') }, signal }),
    enabled: batch.length > 0,
    staleTime: 60_000,
    select: (d) => d.items,
  });
}

/** The Map search panel (M7): matches across all items, best first. */
export function useMapSearch(q: string, view: MapView) {
  const term = q.trim();
  return useQuery({
    queryKey: mapKeys.search(view, term),
    queryFn: ({ signal }) => api.call('GET /map/search', { query: { q: term, view, limit: SEARCH_LIMIT }, signal }),
    enabled: term.length >= 2,
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    select: (d) => d.items,
  });
}

/** `POST /map/query`: highlight ids, focus cluster and the answer run. */
export function useAskMap() {
  return useMutation({
    mutationFn: (body: MapQueryRequest) => api.call('POST /map/query', { body }),
  });
}

/** Rebuilds (`map.updated`) refresh whatever the Map has loaded. */
export function useMapLiveUpdates(): void {
  const qc = useQueryClient();
  useEvent('map.updated', () => {
    void qc.invalidateQueries({ queryKey: mapKeys.root });
  });
}

/** Seeds the per-item cache from a list (search results, constellation) so peeks open instantly. */
export function primeItems(qc: ReturnType<typeof useQueryClient>, items: readonly MapItem[]): void {
  for (const it of items) {
    const key = mapKeys.items([it.id]);
    if (!qc.getQueryData(key)) qc.setQueryData(key, { items: [it] });
  }
}
