-- notify (Chunk 12): per-device Web Push bookkeeping and age-based retry limit.

-- Devices whose push service accepted this notification (JSON array of device ids).
ALTER TABLE notify_log ADD COLUMN push_delivered TEXT NOT NULL DEFAULT '[]';
-- Devices still owed this notification after a transient push failure (JSON array of device ids);
-- a `notify.deliver` retry targets only these, even once the notification is `sent` elsewhere.
ALTER TABLE notify_log ADD COLUMN push_retry TEXT NOT NULL DEFAULT '[]';
-- First delivery attempt; retries stop DELIVERY_GIVE_UP_MS after it.
ALTER TABLE notify_log ADD COLUMN first_attempt_at INTEGER;
