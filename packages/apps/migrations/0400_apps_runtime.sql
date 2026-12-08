-- Apps runtime state (chunk 5, range 0400–0499). The core tables (apps, connections, tool_index)
-- live in 0001_init.sql; these hold what only the apps package reads and writes.

-- Install sessions (§3.4 `POST /apps/install`, A7). `state` is the installer's JSON working state
-- (pre-allocated ids, collected answers, step plan); `prompt` is the InstallPrompt shown to the user.
CREATE TABLE app_install_sessions(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('install','connection','reconnect')),
  app_id TEXT NOT NULL,
  connection_id TEXT,
  status TEXT NOT NULL CHECK(status IN('awaiting_user','running','done','error','cancelled')),
  step_index INTEGER NOT NULL DEFAULT 0,
  step_count INTEGER NOT NULL DEFAULT 0,
  step_type TEXT,
  prompt TEXT,
  error TEXT,
  manifest TEXT,
  state TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX app_install_sessions_status ON app_install_sessions(status, updated_at);

-- Pending OAuth authorizations keyed by the `state` parameter (the PKCE verifier stays server-side).
CREATE TABLE app_oauth_pending(
  state TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Per-connection runtime state: background cursor, last cycle outcome, the app schedule id, the
-- non-secret install answers (text steps) and the hash of the connection's app token
-- (`POST /apps/context`, the SDK's submit_text).
CREATE TABLE app_connection_state(
  connection_id TEXT PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  cursor TEXT,
  schedule_id TEXT,
  token_hash TEXT UNIQUE,
  last_cycle_at INTEGER,
  last_cycle_status TEXT,
  last_error TEXT,
  config TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

-- Per-app runtime: which runner runs it, where its code lives and the last update check.
CREATE TABLE app_runtime(
  app_id TEXT PRIMARY KEY REFERENCES apps(id) ON DELETE CASCADE,
  runner TEXT NOT NULL CHECK(runner IN('builtin','podman','process','remote')),
  source_ref TEXT,
  image_ref TEXT,
  source_dir TEXT,
  install_config TEXT NOT NULL DEFAULT '{}',
  latest_digest TEXT,
  checked_at INTEGER,
  updated_at INTEGER NOT NULL
);

-- Embeddings of tool_index rows for tools_find (§4.9); float32 little-endian blobs. Not a foreign
-- key: tool_index rows are rewritten on every discovery and unchanged text keeps its embedding.
CREATE TABLE app_tool_embeddings(
  qualified_name TEXT PRIMARY KEY,
  dim INTEGER NOT NULL,
  embedding BLOB NOT NULL,
  text_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
