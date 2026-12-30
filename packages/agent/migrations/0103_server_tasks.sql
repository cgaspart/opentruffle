-- Only queued tasks can enter the worker. A running task interrupted by
-- a restart may already have changed the host and must never be replayed.
CREATE TABLE server_tasks (
  id TEXT PRIMARY KEY,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  source_node_id INTEGER,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX server_tasks_status ON server_tasks(status, updated_at);
CREATE UNIQUE INDEX server_tasks_request ON server_tasks(source_node_id, goal);

-- Only bounded, redacted observations go here. File contents for undo
-- live outside the database in a private directory.
CREATE TABLE server_task_steps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES server_tasks(id) ON DELETE CASCADE,
  tool TEXT NOT NULL,
  label TEXT NOT NULL,
  output TEXT NOT NULL,
  failed INTEGER NOT NULL,
  file_change TEXT
);
CREATE INDEX server_task_steps_task ON server_task_steps(task_id);
