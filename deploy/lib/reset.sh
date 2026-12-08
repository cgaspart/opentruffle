# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: factory reset (spec §6.4, POST /system/factory-reset).
# Stops the units, wipes /var/lib/opentruffle (optionally keeping models/),
# regenerates the vault key and restarts core into onboarding. The config file,
# TLS material, VAPID keys, releases and images are kept.

ot_reset_guard_data_dir() {
  [[ "$OT_DATA" == /* && "$OT_DATA" != / && "$(basename "$OT_DATA")" == opentruffle* ]] ||
    ot_die "refusing to wipe unexpected data directory '$OT_DATA'"
}

ot_factory_reset() {
  local mode=$1 profile
  case "$mode" in keep-models | all) ;; *) ot_die "reset mode must be keep-models or all, got '$mode'" ;; esac
  ot_reset_guard_data_dir
  local what="all conversations, memories, apps, adapters and settings"
  [[ "$mode" == all ]] && what+=" and the downloaded models"
  ot_confirm "Factory reset erases $what. Continue?" n || ot_die "reset cancelled"
  # The profile the engines run (perhaps switched in Settings), read before
  # engines/ is wiped.
  profile=$(ot_active_profile)

  ot_heading "stopping units"
  ot_user_systemctl stop opentruffle-core.service ot-llm-core.service ot-llm-embed.service \
    ot-llm-rerank.service ot-gufo.service ot-searxng.service ot-browser.service || true
  local ids
  ids=$(ot_probe_as_user podman ps -aq --filter network=ot-apps 2>/dev/null || true)
  if [[ -n "$ids" ]]; then
    # shellcheck disable=SC2086 # one argument per container id
    ot_as_user podman rm -f $ids
  fi
  ot_run systemctl stop opentruffle-airgap.service || true
  if ot_have tailscale; then
    ot_run tailscale serve reset || true
  fi

  ot_heading "wiping $OT_DATA ($mode)"
  local entry name
  shopt -s dotglob nullglob
  for entry in "$OT_DATA"/*; do
    name=$(basename "$entry")
    case "$name" in
      .install-state) continue ;;
      models) [[ "$mode" == keep-models ]] && continue ;;
    esac
    ot_run rm -rf -- "$entry"
  done
  shopt -u dotglob nullglob
  ot_dirs_ensure

  ot_heading "regenerating the vault key"
  ot_vault_key_ensure 1

  # The engine launch environment, the boot chat engine and the recorded
  # profile were wiped with engines/. With the models kept, the profile's
  # engines come back as before; without them no chat engine is recorded, so
  # none starts at boot until the installer has downloaded the models again.
  if [[ "$mode" == keep-models ]]; then
    ot_profile_apply "$profile"
  else
    ot_state_clear models
    ot_engines_write_launch_env "$profile"
    ot_profile_persist "$profile"
  fi
  ot_rerank_config_sync

  ot_heading "restarting"
  local u
  if [[ "$mode" == all ]]; then
    ot_warn "models were deleted; engines stay stopped until you rerun: sudo $OT_OPT/current/deploy/install.sh"
  else
    while read -r u; do
      ot_user_systemctl start --no-block "$u.service" || true
    done < <(ot_profile_units "$profile")
  fi
  ot_user_systemctl start --no-block ot-searxng.service ot-browser.service || true
  ot_user_systemctl start opentruffle-core.service
  ot_ok "factory reset complete; open the PWA to start onboarding"
}
