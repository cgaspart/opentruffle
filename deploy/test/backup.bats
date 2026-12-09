#!/usr/bin/env bats
# `install.sh backup` and the restore used by update rollback (spec §6.4).
# Real sqlite3, zstd and tar against a temporary data dir.

load helpers

setup() {
  ot_test_root
  ot_load_all
  ot_dirs_ensure
  DB="$OT_DATA/db/opentruffle.sqlite"
  sqlite3 "$DB" "PRAGMA journal_mode=WAL; CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('one');" >/dev/null
}

@test "database snapshot is a consistent, compressed SQLite file" {
  run ot_backup_db nightly-test
  [ "$status" -eq 0 ]
  [ "$output" = "$OT_DATA/backups/nightly-test.sqlite.zst" ]
  [ ! -e "$OT_DATA/backups/.nightly-test.sqlite" ]
  zstd -q -dc "$output" >"$BATS_TEST_TMPDIR/restored.sqlite"
  [ "$(sqlite3 "$BATS_TEST_TMPDIR/restored.sqlite" 'PRAGMA integrity_check')" = ok ]
  [ "$(sqlite3 "$BATS_TEST_TMPDIR/restored.sqlite" 'SELECT v FROM t')" = one ]
}

@test "backup names cannot escape the backup directory" {
  run ot_backup_db '../../etc/evil'
  [ "$status" -eq 1 ]
  [[ "$output" == *"invalid backup name"* ]]
  run ot_backup_db "x'; DROP TABLE t; --"
  [ "$status" -eq 1 ]
}

@test "no database yet is reported, not fatal to the caller's decision" {
  rm -f "$DB"*
  run ot_backup_db first
  [ "$status" -eq 1 ]
  [[ "$output" == *"no database"* ]]
}

@test "backup run writes the database and the adapters/vault archive" {
  echo adapter >"$OT_DATA/adapters/a.gguf"
  echo secret >"$OT_DATA/vault/blob"
  run ot_backup_run
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  d=$(date +%Y-%m-%d)
  [ -f "$OT_DATA/backups/opentruffle-$d.sqlite.zst" ]
  run tar --zstd -tf "$OT_DATA/backups/opentruffle-$d.extras.tar.zst"
  [[ "$output" == *"adapters/a.gguf"* ]]
  [[ "$output" == *"vault/blob"* ]]
}

@test "rotation keeps the newest seven of each kind and nothing else is touched" {
  for i in $(seq 1 9); do
    f="$OT_DATA/backups/opentruffle-2026-01-0$i.sqlite.zst"
    : >"$f"
    touch -d "2026-01-0$i 03:30" "$f"
  done
  : >"$OT_DATA/backups/pre-update-1.0.0-to-1.1.0-x.sqlite.zst"
  touch -d "2025-01-01" "$OT_DATA/backups/pre-update-1.0.0-to-1.1.0-x.sqlite.zst"
  ot_backup_rotate 'opentruffle-*.sqlite.zst'
  [ "$(find "$OT_DATA/backups" -name 'opentruffle-*.sqlite.zst' | wc -l)" -eq 7 ]
  [ ! -e "$OT_DATA/backups/opentruffle-2026-01-01.sqlite.zst" ]
  [ ! -e "$OT_DATA/backups/opentruffle-2026-01-02.sqlite.zst" ]
  [ -e "$OT_DATA/backups/opentruffle-2026-01-09.sqlite.zst" ]
  [ -e "$OT_DATA/backups/pre-update-1.0.0-to-1.1.0-x.sqlite.zst" ]
}

@test "restore replaces the live database and drops stale WAL files" {
  out=$(ot_backup_db before)
  sqlite3 "$DB" "UPDATE t SET v = 'two'"
  : >"$DB-shm"
  ot_restore_db "$out"
  [ "$(sqlite3 "$DB" 'SELECT v FROM t')" = one ]
  [ ! -e "$DB.restore" ]
  run ot_restore_db "$OT_DATA/backups/missing.sqlite.zst"
  [ "$status" -eq 1 ]
  [[ "$output" == *"backup not found"* ]]
}

# The auth tables of the base schema (packages/db/migrations/0001_init.sql), as far as a restore
# reads them, holding: two signed-in devices with push subscriptions, two API keys, two passkeys,
# the passphrase and a recovery code.
seed_access() {
  sqlite3 "$DB" "
    CREATE TABLE credentials(id TEXT PRIMARY KEY, kind TEXT NOT NULL, secret_hash TEXT, created_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, push_endpoint TEXT, push_p256dh TEXT, push_auth TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, device_id TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    INSERT INTO credentials VALUES ('pass', 'passphrase', 'hash-at-backup', 1, NULL), ('rec', 'recovery', 'r', 1, NULL),
      ('key-kept', 'api_key', 'k1', 1, NULL), ('key-leaked', 'api_key', 'k2', 1, NULL),
      ('passkey-kept', 'passkey', NULL, 1, NULL), ('passkey-removed', 'passkey', NULL, 1, NULL);
    INSERT INTO devices VALUES ('phone', 'Phone', 'https://push.example/phone', 'p', 'a'),
      ('laptop', 'Lost laptop', 'https://push.example/laptop', 'p', 'a');
    INSERT INTO sessions VALUES ('s-phone', 'phone', 1, 99999999999999), ('s-laptop', 'laptop', 1, 99999999999999);"
}

access() {
  sqlite3 "$DB" "
    SELECT 'session ' || id FROM sessions ORDER BY id;
    SELECT 'live ' || id FROM credentials WHERE revoked_at IS NULL ORDER BY id;
    SELECT 'push ' || id FROM devices WHERE push_endpoint IS NOT NULL ORDER BY id;"
}

@test "restore keeps access revoked that was revoked after the backup" {
  seed_access
  out=$(ot_backup_db before)
  # After the backup the owner removes the laptop, revokes the leaked key and removes a passkey.
  sqlite3 "$DB" "
    DELETE FROM sessions WHERE id = 's-laptop';
    UPDATE devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL WHERE id = 'laptop';
    UPDATE credentials SET revoked_at = 5 WHERE id IN ('key-leaked', 'passkey-removed');
    UPDATE credentials SET secret_hash = 'hash-now' WHERE id = 'pass';"
  ot_restore_db "$out"
  [ "$(access)" = "session s-phone
live key-kept
live pass
live passkey-kept
live rec
push phone" ]
  # The devices themselves, the passphrase and the recovery codes are the backup's.
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM devices")" = 2 ]
  [ "$(sqlite3 "$DB" "SELECT secret_hash FROM credentials WHERE id = 'pass'")" = hash-at-backup ]
  [ "$(sqlite3 "$DB" 'PRAGMA integrity_check')" = ok ]
  [ ! -e "$DB.restore" ] && [ ! -e "$DB.restore-journal" ]
}

@test "restore over a database that cannot be read revokes every session, key, passkey and subscription" {
  seed_access
  out=$(ot_backup_db before)
  rm -f "$DB" "$DB-wal" "$DB-shm"
  echo 'not a database' >"$DB"
  run ot_restore_db "$out"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"could not be read"* ]]
  [ "$(access)" = "live pass
live rec" ]
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM credentials WHERE kind IN ('api_key', 'passkey') AND revoked_at IS NOT NULL")" = 4 ]
}

@test "restore on a box with no database yet takes the backup as it is" {
  seed_access
  out=$(ot_backup_db before)
  rm -f "$DB" "$DB-wal" "$DB-shm"
  ot_restore_db "$out"
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM sessions")" = 2 ]
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM credentials WHERE revoked_at IS NULL")" = 6 ]
}

@test "restore onto a fresh install, which nobody has set up, takes the backup as it is" {
  seed_access
  out=$(ot_backup_db before)
  # Migrated by core's first start, no passphrase yet: nothing was ever revoked here.
  rm -f "$DB" "$DB-wal" "$DB-shm"
  sqlite3 "$DB" "
    CREATE TABLE credentials(id TEXT PRIMARY KEY, kind TEXT NOT NULL, secret_hash TEXT, created_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, push_endpoint TEXT, push_p256dh TEXT, push_auth TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, device_id TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);"
  run ot_restore_db "$out"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" != *"could not be read"* ]]
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM sessions")" = 2 ]
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM credentials WHERE revoked_at IS NULL")" = 6 ]
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM devices WHERE push_endpoint IS NOT NULL")" = 2 ]
  # The same for a database file with no tables at all.
  rm -f "$DB" "$DB-wal" "$DB-shm"
  sqlite3 "$DB" "CREATE TABLE unrelated(x); DROP TABLE unrelated;"
  ot_restore_db "$out"
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM credentials WHERE revoked_at IS NULL")" = 6 ]
}

@test "a backup that cannot be unpacked is an error and the live database stays" {
  seed_access
  echo 'not zstd' >"$OT_DATA/backups/broken.sqlite.zst"
  run ot_restore_db "$OT_DATA/backups/broken.sqlite.zst"
  [ "$status" -eq 1 ]
  [[ "$output" == *"could not restore the database"* ]]
  [[ "$output" != *"database restored"* ]]
  [ "$(sqlite3 "$DB" "SELECT count(*) FROM sessions")" = 2 ]
  [ ! -e "$DB.restore" ]
}
