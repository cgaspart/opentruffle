import type { MapClusterItemsResponse, MapItem, MapQueryRequest, MapResponse, MapView } from '@opentruffle/shared';
import {
  type InfiniteData,
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useMemo } from 'react';
import { api } from '../../lib/api';
import { useEvent } from '../../lib/events';
import type { Recency } from './graph';
import { buildIndex, type MapIndex } from './model';

/** Query keys of the Map (all under `['map']`, so a rebuild invalidates them together). */
export const mapKeys = {
  root: ['map'] as const,
  view: (view: MapView) => ['map', 'view', view] as const,
  cluster: (id: string) => ['map', 'cluster', id] as const,
  recency: (epoch: number, ids: number, first: string) => ['map', 'recency', epoch, ids, first] as const,
  items: (ids: readonly string[]) => ['map', 'items', [...ids].sort().join(',')] as const,
  search: (view: MapView, q: string) => ['map', 'search', view, q] as const,
};

/** Items per constellation page. Leaf clusters stop splitting at 60 items (§4.11). */
export const CONSTELLATION_LIMIT = 80;
/**
 * Most items a constellation loads (page by page, on demand). Leaves can exceed a page (the Now
 * view clusters only two levels deep; the depth cap can stop splitting early), but beyond this
 * the cards stop being readable: the rest is for search.
 */
export const CONSTELLATION_MAX = 240;
/** Recent items whose `occurred_at` is fetched to grade point sizes (`GET /map/items` batches). */
export const RECENCY_MAX = 1000;
export const RECENCY_BATCH = 200;
/** `GET /map/items` accepts at most this many ids. */
export const ITEMS_BATCH = 500;
export const SEARCH_LIMIT = 60;

const toIndex = (d: MapResponse) => buildIndex(d);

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
 * Recency for an older core (§5.3 "sized by recency"). A current core sends `occurred_at` with
 * `GET /map` (the index's `occurredAt`), and then this fetches nothing. Otherwise it takes the
 * Now view (its ids are the last 7 days; shared with the Now map's own query, so free there) and
 * then the `occurred_at` of up to `RECENCY_MAX` of those ids from `GET /map/items`. Older items
 * share the smallest size. Failures only lose the grading.
 */
export function useRecency(index: MapIndex | undefined): Recency {
  const fallback = index !== undefined && index.occurredAt === null;
  const nowQ = useQuery({
    queryKey: mapKeys.view('now'),
    queryFn: ({ signal }) => api.call('GET /map', { query: { view: 'now' }, signal }),
    enabled: fallback,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const now = fallback ? nowQ.data : undefined;
  const recentIds = useMemo(() => (now ? new Set(now.items.map((p) => p[0])) : undefined), [now]);
  const ids = useMemo(() => (now ? now.items.slice(0, RECENCY_MAX).map((p) => p[0]) : []), [now]);
  const timesQ = useQuery({
    queryKey: mapKeys.recency(now?.epoch ?? 0, ids.length, ids[0] ?? ''),
    queryFn: async ({ signal }) => {
      const batches: string[][] = [];
      for (let i = 0; i < ids.length; i += RECENCY_BATCH) batches.push(ids.slice(i, i + RECENCY_BATCH));
      const pages = await Promise.all(
        batches.map((b) => api.call('GET /map/items', { query: { ids: b.join(',') }, signal })),
      );
      const out = new Map<string, number>();
      for (const p of pages) for (const it of p.items) if (it.occurred_at !== null) out.set(it.id, it.occurred_at);
      return out;
    },
    enabled: ids.length > 0,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const occurredAt = timesQ.data;
  return useMemo(() => ({ recentIds, occurredAt }), [recentIds, occurredAt]);
}

/**
 * Items of one (leaf) cluster for the constellation, with the server's breadcrumb. Further
 * pages (`next_cursor`) load on demand, up to `CONSTELLATION_MAX` items.
 */
export function useClusterItems(id: string | null) {
  const q = useInfiniteQuery({
    queryKey: mapKeys.cluster(id ?? ''),
    queryFn: ({ pageParam, signal }) =>
      api.call('GET /map/clusters/:id/items', {
        params: { id: id! },
        query: pageParam ? { limit: CONSTELLATION_LIMIT, cursor: pageParam } : { limit: CONSTELLATION_LIMIT },
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last, pages) => nextClusterCursor(last, pages),
    enabled: id !== null,
    staleTime: 60_000,
  });
  const items = useMemo(() => clusterItems(q.data), [q.data]);
  return { ...q, items };
}

/** All loaded items of a cluster, in order, without repeats (pages can overlap after a rebuild). */
export function clusterItems(data: InfiniteData<MapClusterItemsResponse> | undefined): MapItem[] {
  if (!data) return [];
  const seen = new Set<string>();
  const out: MapItem[] = [];
  for (const page of data.pages) {
    for (const it of page.items) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      out.push(it);
    }
  }
  return out;
}

/** The cursor of the next page, or undefined once there is none or the cap is reached. */
export function nextClusterCursor(
  last: MapClusterItemsResponse,
  pages: readonly MapClusterItemsResponse[],
  max = CONSTELLATION_MAX,
): string | undefined {
  if (!last.next_cursor) return undefined;
  const loaded = pages.reduce((n, p) => n + p.items.length, 0);
  return loaded < max ? last.next_cursor : undefined;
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
