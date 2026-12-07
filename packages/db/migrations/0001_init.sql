-- 0001_init.sql — opentruffle base schema (design spec §3.3).
-- Owner: @opentruffle/db (migration range 0001–0099). Timestamps are Unix ms
-- integers; JSON is stored as TEXT. Later chunks add migrations only in their
-- reserved ranges (§8.1). Leading PRAGMA statements are hoisted out of the
-- migration transaction by the runner (journal_mode cannot change inside one).

PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=5000;

CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);

-- auth & devices
CREATE TABLE credentials(id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('passphrase','passkey','recovery','api_key')),
  label TEXT, secret_hash TEXT, public_key BLOB, sign_count INTEGER, scopes TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, user_agent TEXT,
  push_endpoint TEXT, push_p256dh TEXT, push_auth TEXT, notify INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, last_seen_at INTEGER);
CREATE TABLE sessions(id TEXT PRIMARY KEY, device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);

-- convo & global store
CREATE TABLE threads(id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('main','side','card','bulletin','system','automation','meeting')),
  title TEXT, parent_thread_id INTEGER, parent_node_id INTEGER, card_id TEXT,
  hidden INTEGER NOT NULL DEFAULT 0, last_read_node_id INTEGER, latest_node_id INTEGER,
  slot_hint INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
-- seeded rows: (0,'main','Main'), (-1,'bulletin','Bulletin'), (-2,'system','System')
INSERT INTO threads(id, kind, title, created_at, updated_at) VALUES
  (0, 'main', 'Main', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000),
  (-1, 'bulletin', 'Bulletin', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000),
  (-2, 'system', 'System', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000);
CREATE TABLE nodes(id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES threads(id), run_id TEXT,
  role TEXT NOT NULL CHECK(role IN('user','assistant','tool','context','system','event')),
  kind TEXT NOT NULL CHECK(kind IN('message','thinking','tool_call','tool_result','summary',
        'context_item','action','card_ref','approval','meeting','lesson_ref')),
  content TEXT NOT NULL DEFAULT '', data TEXT,            -- data: tool args/results, citations, chips
  reply_to INTEGER, status TEXT NOT NULL DEFAULT 'ok',
  pending_user_response INTEGER NOT NULL DEFAULT 0,
  covers_from INTEGER, covers_to INTEGER,                 -- summary nodes (LCM)
  tokens INTEGER, source_app TEXT, source_uri TEXT, occurred_at INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX nodes_thread ON nodes(thread_id, id);
CREATE INDEX nodes_run ON nodes(run_id);
CREATE TABLE runs(id TEXT PRIMARY KEY, thread_id INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK(trigger IN('user','card','schedule','proactive','worker','dream','api')),
  status TEXT NOT NULL CHECK(status IN('queued','running','ok','error','interaction_required',
        'interrupted','timeout','fence_lost')),
  slot INTEGER, adapter_id TEXT, started_at INTEGER, ended_at INTEGER, error TEXT, metrics TEXT);
CREATE TABLE run_steps(run_id TEXT NOT NULL, step INTEGER NOT NULL,
  manifest TEXT NOT NULL,          -- {prompt_hash, insights_asof, summary_ids, node_ids, memory_ids, toolset_hash}
  completion_node_id INTEGER, PRIMARY KEY(run_id, step));
CREATE TABLE prompt_versions(hash TEXT PRIMARY KEY, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE attachments(id TEXT PRIMARY KEY /* sha256 */, mime TEXT NOT NULL, bytes INTEGER NOT NULL,
  filename TEXT, caption TEXT, thumb_id TEXT, created_at INTEGER NOT NULL);
CREATE TABLE node_attachments(node_id INTEGER NOT NULL, attachment_id TEXT NOT NULL,
  PRIMARY KEY(node_id, attachment_id));

-- retrieval index (nodes, memories, context items, documents, captions)
CREATE TABLE chunks(id INTEGER PRIMARY KEY, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL, text TEXT NOT NULL, occurred_at INTEGER, embedded INTEGER NOT NULL DEFAULT 0);
CREATE INDEX chunks_owner ON chunks(owner_type, owner_id);
CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[1024] distance_metric=cosine);
-- triggers keep chunks_fts in sync (insert/delete/update)
CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TRIGGER chunks_au AFTER UPDATE OF text ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
  INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;

-- memory (layer 2)
CREATE TABLE profile_entries(id TEXT PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL,
  source_node_ids TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retired_at INTEGER);
CREATE TABLE memories(id TEXT PRIMARY KEY, text TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
  entity_ids TEXT NOT NULL DEFAULT '[]', importance REAL NOT NULL DEFAULT 0.5,
  source_node_ids TEXT, superseded_by TEXT, retired_at INTEGER, retire_reason TEXT,
  created_by TEXT NOT NULL CHECK(created_by IN('agent','user','app','review')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE insights(id TEXT PRIMARY KEY, text TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN('global','thread','situational')), scope_ref TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retired_at INTEGER);
CREATE TABLE insight_changes(id TEXT PRIMARY KEY, insight_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN('create','update','retire')), before_text TEXT, after_text TEXT,
  cause_kind TEXT NOT NULL CHECK(cause_kind IN('feedback','correction','tool_error','observation',
        'user_edit','approval_rejected','draft_edit','review')),
  cause_node_ids TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, dreamed_in TEXT);
CREATE TABLE entities(id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('person','project','org','place','event','topic')),
  name TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', summary TEXT, avatar_attachment_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE entity_links(entity_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
  rel TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1, valid_from INTEGER, valid_to INTEGER,
  PRIMARY KEY(entity_id, target_type, target_id, rel));

-- proactive
CREATE TABLE context_items(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, connection_id TEXT,
  external_id TEXT, content TEXT NOT NULL, uris TEXT NOT NULL DEFAULT '[]',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN('low','normal','high','urgent')),
  occurred_at INTEGER, ingested_at INTEGER NOT NULL,
  triage TEXT NOT NULL DEFAULT 'pending' CHECK(triage IN('pending','noise','memory','card','act','notify')),
  triaged_at INTEGER, node_id INTEGER, UNIQUE(app_id, connection_id, external_id));
CREATE TABLE cards(id TEXT PRIMARY KEY, kind TEXT NOT NULL, app_id TEXT, connection_id TEXT,
  title TEXT NOT NULL, body TEXT, data TEXT NOT NULL DEFAULT '{}', actions TEXT NOT NULL DEFAULT '[]',
  live TEXT, priority INTEGER NOT NULL DEFAULT 50, score REAL NOT NULL DEFAULT 0,
  dedupe_key TEXT UNIQUE, thread_id INTEGER, source_context_ids TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN('active','dismissed','expired','done')),
  engaged_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER);
CREATE TABLE approvals(id TEXT PRIMARY KEY, run_id TEXT, thread_id INTEGER, node_id INTEGER,
  card_id TEXT, tool TEXT NOT NULL, args TEXT NOT NULL, connection_id TEXT, reason TEXT,
  reviewer_verdict TEXT, state TEXT NOT NULL DEFAULT 'pending'
  CHECK(state IN('pending','approved','rejected','expired')),
  created_at INTEGER NOT NULL, decided_at INTEGER);
CREATE TABLE schedules(id TEXT PRIMARY KEY,
  owner TEXT NOT NULL CHECK(owner IN('user','app','system')), app_id TEXT, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN('interval','always','times','once','cron')),
  spec TEXT NOT NULL,              -- {every:'15m',daily_window:['08:00','22:00'],allowed_days:[...]} | {run_times:['09:00']} | {at:ts}
  action TEXT NOT NULL,            -- {type:'prompt',prompt,thread_id} | {type:'app_cycle'} | {type:'tool',tool,args} | {type:'job',job}
  gate_tool TEXT, enabled INTEGER NOT NULL DEFAULT 1, next_run_at INTEGER, last_run_at INTEGER,
  last_status TEXT, created_at INTEGER NOT NULL);
CREATE TABLE jobs(id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN('queued','running','done','failed','cancelled')),
  run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
  locked_until INTEGER, dedupe_key TEXT UNIQUE, result TEXT, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX jobs_ready ON jobs(state, run_at, priority);

-- apps
CREATE TABLE apps(id TEXT PRIMARY KEY /* bundle_id */, name TEXT NOT NULL, version TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN('builtin','container','remote_mcp','local')),
  manifest TEXT NOT NULL, image_digest TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE connections(id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  label TEXT NOT NULL, account_hint TEXT,
  permission TEXT NOT NULL DEFAULT 'default' CHECK(permission IN('default','read_only','read_write','auto_review')),
  review_notes TEXT, allow_proactive_writes INTEGER NOT NULL DEFAULT 0, vault_ref TEXT,
  status TEXT NOT NULL DEFAULT 'ok' CHECK(status IN('ok','needs_auth','error','disabled')),
  consecutive_auth_failures INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE tool_index(qualified_name TEXT PRIMARY KEY /* app.conn.tool */, app_id TEXT NOT NULL,
  connection_id TEXT, name TEXT NOT NULL, description TEXT NOT NULL, input_schema TEXT NOT NULL,
  annotations TEXT NOT NULL DEFAULT '{}', icon TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE user_tools(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT NOT NULL,
  input_schema TEXT NOT NULL, path TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  created_by_node_id INTEGER, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE skills(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
  path TEXT NOT NULL, app_id TEXT);

-- map
CREATE TABLE map_items(id TEXT PRIMARY KEY, item_type TEXT NOT NULL, item_id TEXT NOT NULL,
  title TEXT NOT NULL, preview TEXT, thumb_id TEXT, occurred_at INTEGER,
  x REAL, y REAL, z REAL, cluster_path TEXT, epoch INTEGER NOT NULL);
CREATE TABLE map_clusters(id TEXT PRIMARY KEY, parent_id TEXT, depth INTEGER NOT NULL, label TEXT NOT NULL,
  size INTEGER NOT NULL, x REAL NOT NULL, y REAL NOT NULL, radius REAL NOT NULL,
  centroid BLOB NOT NULL, view TEXT NOT NULL CHECK(view IN('all','now')), epoch INTEGER NOT NULL);

-- dream (layer 3)
CREATE TABLE dreams(id TEXT PRIMARY KEY, night TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN('scheduled','generating','awaiting_review','training','evaluating',
        'promoted','rejected','skipped','aborted','failed')),
  adapter_id TEXT, summary TEXT, lessons_count INTEGER NOT NULL DEFAULT 0, scored_tokens INTEGER,
  duration_setting TEXT, palette TEXT, evals TEXT, log_path TEXT,
  started_at INTEGER, ended_at INTEGER);
CREATE TABLE lessons(id TEXT PRIMARY KEY, dream_id TEXT, moment_node_id INTEGER NOT NULL,
  moment_run_id TEXT, moment_step INTEGER, insight_change_id TEXT,
  category TEXT NOT NULL CHECK(category IN('intent','preference','voice','tool_use','recovery','grounding')),
  text TEXT NOT NULL, applies_to TEXT NOT NULL DEFAULT '[]', split TEXT NOT NULL CHECK(split IN('train','heldout')),
  lint TEXT, rejected INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE adapters(id TEXT PRIMARY KEY, dream_id TEXT, parent_id TEXT, base_model TEXT NOT NULL,
  rank INTEGER NOT NULL, path TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN('candidate','active','previous','retired','rejected')),
  metrics TEXT, created_at INTEGER NOT NULL, promoted_at INTEGER);

-- meetings, audit, event log
CREATE TABLE meetings(id TEXT PRIMARY KEY, title TEXT, mode TEXT NOT NULL CHECK(mode IN('in_person','online')),
  thread_id INTEGER, audio_attachment_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, summary TEXT);
CREATE TABLE audit_log(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT, details TEXT);
CREATE TABLE events(seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL);
