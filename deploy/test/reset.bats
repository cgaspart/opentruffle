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
  write_test_manifest
  mkdir -p "$OT_DATA/models/core"
  echo weights >"$OT_DATA/models/core/core-00001-of-00002.gguf"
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
  # engines/ was wiped: launch environment and boot chat engine are rewritten.
  [ "$(engine_flag "$OT_DATA/engines/ot-llm-core.env" -m)" = /models/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf ]
  [ "$(engine_flag "$OT_DATA/engines/ot-llm-embed.env" -m)" = /models/embed/harrier-oss-v1-0.6b.Q8_0.gguf ]
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-llm-core ]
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
  # No chat engine starts at boot until the installer has the models again.
  [ ! -e "$OT_DATA/engines/chat-engine" ]
  [ -f "$OT_DATA/engines/ot-llm-core.env" ]
}

@test "the profile's chat engine and launch environment survive a reset" {
  ot_config_write max true "" 1
  run ot_factory_reset keep-models
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-gufo ]
  [ "$(env_value "$OT_DATA/engines/ot-gufo.env" OT_GUFO_MODEL)" = qwen3.8-flash-next ]
  [ ! -e "$OT_DATA/engines/ot-llm-core.disabled" ]
  [ ! -e "$OT_DATA/engines/ot-gufo.enabled" ]
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-gufo.service" "$STUB_LOG"
}

@test "a reset keeps the profile switched in Settings, not the toml's" {
  ot_engines_write_launch_env turbo >/dev/null 2>&1
  ot_chat_engine_set ot-gufo
  mkdir -p "$OT_DATA/models/rerank"
  echo w >"$OT_DATA/models/rerank/mxbai-rerank-large-v2.Q8_0.gguf"
  run ot_factory_reset keep-models
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-gufo ]
  [ "$(cat "$OT_DATA/engines/profile")" = turbo ]
  grep -qx 'profile = "turbo"' "$OT_CONFIG_FILE"
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-gufo.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-llm-rerank.service" "$STUB_LOG"
  run ! grep -q 'start --no-block ot-llm-core.service' "$STUB_LOG"
  [ "$(ot_toml_get engines rerank_url)" = http://127.0.0.1:7307 ]
  # --mode all deletes the reranker model too: core stops expecting it.
  run ot_factory_reset all
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  run ot_toml_get engines rerank_url
  [ "$status" -eq 1 ]
  [ "$(cat "$OT_DATA/engines/profile")" = turbo ]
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
