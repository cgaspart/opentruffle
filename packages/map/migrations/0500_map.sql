-- 0500_map.sql (Chunk 9, §4.11): context map state on top of 0001's map_items / map_clusters.
--
-- map_items holds one row per item on the map (both views share the projection). The 'all' view's
-- slash-joined cluster path stays in cluster_path; the 'now' view (last 7 days, clustered
-- separately) uses now_cluster_path (NULL = not in the now view).

-- Item embedding: L2-normalised mean of the item's chunk vectors (float32 BLOB, 1024-d).
ALTER TABLE map_items ADD COLUMN embedding BLOB;
-- Signature of the item's sources (title, chunk ids); an unchanged signature reuses the embedding.
ALTER TABLE map_items ADD COLUMN sig TEXT;
ALTER TABLE map_items ADD COLUMN now_cluster_path TEXT;
ALTER TABLE map_items ADD COLUMN updated_at INTEGER;

CREATE INDEX map_items_occurred ON map_items(occurred_at);
CREATE INDEX map_items_type ON map_items(item_type, item_id);

-- Chunk owners behind each item (a context thread has one per context item). Used to map
-- retrieval hits to items (Map search) and to link filed items to a project entity.
CREATE TABLE map_item_owners(
  owner_type TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  PRIMARY KEY(owner_type, owner_id, item_id)
);
CREATE INDEX map_item_owners_item ON map_item_owners(item_id);

-- Where a cluster label came from: the core model, the keyword fallback (retried on the next
-- rebuild) or a user rename (never overwritten).
ALTER TABLE map_clusters ADD COLUMN label_source TEXT NOT NULL DEFAULT 'llm'
  CHECK(label_source IN('llm','fallback','user'));
-- Slash-joined cluster ids from the top level down to this cluster.
ALTER TABLE map_clusters ADD COLUMN path TEXT;
-- Epoch in which this cluster id first appeared (stable across epochs through Hungarian matching).
ALTER TABLE map_clusters ADD COLUMN created_epoch INTEGER;

CREATE INDEX map_clusters_view ON map_clusters(view, depth);
CREATE INDEX map_clusters_parent ON map_clusters(parent_id);

-- One row per view: the current epoch and when it was built.
CREATE TABLE map_state(
  view TEXT PRIMARY KEY CHECK(view IN('all','now')),
  epoch INTEGER NOT NULL,
  built_at INTEGER NOT NULL,
  full INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  clusters INTEGER NOT NULL DEFAULT 0
);
