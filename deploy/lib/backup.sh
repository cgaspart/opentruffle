# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: SQLite backups and restore (spec §6.4).
#
# Nightly backups at 03:30 are a core job (JOB_TYPES.backup); these helpers are
# for `install.sh backup` and the pre-update snapshot. Files land in
# /var/lib/opentruffle/backups/ owned by the service user:
#   opentruffle-<date>.sqlite.zst         VACUUM INTO snapshot (keep 7)
#   opentruffle-<date>.extras.tar.zst     adapters/ and vault/ (keep 7)
#   pre-update-<from>-to-<to>-<ts>.sqlite.zst

: "${OT_BACKUP_KEEP:=7}"

ot_db_path() { printf '%s/db/opentruffle.sqlite' "$OT_DATA"; }
ot_backup_dir() { printf '%s/backups' "$OT_DATA"; }

# Snapshot the database to backups/NAME.sqlite.zst; prints the path.
ot_backup_db() {
  local name=$1 db out out_tmp tmp
  [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || ot_die "invalid backup name '$name'"
  db=$(ot_db_path)
  out="$(ot_backup_dir)/$name.sqlite.zst"
  out_tmp="$(ot_backup_dir)/.$name.sqlite.zst.tmp"
  tmp="$(ot_backup_dir)/.$name.sqlite"
  if ot_is_dry_run; then
    ot_as_user sqlite3 -cmd '.timeout 30000' "$db" "VACUUM INTO '$tmp'" >&2
    ot_as_user zstd -q -T0 --rm -o "$out" "$tmp" >&2
    printf '%s' "$out"
    return 0
  fi
  if [[ ! -f "$db" ]]; then
    ot_warn "no database at $db yet; nothing to back up"
    return 1
  fi
  ot_as_user rm -f -- "$tmp" "$out_tmp"
  ot_as_user sqlite3 -cmd '.timeout 30000' "$db" "VACUUM INTO '$tmp'" || {
    ot_as_user rm -f -- "$tmp"
    ot_die "VACUUM INTO failed for $db"
  }
  ot_as_user zstd -q -T0 --rm -o "$out_tmp" "$tmp" || {
    ot_as_user rm -f -- "$tmp" "$out_tmp"
    ot_die "zstd failed for $tmp"
  }
  ot_as_user mv -f -- "$out_tmp" "$out" || ot_die "failed to install backup $out"
  printf '%s' "$out"
}

# Keep the newest KEEP files matching GLOB in the backup dir.
ot_backup_rotate() {
  local glob=$1 keep=${2:-$OT_BACKUP_KEEP} f
  local -a files=()
  mapfile -t files < <(find "$(ot_backup_dir)" -maxdepth 1 -type f -name "$glob" -printf '%T@ %p\n' 2>/dev/null | sort -rn | awk '{print $2}')
  local i=0
  for f in "${files[@]}"; do
    i=$((i + 1))
    ((i > keep)) && ot_rm_file "$f"
  done
  return 0
}

ot_backup_run() {
  local date db_out extras extras_tmp
  date=$(date +%Y-%m-%d)
  db_out=$(ot_backup_db "opentruffle-$date") || return 1
  extras="$(ot_backup_dir)/opentruffle-$date.extras.tar.zst"
  extras_tmp="$(ot_backup_dir)/.opentruffle-$date.extras.tar.zst.tmp"
  ot_as_user rm -f -- "$extras_tmp"
  ot_as_user tar --zstd -cf "$extras_tmp" -C "$OT_DATA" adapters vault || {
    ot_as_user rm -f -- "$extras_tmp"
    ot_die "tar failed for $extras"
  }
  ot_as_user mv -f -- "$extras_tmp" "$extras" || ot_die "failed to install backup $extras"
  ot_backup_rotate 'opentruffle-*.sqlite.zst'
  ot_backup_rotate 'opentruffle-*.extras.tar.zst'
  ot_ok "backup written: $db_out, $extras"
}

# Apply today's revocations to COPY, a decompressed backup, before it replaces
# LIVE: a session, API key, passkey or push subscription in the backup survives
# only if the database being replaced still has it. Restored as is, a backup
# would let a device back in that was signed out since, and bring a revoked API
# key or passkey back to life. The passphrase and recovery codes stay as the
# backup has them. This is the rule core applies to its own restores
# (keepRevocations in packages/db/src/revocations.ts), as the same statements
# over the attached live database; deploy/test/restore-revocations.test.ts runs
# both on one database and compares the result.
#
# No LIVE database, or one nobody has set up (no credential of any kind yet: a
# fresh install the backup is being moved onto): nothing was revoked there, COPY
# is left as it is. A LIVE database that cannot be read: nothing in COPY can be shown to be
# still valid, so all four kinds are revoked and the owner signs in again with
# the passphrase.
ot_restore_keep_revocations() {
  local copy=$1 live=$2 now tables t err keep='' drop='' owner
  if ot_is_dry_run; then
    printf '+ sqlite3 %s <revoke what %s no longer has>\n' "$copy" "$live"
    return 0
  fi
  [[ -f "$live" ]] || return 0
  # Set up? A file sqlite cannot read fails here and is handled below.
  if owner=$(ot_as_user sqlite3 -bail "$live" \
    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'credentials'" 2>/dev/null); then
    [[ "$owner" != 0 ]] || return 0
    if owner=$(ot_as_user sqlite3 -bail "$live" \
      "SELECT COUNT(*) FROM credentials" 2>/dev/null); then
      [[ "$owner" != 0 ]] || return 0
    fi
  fi
  now=$(($(date +%s) * 1000))
  tables=$(ot_as_user sqlite3 -bail "$copy" \
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sessions', 'credentials', 'devices')") || return 1
  for t in $tables; do
    case "$t" in
      sessions)
        keep+="DELETE FROM main.sessions WHERE id NOT IN (SELECT id FROM live.sessions WHERE expires_at > $now);"
        drop+="DELETE FROM main.sessions;"
        ;;
      credentials)
        keep+="UPDATE main.credentials SET revoked_at = $now WHERE kind IN ('api_key', 'passkey') AND revoked_at IS NULL
          AND id NOT IN (SELECT id FROM live.credentials WHERE kind IN ('api_key', 'passkey') AND revoked_at IS NULL);"
        drop+="UPDATE main.credentials SET revoked_at = $now WHERE kind IN ('api_key', 'passkey') AND revoked_at IS NULL;"
        ;;
      devices)
        keep+="UPDATE main.devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL
          WHERE push_endpoint IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM live.devices k WHERE k.id = main.devices.id AND k.push_endpoint = main.devices.push_endpoint);"
        drop+="UPDATE main.devices SET push_endpoint = NULL, push_p256dh = NULL, push_auth = NULL WHERE push_endpoint IS NOT NULL;"
        ;;
    esac
  done
  # Not an opentruffle database: nothing to revoke.
  [[ -n "$keep" ]] || return 0
  # A rollback journal, so COPY stays one self-contained file.
  if err=$(ot_as_user sqlite3 -bail "$copy" \
    "PRAGMA main.journal_mode = DELETE; ATTACH DATABASE '${live//\'/\'\'}' AS live; BEGIN; $keep COMMIT;" 2>&1 >/dev/null); then
    return 0
  fi
  ot_warn "the database being replaced could not be read (${err##*$'\n'}): every device is signed out, and the API keys and passkeys in the backup are revoked. Sign in with the passphrase."
  ot_as_user sqlite3 -bail "$copy" "PRAGMA main.journal_mode = DELETE; BEGIN; $drop COMMIT;" >/dev/null
}

# Replace the live database with BACKUP (core must be stopped). Access revoked
# since the backup was taken stays revoked (ot_restore_keep_revocations). On a
# failure the live database is left as it was.
ot_restore_db() {
  local backup=$1 db
  db=$(ot_db_path)
  [[ -f "$backup" ]] || ot_is_dry_run || ot_die "backup not found: $backup"
  # shellcheck disable=SC2016 # expanded by the inner shell
  if ! ot_as_user sh -c 'zstd -q -dc "$1" >"$2.restore"' sh "$backup" "$db" ||
    ! ot_restore_keep_revocations "$db.restore" "$db" ||
    ! ot_as_user sh -c 'mv -f "$1.restore" "$1" && rm -f "$1-wal" "$1-shm"' sh "$db"; then
    ot_as_user rm -f -- "$db.restore" "$db.restore-journal" "$db.restore-wal" "$db.restore-shm"
    ot_err "could not restore the database from $backup"
    return 1
  fi
  ot_ok "database restored from $backup"
}
