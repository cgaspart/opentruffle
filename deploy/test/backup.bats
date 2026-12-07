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
