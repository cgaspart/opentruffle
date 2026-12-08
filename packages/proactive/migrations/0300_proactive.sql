-- Proactive tables (Chunk 4, migration range 0300–0399): ingest/triage bookkeeping, card
-- curation indexes, the scheduler's run history and a small key/value store.

-- Key/value bookkeeping: system automation schedule ids, automation threads, meeting-prep and
-- onboarding-research progress, curation observation cursors.
CREATE TABLE proactive_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);

-- Triage output (§4.8 `{id, label, why, urgency}`) and retry bookkeeping. `content_hash` lets a
-- re-submitted item with unchanged content be a no-op.
ALTER TABLE context_items ADD COLUMN triage_why TEXT;
ALTER TABLE context_items ADD COLUMN triage_urgency TEXT
  CHECK(triage_urgency IS NULL OR triage_urgency IN('low','normal','high','urgent'));
ALTER TABLE context_items ADD COLUMN triage_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE context_items ADD COLUMN content_hash TEXT;
CREATE INDEX context_items_triage ON context_items(triage, ingested_at);
CREATE INDEX context_items_connection ON context_items(connection_id, ingested_at);
-- Dedupe lookups for items without a connection (UNIQUE treats NULL connection ids as distinct).
CREATE INDEX context_items_external ON context_items(app_id, external_id);
-- Time-bounded content dedupe of items without an external id.
CREATE INDEX context_items_hash ON context_items(app_id, content_hash, ingested_at);

-- Urgency of the card's subject (triage urgency of its source items, or set by the producer);
-- feeds the curation score's urgency term (§4.8).
ALTER TABLE cards ADD COLUMN urgency TEXT CHECK(urgency IS NULL OR urgency IN('low','normal','high','urgent'));
CREATE INDEX cards_state_score ON cards(state, score DESC);
CREATE INDEX cards_app_kind ON cards(app_id, kind, created_at);

CREATE INDEX schedules_owner ON schedules(owner, created_at);

-- One row per schedule firing (timer, catch-up or "run now"), for the Schedules screen and
-- for recovering runs interrupted by a restart.
CREATE TABLE schedule_runs(id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK(trigger IN('timer','manual')),
  status TEXT NOT NULL CHECK(status IN('ok','error','skipped_gate','skipped_window','coalesced','running')),
  coalesced INTEGER NOT NULL DEFAULT 0,
  run_id TEXT, job_id TEXT, error TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER);
CREATE INDEX schedule_runs_schedule ON schedule_runs(schedule_id, started_at);
