-- Ensure at most one active (unrevoked) passphrase exists at any time (prevents setup TOCTOU races).
CREATE UNIQUE INDEX IF NOT EXISTS credentials_active_passphrase
  ON credentials(kind)
  WHERE kind = 'passphrase' AND revoked_at IS NULL;
