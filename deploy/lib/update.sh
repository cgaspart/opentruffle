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
# Apply: verify, extract, online SQLite backup, snapshot images, then the NEW
# release's installer (`<release>/deploy/install.sh __update-install`, covered
# by the signature) pulls the new image digests, installs Node, stops core,
# swaps `current`, installs that release's units, pins its trainer image and
# rewrites the engine launch environment. Then restart, health check and the
# Dream smoke test (§4.7.3). Any failure before the health check passes
# restores the previous release (through the previous release's own
# installer), database, images and Node. The outcome is written to
# /var/lib/opentruffle/updates/last-result.json.
#
# `install.sh __update-install VERSION PROFILE NODE_VERSION` is an interface
# between releases: an older installer calls a newer one with these arguments.

: "${OT_UPDATE_HEALTH_TIMEOUT:=300}"

ot_update_dir() { printf '%s/updates' "$OT_DATA"; }
ot_update_staged_file() { printf '%s/staged' "$(ot_update_dir)"; }

# Version named in the staged file (validated: it becomes part of root paths).
ot_update_staged_version() {
  local f v
  f=$(ot_update_staged_file)
  [[ -f "$f" && ! -L "$f" ]] || ot_die "no staged update ($f)"
  v=$(ot_user_cat "$f" 2>/dev/null | head -c 64 | head -n 1 | tr -d '[:space:]')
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

# Write the outcome for core (Settings → System → Updates):
# {ok, from, to, error, dream_doctor: passed|failed|skipped|null, finished_at}
ot_update_result() {
  local ok=$1 from=$2 to=$3 error=${4:-} dream=${5:-}
  jq -n --argjson ok "$ok" --arg from "$from" --arg to "$to" --arg error "$error" --arg dream "$dream" \
    --argjson at "$(($(date +%s) * 1000))" \
    '{ok: $ok, from: $from, to: $to, error: (if $error == "" then null else $error end),
      dream_doctor: (if $dream == "" then null else $dream end), finished_at: $at}' |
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

# Fingerprint of the installed Quadlets, the packaged engine env files and the
# engine launch environment (comments ignored, so a file rewritten with the
# same settings by another writer does not count as a change).
ot_units_fingerprint() {
  local f
  for f in "$(ot_quadlet_dir)"/* "$(ot_engine_env_dir)"/* "$(ot_engines_dir)"/*.env; do
    [[ -f "$f" ]] || continue
    printf '%s\n' "$f"
    grep -v '^[[:space:]]*#' "$f" 2>/dev/null | LC_ALL=C sort || true
  done | ot_sha256 /dev/stdin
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

# The Dream smoke test after an update (§4.7.3): only where Dream can update
# weights. Never fatal: on failure `ot dream doctor` itself switches Dream to
# insights-only mode. Prints passed, failed or skipped.
ot_update_dream_doctor() {
  local profile=$1 enabled
  enabled=$(ot_toml_get dream enabled 2>/dev/null || true)
  if ! ot_dream_enabled || [[ "$enabled" == false ]] || [[ "$profile" != standard && "$profile" != lean ]]; then
    printf 'skipped'
    return 0
  fi
  if ot_cli dream doctor >&2; then
    printf 'passed'
  else
    ot_warn "the Dream smoke test failed after the update; Dream runs in insights-only mode (see Settings → Dream)"
    printf 'failed'
  fi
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
    ot_rm_file "$(ot_update_staged_file)"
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
  [[ -z "${work:-}" ]] || rm -rf "$work"

  local new_manifest profile images=() backup='' prev_node new_node fp_before fp_after installer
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

  # The new release installs itself: its units, Quadlets, polkit rule, engine
  # flags and deploy steps are what it was signed and tested with. It runs as
  # a child process, so `set -e` and ot_die in it turn into a clean failure
  # here (and a rollback) instead of exiting.
  installer="$(ot_release_dir "$version")/deploy/install.sh"
  if [[ ! -f "$installer" ]] && ot_is_dry_run; then
    printf '+ %s __update-install %s %s %s\n' "$installer" "$version" "$profile" "$new_node"
    installer=$OT_SELF
  fi
  local failure=''
  if [[ ! -f "$installer" ]]; then
    failure="release $version has no deploy/install.sh"
  else
    bash "$installer" __update-install "$version" "$profile" "$new_node" || failure="installing release $version failed"
  fi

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
    local dream_doctor
    dream_doctor=$(ot_update_dream_doctor "$profile")
    ot_update_result true "$prev" "$version" '' "$dream_doctor"
    ot_rm_file "$(ot_update_staged_file)"
    ot_release_prune "$version" "$prev"
    [[ -z "$new_node" || -z "$prev_node" ]] || ot_node_prune "${prev_node#node-v}"
    ot_ok "updated to $version"
    return 0
  fi

  ot_err "$failure; rolling back to ${prev:-the previous state}"
  ot_update_rollback "$prev" "$backup" "$prev_node" "$profile" "${images[@]}"
  ot_update_result false "$prev" "$version" "$failure"
  ot_rm_file "$(ot_update_staged_file)"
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
  # The previous release's installer puts back its own units, trainer image
  # pin and engine launch environment.
  "$OT_SELF" __units-install "$profile" || ot_err "reinstalling the previous units failed"
  ot_update_restart "$profile" 1 "$@" || true
  if ot_wait_core_healthy "$OT_UPDATE_HEALTH_TIMEOUT"; then
    ot_ok "rolled back to ${prev:-the previous release}"
  else
    ot_err "core is not healthy after the rollback; check: journalctl --user -M $OT_USER@ -u opentruffle-core"
  fi
}

# Child-process phase of ot_update_apply, run by the NEW release's installer
# (install.sh __update-install VERSION PROFILE NODE_VERSION).
ot_update_install_phase() {
  local version=$1 profile=$2 node=${3:-} manifest
  ot_valid_release_version "$version" || ot_die "invalid version '$version'"
  ot_valid_profile "$profile" || ot_die "invalid profile '$profile'"
  manifest="$(ot_release_dir "$version")/release-manifest.json"
  ot_images_ensure "$manifest" "$profile"
  [[ -z "$node" ]] || ot_node_install "$node" "$manifest"
  ot_user_systemctl stop opentruffle-core.service
  ot_release_activate "$version" >/dev/null
  ot_units_reinstall "$profile"
}

# Install the active release's units and re-pin what the release pins: its
# Quadlets and helpers, the Dream trainer image, and the engine launch
# environment for PROFILE (new engine flags ship with releases, §6.4). Used
# by updates and, from the previous release, by rollbacks.
ot_units_reinstall() {
  local profile=$1
  ot_units_install "$OT_OPT/current/deploy"
  ot_config_pin_trainer_image "$OT_OPT/current/release-manifest.json"
  ot_profile_apply "$profile"
}

ot_update_apply_staged() {
  local version
  version=$(ot_update_staged_version)
  ot_update_apply "$version" "$(ot_update_dir)/$version/$(ot_release_asset_name "$version")"
}
