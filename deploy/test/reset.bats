#!/usr/bin/env bats
# Factory reset (spec §6.4 / POST /system/factory-reset): what is wiped, what
# is kept and how the units come back.

load helpers

setup() {
  ot_test_root
  ot_load_all
  export OT_ASSUME_YES=1
  ot_stub systemctl tailscale podman systemd-creds
  STUB_BODY_systemd_creds='cat >/dev/null; printf "sealed-%s" "$RANDOM" >"${@: -1}"'
  export STUB_BODY_systemd_creds
  ot_dirs_ensure
  ot_units_install "$DEPLOY_DIR"
  ot_config_write standard true "" 0
  ot_vault_key_ensure
  ot_state_set preflight "done"
  ot_state_set models "done"
  # Some user data and models.
  echo db >"$OT_DATA/db/opentruffle.sqlite"
  echo adapter >"$OT_DATA/adapters/a.gguf"
  echo hidden >"$OT_DATA/.cache-marker"
  mkdir -p "$OT_DATA/models/core"
  echo weights >"$OT_DATA/models/core/core-00001-of-00002.gguf"
  echo weights >"$OT_DATA/models/core/core-00002-of-00002.gguf"
  mkdir -p "$OT_DATA/models/embed"
  echo weights >"$OT_DATA/models/embed/e.gguf"
  jq -n --arg r "$OT_DATA/models" '{files: [
    {role: "core", local_path: ($r + "/core/core-00002-of-00002.gguf")},
    {role: "core", local_path: ($r + "/core/core-00001-of-00002.gguf")},
    {role: "embed", local_path: ($r + "/embed/e.gguf")}
  ]}' >"$OT_DATA/models/manifest.json"
  : >"$STUB_LOG"
}

@test "keep-models wipes user data, keeps models and install state, restarts engines" {
  vault_before=$(cat "$OT_VAULT_CRED")
  run ot_factory_reset keep-models
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ ! -e "$OT_DATA/db/opentruffle.sqlite" ]
  [ ! -e "$OT_DATA/adapters/a.gguf" ]
  [ ! -e "$OT_DATA/.cache-marker" ]
  [ -d "$OT_DATA/db" ] && [ -d "$OT_DATA/adapters" ] # layout re-created
  [ -f "$OT_DATA/models/core/core-00001-of-00002.gguf" ]
  [ "$(ot_state_get preflight)" = "done" ]
  [ "$(ot_state_get models)" = "done" ]
  [ "$(cat "$OT_VAULT_CRED")" != "$vault_before" ] # new vault key
  [ "$(ot_env_get "$OT_DATA/engines/ot-llm-core.env" OT_CORE_MODEL)" = /models/core/core-00001-of-00002.gguf ]
  [ "$(ot_env_get "$OT_DATA/engines/ot-llm-embed.env" OT_EMBED_MODEL)" = /models/embed/e.gguf ]
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-llm-core.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ start opentruffle-core.service" "$STUB_LOG"
  grep -qx 'systemctl stop opentruffle-airgap.service' "$STUB_LOG"
  grep -qx 'tailscale serve reset' "$STUB_LOG"
  [ -f "$OT_CONFIG_FILE" ] # config, TLS and releases are not user data
}

@test "all also deletes the models and leaves the engines stopped" {
  run ot_factory_reset all
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ ! -e "$OT_DATA/models/core" ]
  [ -d "$OT_DATA/models" ]
  [ -z "$(ot_state_get models)" ]
  [ "$(ot_state_get preflight)" = "done" ]
  [[ "$output" == *"engines stay stopped"* ]]
  run ! grep -q 'start --no-block ot-llm-core.service' "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ start opentruffle-core.service" "$STUB_LOG"
}

@test "the profile's engine markers survive a reset" {
  ot_config_write max true "" 1
  run ot_factory_reset keep-models
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ -e "$OT_DATA/engines/ot-llm-core.disabled" ]
  [ -e "$OT_DATA/engines/ot-gufo.enabled" ]
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-gufo.service" "$STUB_LOG"
}

@test "unknown modes and unexpected data directories are refused" {
  run ot_factory_reset everything
  [ "$status" -eq 1 ]
  [[ "$output" == *"keep-models or all"* ]]
  OT_DATA=/
  run ot_factory_reset all
  [ "$status" -eq 1 ]
  [[ "$output" == *"refusing to wipe"* ]]
  OT_DATA="$BATS_TEST_TMPDIR/home"
  run ot_reset_guard_data_dir
  [ "$status" -eq 1 ]
}

@test "reset without --yes and without a terminal is cancelled" {
  OT_ASSUME_YES=0
  run ot_factory_reset keep-models </dev/null
  [ "$status" -eq 1 ]
  [[ "$output" == *"cancelled"* ]]
  [ -f "$OT_DATA/db/opentruffle.sqlite" ]
}

@test "dry-run reset lists the deletions without deleting" {
  OT_DRY_RUN=1
  run ot_factory_reset all
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"+ rm -rf -- $OT_DATA/db"* ]]
  [ -f "$OT_DATA/db/opentruffle.sqlite" ]
  [ -f "$OT_DATA/models/core/core-00001-of-00002.gguf" ]
}
