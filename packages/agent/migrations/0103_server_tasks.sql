-- Background server tasks with delegated sub-agents (docs/server-tasks.md).
-- Persists tasks, parent/child delegation, step checkpoints, task-scoped grants,
-- remembered repeatable rules, and backed-up file changes for safe Undo.

CREATE TABLE server_tasks(
  id TEXT PRIMARY KEY,
  parent_task_id TEXT REFERENCES server_tasks(id) ON DELETE CASCADE,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT,
  card_node_id INTEGER,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  -- Server-captured exact user message and authenticated sender provenance.
  source_message TEXT NOT NULL,
  source_node_id INTEGER,
  sender_origin TEXT NOT NULL,
  -- Structured request specification persisted for inspection and crash recovery.
  request_spec TEXT NOT NULL,
  -- queued | inspecting | awaiting_approval | awaiting_login | running | verifying | stopping | done | failed | cancelled | uncertain
  status TEXT NOT NULL,
  progress_label TEXT,
  bytes_done INTEGER,
  bytes_total INTEGER,
  plan TEXT,
  plan_revision INTEGER NOT NULL DEFAULT 0,
  grant_id TEXT,
  login_url TEXT,
  login_label TEXT,
  verification TEXT,
  summary TEXT,
  recovery_actions TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  needs_enable INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE INDEX server_tasks_status ON server_tasks(status, created_at);
CREATE INDEX server_tasks_thread ON server_tasks(thread_id, created_at);
CREATE INDEX server_tasks_parent ON server_tasks(parent_task_id, created_at);

CREATE TABLE server_task_steps(
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES server_tasks(id) ON DELETE CASCADE,
  op_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  progress_text TEXT,
  bytes_done INTEGER,
  bytes_total INTEGER,
  intended_effect TEXT,
  result TEXT,
  error TEXT,
  started_at INTEGER,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX server_task_steps_task ON server_task_steps(task_id, created_at);

CREATE TABLE server_task_grants(
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES server_tasks(id) ON DELETE CASCADE,
  parent_grant_id TEXT REFERENCES server_task_grants(id) ON DELETE SET NULL,
  owner_actor TEXT NOT NULL,
  plan_revision INTEGER NOT NULL,
  policy_version INTEGER NOT NULL,
  approved_ops TEXT NOT NULL,
  allowed_paths TEXT NOT NULL DEFAULT '[]',
  allowed_packages TEXT NOT NULL DEFAULT '[]',
  allowed_services TEXT NOT NULL DEFAULT '[]',
  max_bytes INTEGER,
  selected_options TEXT NOT NULL DEFAULT '[]',
  auto_granted INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoke_reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX server_task_grants_task ON server_task_grants(task_id, created_at);

CREATE TABLE server_task_rules(
  id TEXT PRIMARY KEY,
  rule_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  label TEXT NOT NULL,
  constraints TEXT NOT NULL DEFAULT '{}',
  owner_actor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX server_task_rules_active ON server_task_rules(revoked_at, rule_key);

CREATE TABLE server_task_file_changes(
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES server_tasks(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  action TEXT NOT NULL,
  before_sha256 TEXT,
  after_sha256 TEXT,
  backup_path TEXT,
  diff_preview TEXT,
  undone_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX server_task_file_changes_task ON server_task_file_changes(task_id, created_at);
