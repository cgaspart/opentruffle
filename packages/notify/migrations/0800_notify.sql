-- notify (Chunk 12, range 0800–0899): delivery log and key fallback store.

-- One row per NotificationDraft. Drives the 10-minute dedupe window per tag (§3.5), quiet-hours
-- deferral, retries, and the delivery history shown in Settings → Notifications.
CREATE TABLE notify_log(
  id TEXT PRIMARY KEY,
  tag TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  urgency TEXT NOT NULL CHECK(urgency IN('low','normal','high','urgent')),
  link TEXT,
  badge INTEGER,
  channels TEXT,                                   -- JSON array the caller restricted to, or NULL (all)
  status TEXT NOT NULL CHECK(status IN('pending','deferred','sent','failed','dropped','superseded')),
  reason TEXT,                                     -- quiet_hours | deduped | no_channel | airgap | below_min_urgency | errors
  deliver_at INTEGER,                              -- deferred / retry time
  delivered_via TEXT NOT NULL DEFAULT '[]',        -- JSON array of channels that accepted it
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX notify_log_tag ON notify_log(tag, status, sent_at);
CREATE INDEX notify_log_created ON notify_log(created_at);

-- Secrets used only when no vault is wired (development and tests); production keeps them in the vault.
CREATE TABLE notify_keys(name TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL);
