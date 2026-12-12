PRAGMA foreign_keys=OFF;

-- The private chat: one built-in thread whose messages are deleted when the user ends it.
-- SQLite cannot change a CHECK, so the table is rebuilt to allow the new kind.
CREATE TABLE threads_new(id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('main','side','card','bulletin','system','automation','meeting','private')),
  title TEXT, parent_thread_id INTEGER, parent_node_id INTEGER, card_id TEXT,
  hidden INTEGER NOT NULL DEFAULT 0, last_read_node_id INTEGER, latest_node_id INTEGER,
  slot_hint INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO threads_new SELECT id, kind, title, parent_thread_id, parent_node_id, card_id, hidden,
  last_read_node_id, latest_node_id, slot_hint, created_at, updated_at FROM threads;
DROP TABLE threads;
ALTER TABLE threads_new RENAME TO threads;
INSERT INTO threads(id, kind, title, created_at, updated_at) VALUES
  (-3, 'private', 'Private chat', CAST(strftime('%s','now') AS INTEGER) * 1000, CAST(strftime('%s','now') AS INTEGER) * 1000);

-- Its messages never enter the search index.
DROP TRIGGER nodes_fts_ai;
CREATE TRIGGER nodes_fts_ai AFTER INSERT ON nodes
  WHEN new.kind = 'message' AND new.role IN ('user', 'assistant') AND new.thread_id <> -3 BEGIN
  INSERT INTO nodes_fts(rowid, content) VALUES (new.id, new.content);
END;
DROP TRIGGER nodes_fts_au;
CREATE TRIGGER nodes_fts_au AFTER UPDATE OF content ON nodes
  WHEN new.kind = 'message' AND new.role IN ('user', 'assistant') AND new.thread_id <> -3 BEGIN
  DELETE FROM nodes_fts WHERE rowid = old.id;
  INSERT INTO nodes_fts(rowid, content) VALUES (new.id, new.content);
END;
