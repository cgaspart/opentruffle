-- Agent runtime tables (Chunk 2, migration range 0100–0199).

-- Exact `tools` arrays sent to the engine, by sha256 of their canonical JSON
-- (RunStepManifest.toolset_hash), so AgentApi.reconstructPrompt can recover them.
CREATE TABLE toolsets(hash TEXT PRIMARY KEY, body TEXT NOT NULL, created_at INTEGER NOT NULL);

-- Per-thread agent bookkeeping.
CREATE TABLE agent_thread_state(thread_id INTEGER PRIMARY KEY,
  -- soft reset boundary (POST /threads/:id/reset): the active context starts after this node
  reset_node_id INTEGER,
  -- qualified app tools inlined into this thread's toolset (§4.2: top 8 by recent usage,
  -- chosen at thread creation and refreshed only at compaction boundaries)
  inlined_tools TEXT NOT NULL DEFAULT '[]',
  -- llama-server slot save to restore before the next run (written after compaction, §4.5)
  slot_restore TEXT,
  -- bus seq up to which the bulletin digest has been reported (§4.4 item 7)
  digest_seq INTEGER,
  updated_at INTEGER NOT NULL);

-- Fence-lost runs are retried once; the retry points back at the lost run.
CREATE TABLE run_retries(run_id TEXT PRIMARY KEY, retry_of TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);

-- Decision note supplied with POST /approvals/:id (returned to the model on reject).
ALTER TABLE approvals ADD COLUMN note TEXT;

-- Text extracted from PDF/DOCX/TXT attachments at upload (C11), so context assembly stays cheap
-- and deterministic.
CREATE TABLE attachment_text(attachment_id TEXT PRIMARY KEY, text TEXT NOT NULL, pages INTEGER,
  truncated INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);

CREATE INDEX runs_thread ON runs(thread_id, status);
CREATE INDEX approvals_run ON approvals(run_id, state);
CREATE INDEX nodes_pending ON nodes(thread_id, status) WHERE status = 'pending';
-- Nodes delivered after they were stored (steer/queue messages sent while a run was busy) are
-- ordered by `data.injected_after` instead of their id when context is assembled.
CREATE INDEX nodes_injected ON nodes(thread_id, json_extract(data, '$.injected_after'))
  WHERE json_extract(data, '$.injected_after') IS NOT NULL;

-- Convo search (C13, GET /search): user and assistant messages.
CREATE VIRTUAL TABLE nodes_fts USING fts5(content, tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER nodes_fts_ai AFTER INSERT ON nodes
  WHEN new.kind = 'message' AND new.role IN ('user', 'assistant') BEGIN
  INSERT INTO nodes_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER nodes_fts_ad AFTER DELETE ON nodes
  WHEN old.kind = 'message' AND old.role IN ('user', 'assistant') BEGIN
  DELETE FROM nodes_fts WHERE rowid = old.id;
END;
CREATE TRIGGER nodes_fts_au AFTER UPDATE OF content ON nodes
  WHEN new.kind = 'message' AND new.role IN ('user', 'assistant') BEGIN
  DELETE FROM nodes_fts WHERE rowid = old.id;
  INSERT INTO nodes_fts(rowid, content) VALUES (new.id, new.content);
END;
INSERT INTO nodes_fts(rowid, content)
  SELECT id, content FROM nodes WHERE kind = 'message' AND role IN ('user', 'assistant');
