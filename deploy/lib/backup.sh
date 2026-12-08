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

# Replace the live database with BACKUP (core must be stopped).
ot_restore_db() {
  local backup=$1 db
  db=$(ot_db_path)
  [[ -f "$backup" ]] || ot_is_dry_run || ot_die "backup not found: $backup"
  ot_as_user sh -c 'zstd -q -dc "$1" >"$2.restore" && mv -f "$2.restore" "$2" && rm -f "$2-wal" "$2-shm"' sh "$backup" "$db"
  ot_ok "database restored from $backup"
}
