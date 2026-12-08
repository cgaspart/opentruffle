-- One-off long-context jobs (§1.4 L4: 131K per slot, 1M native for one-off long jobs).
-- A job reads material too large for a conversation slot (attachments, a thread's history) in
-- one request, with the core engine restarted at the model's native 1M context when needed, and
-- posts its answer into the thread that asked for it.
CREATE TABLE long_jobs(
  id TEXT PRIMARY KEY,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  -- the run whose tool call asked for the job (NULL: POST /long-jobs)
  run_id TEXT,
  title TEXT NOT NULL,
  instruction TEXT NOT NULL,
  -- {attachment_ids: string[], history: {thread_id, from_node_id?, to_node_id?} | null}
  sources TEXT NOT NULL,
  -- queued | waiting | preparing | starting | running | restoring | done | failed | cancelled
  status TEXT NOT NULL,
  -- 'slot' (fit a normal slot) or 'long' (core restarted with the long context); NULL until known
  mode TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  -- the context node holding the answer (or the failure) in thread_id
  result_node_id INTEGER,
  error TEXT,
  -- when a waiting job is tried again (the engines were busy, e.g. a Dream night)
  retry_at INTEGER,
  -- tries that ended on a transient engine error (engine restarting, connection lost); capped
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL);
CREATE INDEX long_jobs_status ON long_jobs(status, created_at);
CREATE INDEX long_jobs_thread ON long_jobs(thread_id, created_at);
