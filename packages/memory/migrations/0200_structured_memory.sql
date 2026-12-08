-- 0200_structured_memory.sql (Chunk 3, §4.6): typed bi-temporal memory, trust, canonical entity
-- aliases and the indexes used by the 4-way TEMPR recall pipeline.
--
-- Valid time:       valid_from / valid_to (valid_to IS NULL = currently true).
-- Transaction time: created_at / retired_at (when the box learned or retracted a row).
-- ADD-only updates close the old row (valid_to, retired_at, superseded_by) and insert a new one.

ALTER TABLE memories ADD COLUMN kind TEXT NOT NULL DEFAULT 'fact'
  CHECK(kind IN('fact','episode','preference','decision'));
ALTER TABLE memories ADD COLUMN valid_from INTEGER;
ALTER TABLE memories ADD COLUMN valid_to INTEGER;
ALTER TABLE memories ADD COLUMN confidence REAL NOT NULL DEFAULT 0.85;
ALTER TABLE memories ADD COLUMN trust TEXT NOT NULL DEFAULT 'agent'
  CHECK(trust IN('user','agent','external'));

ALTER TABLE profile_entries ADD COLUMN valid_from INTEGER;
ALTER TABLE profile_entries ADD COLUMN valid_to INTEGER;
ALTER TABLE profile_entries ADD COLUMN superseded_by TEXT;
ALTER TABLE profile_entries ADD COLUMN trust TEXT NOT NULL DEFAULT 'user'
  CHECK(trust IN('user','agent','external'));
-- Why a profile row was closed ('superseded' | 'corrected' | 'retired' | 'review: ...'); memories
-- already carry retire_reason. Corrected rows are retracted and never served as historical truth.
ALTER TABLE profile_entries ADD COLUMN retire_reason TEXT;

-- Canonical entity aliases: alias_norm is lowercased, diacritic-folded and whitespace-collapsed
-- (entities.ts normalizeAlias). Rows for pre-existing entities are created at startup.
CREATE TABLE entity_aliases(alias_norm TEXT NOT NULL, entity_id TEXT NOT NULL,
  PRIMARY KEY(alias_norm, entity_id));
CREATE INDEX entity_aliases_entity ON entity_aliases(entity_id);

-- Canonical-name embeddings for same-kind entity resolution (cosine > 0.88), compared with
-- sqlite-vec's vec_distance_cosine over float32 blobs.
CREATE TABLE entity_embeddings(entity_id TEXT PRIMARY KEY, embedding BLOB NOT NULL, updated_at INTEGER NOT NULL);

-- Reflection cursors, weekly-review bookkeeping and other memory-owned state.
CREATE TABLE memory_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);

CREATE INDEX memories_validity ON memories(valid_to, retired_at, kind);
CREATE INDEX memories_superseded ON memories(superseded_by);
CREATE INDEX memories_updated ON memories(updated_at);
CREATE INDEX profile_entries_key ON profile_entries(key, retired_at);
CREATE INDEX entity_links_target ON entity_links(target_type, target_id);
CREATE INDEX entities_kind ON entities(kind, name);
CREATE INDEX insights_scope ON insights(scope, retired_at);
CREATE INDEX insight_changes_insight ON insight_changes(insight_id, created_at);
CREATE INDEX insight_changes_created ON insight_changes(created_at);
CREATE INDEX chunks_pending ON chunks(embedded, id);
CREATE INDEX chunks_occurred ON chunks(occurred_at);

-- Backfill: rows recorded before this migration were valid from when they were recorded.
UPDATE memories SET valid_from = created_at WHERE valid_from IS NULL;
UPDATE profile_entries SET valid_from = created_at WHERE valid_from IS NULL;
