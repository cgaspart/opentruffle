-- server (Chunk 11, range 0700–0799): auth bookkeeping and core state.

-- Passkeys belong to the device they were registered from (Settings → Account shows it); WebAuthn
-- transports are kept so login options can hint the authenticator. API keys keep a display prefix.
ALTER TABLE credentials ADD COLUMN device_id TEXT;
ALTER TABLE credentials ADD COLUMN transports TEXT;
ALTER TABLE credentials ADD COLUMN prefix TEXT;
CREATE INDEX credentials_kind ON credentials(kind, revoked_at);

-- sessions.id is the sha256 of the cookie token (the token itself is never stored).
ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER;
CREATE INDEX sessions_device ON sessions(device_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);

-- Small key/value store for core's own state (update check, remote access, last backup).
CREATE TABLE server_state(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
