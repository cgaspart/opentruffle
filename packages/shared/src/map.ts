import { z } from 'zod';
import { Id, Timestamp } from './common.js';

// ---------------------------------------------------------------------------
// Context map (§1.3, §3.3 map_items/map_clusters, §4.11)
// ---------------------------------------------------------------------------

export const MapView = z.enum(['all', 'now']);
export type MapView = z.infer<typeof MapView>;

export const MapItemType = z.enum([
  'document',
  'attachment',
  'image',
  'context_thread',
  'memory',
  'person',
  'project',
  'entity',
  'calendar_event',
  'conversation',
]);
export type MapItemType = z.infer<typeof MapItemType>;

export const MapItem = z.object({
  id: Id,
  item_type: MapItemType,
  /** Id in the owning table (attachments.id, memories.id, entities.id, context thread key...). */
  item_id: z.string(),
  title: z.string(),
  preview: z.string().nullable(),
  thumb_id: z.string().nullable(),
  occurred_at: Timestamp.nullable(),
  x: z.number().nullable(),
  y: z.number().nullable(),
  /** Depth for the leaf constellation parallax. */
  z: z.number().nullable(),
  /** Slash-joined cluster ids from root to leaf. */
  cluster_path: z.string().nullable(),
  epoch: z.number().int(),
});
export type MapItem = z.infer<typeof MapItem>;

export const MapCluster = z.object({
  id: Id,
  parent_id: Id.nullable(),
  depth: z.number().int().min(0).max(3),
  label: z.string(),
  size: z.number().int(),
  x: z.number(),
  y: z.number(),
  radius: z.number(),
  view: MapView,
  epoch: z.number().int(),
});
export type MapCluster = z.infer<typeof MapCluster>;

/** Compact item tuple: [id, x, y, leaf cluster id, type]. */
export const MapPoint = z.tuple([z.string(), z.number(), z.number(), z.string().nullable(), MapItemType]);
export type MapPoint = z.infer<typeof MapPoint>;

export const MapQuery = z.object({ view: MapView.default('all'), epoch: z.coerce.number().int().optional() });
export type MapQuery = z.input<typeof MapQuery>;

export const MapResponse = z.object({
  view: MapView,
  epoch: z.number().int(),
  built_at: Timestamp.nullable(),
  clusters: z.array(MapCluster),
  items: z.array(MapPoint),
  /**
   * `occurred_at` of each point, index-aligned with `items` (null when the item has none), so the
   * Map can size every point by recency (§5.3) without fetching items. A parallel array rather
   * than a sixth tuple element keeps older clients, which parse the five-element tuple strictly,
   * working. Absent from older cores: clients then fall back to Now-view membership.
   */
  occurred_at: z.array(Timestamp.nullable()).optional(),
});
export type MapResponse = z.infer<typeof MapResponse>;

export const MapClusterItemsResponse = z.object({
  cluster: MapCluster,
  breadcrumb: z.array(MapCluster.pick({ id: true, label: true, depth: true })),
  items: z.array(MapItem),
  next_cursor: z.string().nullable(),
});
export type MapClusterItemsResponse = z.infer<typeof MapClusterItemsResponse>;

export const MapQueryRequest = z.object({ q: z.string().min(1), view: MapView.optional() });
export type MapQueryRequest = z.infer<typeof MapQueryRequest>;

export const MapQueryResult = z.object({
  highlight_ids: z.array(Id),
  focus_cluster_id: Id.nullable(),
  /** Agent run producing the cited answer (stream via SSE / GET /runs/:id/events). */
  answer_run_id: Id.nullable(),
});
export type MapQueryResult = z.infer<typeof MapQueryResult>;

/** `GET /map/search?q=&view=`: the Map search panel — matches across all items (M7), best first. */
export const MapSearchQuery = z.object({
  q: z.string().min(1),
  view: MapView.default('all'),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type MapSearchQuery = z.input<typeof MapSearchQuery>;
export const MapItemsResponse = z.object({ items: z.array(MapItem) });
export type MapItemsResponse = z.infer<typeof MapItemsResponse>;

/** `GET /map/items?ids=a,b,c`: fetch items by id (e.g. MapQueryResult.highlight_ids); unknown ids are skipped. */
export const MapItemsQuery = z.object({
  ids: z
    .string()
    .min(1)
    .transform((s) => s.split(',').filter(Boolean))
    .pipe(z.array(Id).min(1).max(500)),
});
export type MapItemsQuery = z.input<typeof MapItemsQuery>;

export const MapProjectRequest = z.object({ name: z.string().min(1), query: z.string().min(1) });
export type MapProjectRequest = z.infer<typeof MapProjectRequest>;

/** `project_create`: gathers items semantically, asks confirmation, links them to a project entity (M8). */
export const MapProjectResult = z.object({
  entity_id: Id,
  candidate_item_ids: z.array(Id),
  /** Approval/confirmation card id when confirmation is pending. */
  card_id: Id.nullable(),
  filed: z.number().int(),
});
export type MapProjectResult = z.infer<typeof MapProjectResult>;

/** Cluster label LLM output (§4.11 Labels). */
export const ClusterLabelOutput = z.object({ label: z.string().max(60) });
export type ClusterLabelOutput = z.infer<typeof ClusterLabelOutput>;
