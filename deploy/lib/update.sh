# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: release updates with automatic rollback (spec §6.4).
#
# Core performs the daily check and the download (opt-in; off in air-gap) into
#   /var/lib/opentruffle/updates/<version>/opentruffle-<version>-linux-x64.tar.zst{,.minisig}
# and writes <version> to /var/lib/opentruffle/updates/staged. "Apply" starts
# opentruffle-update.service (polkit), which runs `install.sh update --apply-staged`.
# The service user owns those files, so root copies them into a private
# directory and verifies the minisign signature there before using them.
#
# Apply: verify, extract, online SQLite backup, snapshot + pull image digests,
# Node runtime, stop core, swap `current`, reinstall units, restart, health
# check. Any failure restores the previous release, database, images and Node.
# The outcome is written to /var/lib/opentruffle/updates/last-result.json.

: "${OT_UPDATE_HEALTH_TIMEOUT:=300}"

ot_update_dir() { printf '%s/updates' "$OT_DATA"; }
ot_update_staged_file() { printf '%s/staged' "$(ot_update_dir)"; }

# Version named in the staged file (validated: it becomes part of root paths).
ot_update_staged_version() {
  local f v
  f=$(ot_update_staged_file)
  [[ -f "$f" && ! -L "$f" ]] || ot_die "no staged update ($f)"
  v=$(head -c 64 "$f" | head -n 1 | tr -d '[:space:]')
  ot_valid_release_version "$v" || ot_die "staged update names an invalid version '$v'"
  printf '%s' "$v"
}

# Print "current latest" and return 0 when an update is available.
ot_update_check() {
  local current latest
  current=$(ot_current_version || echo none)
  latest=$(ot_release_latest_version)
  printf 'current=%s latest=%s\n' "$current" "$latest"
  [[ "$current" != "$latest" ]] && ot_version_ge "$latest" "${current/none/0.0.0}"
}

# Download and verify VERSION into the updates dir and mark it staged.
ot_update_download() {
  local version=$1 tarball
  tarball=$(ot_release_download "$version")
  if ! ot_is_dry_run; then
    chown -R "$OT_USER:$OT_USER" "$(ot_update_dir)/$version" 2>/dev/null || true
  fi
  printf '%s\n' "$version" | ot_write_file "$(ot_update_staged_file)" 0644 "$OT_USER" "$OT_USER"
  ot_ok "update $version downloaded and verified: $tarball"
}

# Write the outcome for core (Settings → System → Updates).
ot_update_result() {
  local ok=$1 from=$2 to=$3 error=${4:-}
  jq -n --argjson ok "$ok" --arg from "$from" --arg to "$to" --arg error "$error" \
    --argjson at "$(($(date +%s) * 1000))" \
    '{ok: $ok, from: $from, to: $to, error: (if $error == "" then null else $error end), finished_at: $at}' |
    ot_write_file "$(ot_update_dir)/last-result.json" 0644 "$OT_USER" "$OT_USER"
}

# Units to restart when an image changes.
ot_units_for_image() {
  case "$1" in
    llama-vulkan) printf '%s\n' ot-llm-core ot-llm-embed ;;
    gufo) printf '%s\n' ot-gufo ;;
    searxng) printf '%s\n' ot-searxng ;;
    browser) printf '%s\n' ot-browser ;;
  esac
}

# Fingerprint of the installed Quadlets and engine env files.
ot_units_fingerprint() {
  cat "$(ot_quadlet_dir)"/* "$(ot_engine_env_dir)"/* 2>/dev/null | ot_sha256 /dev/stdin
}

# Restart engines whose image or unit definitions changed, then core.
ot_update_restart() {
  local profile=$1 units_changed=$2
  shift 2
  local -A restart=()
  local u img
  if [[ "$units_changed" == 1 ]]; then
    while read -r u; do restart[$u]=1; done < <(ot_engine_units_for_profile "$profile")
  fi
  for img in "$@"; do
    while read -r u; do
      [[ -n "$u" ]] && restart[$u]=1
    done < <(ot_units_for_image "$img")
  done
  local active=()
  mapfile -t active < <(ot_engine_units_for_profile "$profile")
  active+=(ot-searxng ot-browser)
  for u in "${active[@]}"; do
    [[ -n "${restart[$u]:-}" ]] || continue
    ot_unit_has_quadlet "$u" || continue
    ot_user_systemctl restart --no-block "$u.service" || ot_warn "could not restart $u"
  done
  ot_user_systemctl restart opentruffle-core.service
}

ot_core_active() {
  ot_is_dry_run && return 0
  systemctl --user -M "${OT_USER}@" is-active --quiet opentruffle-core.service
}

# Apply VERSION from TARBALL (verified here). Returns 1 after a rollback.
ot_update_apply() {
  local version=$1 src=$2
  ot_valid_release_version "$version" || ot_die "invalid version '$version'"
  ot_pubkey_resolve || ot_die "no release signing key configured ($OT_PUBKEY_FILE missing)"

  local prev
  prev=$(ot_current_version || true)
  if [[ "$prev" == "$version" ]]; then
    ot_ok "already running $version"
    [[ -f "$(ot_update_staged_file)" ]] && ot_run rm -f "$(ot_update_staged_file)"
    return 0
  fi

  # Private copy so the (less privileged) owner of the download cannot swap it
  # between verification and extraction.
  local work tarball
  if ot_is_dry_run; then
    tarball=$src
  else
    work=$(mktemp -d /var/tmp/opentruffle-update.XXXXXX)
    tarball="$work/$(ot_release_asset_name "$version")"
    cat -- "$src" >"$tarball" || ot_die "cannot read $src"
    cat -- "$src.minisig" >"$tarball.minisig" || ot_die "cannot read $src.minisig"
  fi
  ot_minisign_verify "$tarball" "$tarball.minisig"
  ot_release_extract "$version" "$tarball"
  [[ -n "${work:-}" ]] && rm -rf "$work"

  local new_manifest profile images=() backup='' prev_node new_node fp_before fp_after
  new_manifest="$(ot_release_dir "$version")/release-manifest.json"
  profile=$(ot_config_profile)
  mapfile -t images < <(ot_images_for_profile "$profile")

  ot_heading "update $prev -> $version"
  if [[ -f "$(ot_db_path)" ]] || ot_is_dry_run; then
    backup=$(ot_backup_db "pre-update-${prev:-none}-to-$version-$(ot_timestamp)") || {
      ot_update_result false "$prev" "$version" "pre-update database backup failed"
      ot_die "pre-update database backup failed; nothing was changed"
    }
  fi
  ot_images_snapshot "${images[@]}"
  prev_node=$(readlink "$OT_OPT/node" 2>/dev/null || true)
  new_node=$(ot_manifest_query "$new_manifest" '.node.version' 2>/dev/null || printf '%s' "${OT_NODE_VERSION:-}")
  fp_before=$(ot_units_fingerprint)

  # The install phase runs in a child process so `set -e` and ot_die inside it
  # turn into a clean failure here (and a rollback) instead of exiting.
  local failure=''
  "$OT_SELF" __update-install "$version" "$profile" "$new_node" || failure="installing release $version failed"

  if [[ -z "$failure" ]]; then
    fp_after=$(ot_units_fingerprint)
    local changed=()
    mapfile -t changed < <(ot_images_changed "${images[@]}")
    ot_update_restart "$profile" "$([[ "$fp_before" != "$fp_after" ]] && echo 1 || echo 0)" "${changed[@]}" ||
      failure="restarting units failed"
  fi
  if [[ -z "$failure" ]]; then
    if ! ot_wait_core_healthy "$OT_UPDATE_HEALTH_TIMEOUT" || ! ot_core_active; then
      failure="core did not become healthy within ${OT_UPDATE_HEALTH_TIMEOUT}s"
    fi
  fi

  if [[ -z "$failure" ]]; then
    ot_update_result true "$prev" "$version"
    [[ -f "$(ot_update_staged_file)" ]] && ot_run rm -f "$(ot_update_staged_file)"
    ot_release_prune "$version" "$prev"
    [[ -n "$new_node" && -n "$prev_node" ]] && ot_node_prune "${prev_node#node-v}"
    ot_ok "updated to $version"
    return 0
  fi

  ot_err "$failure; rolling back to ${prev:-the previous state}"
  ot_update_rollback "$prev" "$backup" "$prev_node" "$profile" "${images[@]}"
  ot_update_result false "$prev" "$version" "$failure"
  [[ -f "$(ot_update_staged_file)" ]] && ot_run rm -f "$(ot_update_staged_file)"
  return 1
}

ot_update_rollback() {
  local prev=$1 backup=$2 prev_node=$3 profile=$4
  shift 4
  ot_user_systemctl stop opentruffle-core.service || true
  if [[ -n "$prev" && -d "$(ot_release_dir "$prev")" ]]; then
    ot_release_activate "$prev" >/dev/null
  fi
  if [[ -n "$prev_node" && -d "$OT_OPT/$prev_node" ]]; then
    ot_symlink_swap "$prev_node" "$OT_OPT/node"
  fi
  if [[ -n "$backup" ]]; then
    ot_restore_db "$backup" || ot_err "database restore failed; the backup is at $backup"
  fi
  ot_images_restore_previous "$@"
  "$OT_SELF" __units-install "$profile" || ot_err "reinstalling the previous units failed"
  ot_update_restart "$profile" 1 "$@" || true
  if ot_wait_core_healthy "$OT_UPDATE_HEALTH_TIMEOUT"; then
    ot_ok "rolled back to ${prev:-the previous release}"
  else
    ot_err "core is not healthy after the rollback; check: journalctl --user -M $OT_USER@ -u opentruffle-core"
  fi
}

# Child-process phase of ot_update_apply (install.sh __update-install).
ot_update_install_phase() {
  local version=$1 profile=$2 node=${3:-} manifest
  manifest="$(ot_release_dir "$version")/release-manifest.json"
  ot_images_ensure "$manifest" "$profile"
  [[ -z "$node" ]] || ot_node_install "$node" "$manifest"
  ot_user_systemctl stop opentruffle-core.service
  ot_release_activate "$version" >/dev/null
  ot_units_install "$OT_OPT/current/deploy"
  ot_profile_apply "$profile"
}

ot_update_apply_staged() {
  local version
  version=$(ot_update_staged_version)
  ot_update_apply "$version" "$(ot_update_dir)/$version/$(ot_release_asset_name "$version")"
}
