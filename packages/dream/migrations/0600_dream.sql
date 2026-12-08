-- 0600_dream.sql (Chunk 10a, §4.7): Dream orchestrator bookkeeping on top of the 0001 tables
-- `dreams`, `lessons` and `adapters`.

-- Where a lesson came from (§4.7.2 steps 1 and 4) and what it points at:
--   insight_change    → lessons.insight_change_id
--   tool_error        → source_ref = the failing tool_result node id
--   approval_rejected → source_ref = approvals.id
--   draft_edit        → source_ref = the user's edited message node id (gold for personalization)
--   correction        → source_ref = the user's correcting message node id
--   disputed_claim    → source_ref = the user's message disputing an ungrounded claim
ALTER TABLE lessons ADD COLUMN source TEXT NOT NULL DEFAULT 'insight_change'
  CHECK(source IN('insight_change','tool_error','approval_rejected','draft_edit','correction','disputed_claim'));
ALTER TABLE lessons ADD COLUMN source_ref TEXT;
-- created_at of the moment node: drives the day-hash split and the lint's "after the moment" cut.
ALTER TABLE lessons ADD COLUMN moment_at INTEGER;
-- The dream whose training run first consumed the lesson (NULL = pending; lessons carry over until
-- a night trains on them). Released again when that night aborts, fails or is skipped. A monthly
-- consolidation night re-trains lessons earlier nights consumed without taking them over: what
-- each night trained on is recorded in dream_lessons.
ALTER TABLE lessons ADD COLUMN trained_in TEXT;
ALTER TABLE lessons ADD COLUMN rejected_at INTEGER;

-- Orb palette (§4.7.5 Summary), accumulated from the parent adapter's palette.
ALTER TABLE adapters ADD COLUMN palette TEXT;

-- Why a night failed or was skipped, and whether it was a monthly consolidation run (§4.7.3).
ALTER TABLE dreams ADD COLUMN error TEXT;
ALTER TABLE dreams ADD COLUMN consolidation INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dreams ADD COLUMN created_at INTEGER;

-- Every lesson a training night exported (normal nights: the pending lessons it consumed;
-- consolidation nights: the whole capped pool, including lessons earlier nights trained on).
CREATE TABLE dream_lessons(dream_id TEXT NOT NULL, lesson_id TEXT NOT NULL, PRIMARY KEY(dream_id, lesson_id));
CREATE INDEX dream_lessons_lesson ON dream_lessons(lesson_id);

-- Orchestrator state that must survive a restart (mining cursors, idle marks, engine adapter order).
CREATE TABLE dream_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);

CREATE INDEX lessons_dream ON lessons(dream_id);
CREATE INDEX lessons_trained ON lessons(trained_in);
CREATE INDEX lessons_moment ON lessons(moment_node_id);
CREATE INDEX lessons_pending ON lessons(rejected, trained_in, created_at);
CREATE INDEX dreams_status ON dreams(status);
CREATE INDEX adapters_status ON adapters(status);
CREATE INDEX adapters_parent ON adapters(parent_id);
