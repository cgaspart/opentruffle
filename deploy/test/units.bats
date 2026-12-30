#!/usr/bin/env bats
# Units: Quadlets, user/root units, polkit, Avahi, profiles and start order
# (§6.1 steps 10-11), plus air-gap helpers (§6.3).

load helpers

setup() {
  ot_test_root
  ot_load_all
  ot_stub systemctl tailscale
}

@test "units install puts every file where systemd and Quadlet look for it" {
  ot_units_install "$DEPLOY_DIR"
  for f in ot-llm-core.container ot-llm-embed.container ot-gufo.container ot-llm-rerank.container ot-apps.network; do
    cmp "$DEPLOY_DIR/quadlets/$f" "$OT_HOME/.config/containers/systemd/$f"
  done
  for f in llama-core.env llama-embed.env llama-rerank.env gufo.env; do
    cmp "$DEPLOY_DIR/engines/$f" "$OT_HOME/.config/opentruffle/engines/$f"
  done
  [ ! -e "$OT_HOME/.config/opentruffle/engines/versions.env" ]
  for f in opentruffle-core.service opentruffle-engines.service; do
    cmp "$DEPLOY_DIR/systemd/$f" "$OT_HOME/.config/systemd/user/$f"
    [ ! -e "$OT_SYSTEMD_SYSTEM_DIR/$f" ]
  done
  # Every other unit in deploy/systemd is a root unit (new ones included).
  for f in opentruffle-airgap.service opentruffle-airgap-status.service opentruffle-lan-mdns.service \
    opentruffle-update.service opentruffle-reset@.service opentruffle-tailscale-setup.service; do
    cmp "$DEPLOY_DIR/systemd/$f" "$OT_SYSTEMD_SYSTEM_DIR/$f"
  done
  [ "$(ot_root_units "$DEPLOY_DIR" | wc -l)" -eq "$(($(find "$DEPLOY_DIR/systemd" -name '*.service' | wc -l) - 2))" ]
  cmp "$DEPLOY_DIR/polkit/50-opentruffle.rules" "$OT_POLKIT_DIR/50-opentruffle.rules"
  cmp "$DEPLOY_DIR/systemd/opentruffle.avahi-service" "$OT_AVAHI_SERVICES_DIR/opentruffle.service"
  [ -x "$OT_BIN_DIR/ot" ]
  grep -qx 'systemctl daemon-reload' "$STUB_LOG"
  # The user manager regenerates the Quadlets and enables the user units.
  grep -qx "systemctl --user -M $OT_USER@ daemon-reload" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ enable opentruffle-core.service opentruffle-engines.service" "$STUB_LOG"
}

@test "units install removes files an older release installed but the new one dropped" {
  ot_units_install "$DEPLOY_DIR"
  [ "$(stat -c '%U %a' "$OT_ETC/installed-files")" = "root 644" ]
  echo "$OT_HOME/.config/containers/systemd/ot-legacy.container" >>"$OT_ETC/installed-files"
  touch "$OT_HOME/.config/containers/systemd/ot-legacy.container"
  touch "$OT_HOME/.config/containers/systemd/user-owned.container"
  ot_units_install "$DEPLOY_DIR"
  [ ! -e "$OT_HOME/.config/containers/systemd/ot-legacy.container" ]
  [ -e "$OT_HOME/.config/containers/systemd/user-owned.container" ]
  run ! grep -q ot-legacy "$OT_ETC/installed-files"
}

@test "a list in the service user's home (older releases) is never acted on, only removed" {
  ot_units_install "$DEPLOY_DIR"
  mkdir -p "$OT_HOME/.config/opentruffle"
  echo "$BATS_TEST_TMPDIR/precious" >"$OT_HOME/.config/opentruffle/installed-files"
  echo keep >"$BATS_TEST_TMPDIR/precious"
  ot_units_install "$DEPLOY_DIR"
  [ -f "$BATS_TEST_TMPDIR/precious" ]
  [ ! -e "$OT_HOME/.config/opentruffle/installed-files" ]
}

@test "quadlets shipped by other chunks are installed too" {
  src="$BATS_TEST_TMPDIR/deploy"
  cp -R "$DEPLOY_DIR" "$src"
  printf '[Container]\nContainerName=ot-extra\nImage=docker.io/library/alpine:3\n' >"$src/quadlets/ot-extra.container"
  ot_units_install "$src"
  [ -f "$OT_HOME/.config/containers/systemd/ot-extra.container" ]
  ot_unit_has_quadlet ot-extra
  # ot-searxng (connectors/web) and ot-browser (browser) ship in this tree.
  ot_unit_has_quadlet ot-searxng
  ot_unit_has_quadlet ot-browser
  run ! ot_unit_has_quadlet ot-missing
}

@test "profiles: standard and lean run llama.cpp, turbo and max run Gufo" {
  [ "$(ot_engine_units_for_profile standard | tr '\n' ' ')" = "ot-llm-core ot-llm-embed " ]
  [ "$(ot_engine_units_for_profile lean | tr '\n' ' ')" = "ot-llm-core ot-llm-embed " ]
  [ "$(ot_engine_units_for_profile turbo | tr '\n' ' ')" = "ot-gufo ot-llm-embed " ]
  [ "$(ot_engine_units_for_profile max | tr '\n' ' ')" = "ot-gufo ot-llm-embed " ]
  run ot_engine_units_for_profile huge
  [ "$status" -eq 1 ]
  # The reranker: standard and turbo, once its model is there.
  ot_profile_wants_rerank standard && ot_profile_wants_rerank turbo
  run ! ot_profile_wants_rerank lean
  run ! ot_profile_wants_rerank max
  [ "$(ot_profile_units standard | tr '\n' ' ')" = "ot-llm-core ot-llm-embed " ]
  mkdir -p "$OT_DATA/models/rerank"
  echo w >"$OT_DATA/models/rerank/qwen3-reranker-0.6b-q8_0.gguf"
  [ "$(ot_profile_units standard | tr '\n' ' ')" = "ot-llm-core ot-llm-embed ot-llm-rerank " ]
  [ "$(ot_profile_units turbo | tr '\n' ' ')" = "ot-gufo ot-llm-embed ot-llm-rerank " ]
  [ "$(ot_profile_units lean | tr '\n' ' ')" = "ot-llm-core ot-llm-embed " ]
}

@test "the boot chat engine and the launch environment follow the profile; old markers go" {
  ot_dirs_ensure
  ot_units_install "$DEPLOY_DIR"
  write_test_manifest
  touch "$OT_DATA/engines/ot-llm-core.disabled" "$OT_DATA/engines/ot-gufo.enabled" "$OT_DATA/engines/ot-llm-embed.disabled"
  ot_profile_apply max
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-gufo ]
  [ ! -e "$OT_DATA/engines/ot-llm-core.disabled" ]
  [ ! -e "$OT_DATA/engines/ot-gufo.enabled" ]
  [ ! -e "$OT_DATA/engines/ot-llm-embed.disabled" ]
  [ "$(env_value "$OT_DATA/engines/ot-gufo.env" OT_GUFO_MODEL)" = qwen3.8-flash-next ]
  [ "$(env_value "$OT_DATA/engines/ot-gufo.env" OT_GUFO_MODEL_PATH)" = /models/max/Qwen3.8-Flash-Next/UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf ]
  [ "$(env_value "$OT_DATA/engines/ot-gufo.env" OT_GUFO_DRAFT_PATH)" = /models/max/Qwen3.8-Flash-Next/draft/Qwen3.8-Flash-Next-DFlash2-Q4_K_M.gguf ]
  ot_profile_apply turbo
  [ "$(env_value "$OT_DATA/engines/ot-gufo.env" OT_GUFO_MODEL)" = qwen4-35b-a3b ]
  run ! env_value "$OT_DATA/engines/ot-gufo.env" OT_GUFO_DRAFT_PATH
  ot_profile_apply lean
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-llm-core ]
  [ "$(engine_flag "$OT_DATA/engines/ot-llm-core.env" -m)" = /models/core/Qwen4-35B-A3B/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf ]
  ot_profile_apply standard
  [ "$(engine_flag "$OT_DATA/engines/ot-llm-core.env" -m)" = /models/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf ]
  [ "$(stat -c '%U %a' "$OT_DATA/engines/ot-llm-core.env")" = "$OT_USER 640" ]
  run ot_profile_apply huge
  [ "$status" -eq 1 ]
}

@test "the profile is recorded for core and in opentruffle.toml" {
  ot_dirs_ensure
  write_test_manifest
  ot_config_write standard true "" 0
  ot_profile_apply turbo
  [ "$(cat "$OT_DATA/engines/profile")" = turbo ]
  [ "$(stat -c '%U %a' "$OT_DATA/engines/profile")" = "$OT_USER 644" ]
  grep -qx 'profile = "turbo"' "$OT_CONFIG_FILE"
  [ "$(ot_active_profile)" = turbo ]
}

@test "the active profile is what the engines run, not what opentruffle.toml says" {
  ot_dirs_ensure
  write_test_manifest
  ot_config_write standard true "" 0
  # Nothing recorded yet: the toml.
  [ "$(ot_active_profile)" = standard ]
  # Core's supervisor switched in Settings (it cannot write the toml): the
  # chat engine records itself and runs with the profile's launch environment.
  for p in turbo max lean standard; do
    ot_engines_write_launch_env "$p" >/dev/null 2>&1
    ot_chat_engine_set "$(ot_profile_chat_unit "$p")"
    [ "$(ot_active_profile)" = "$p" ] || { echo "$p: $(ot_active_profile)"; false; }
  done
  grep -qx 'profile = "standard"' "$OT_CONFIG_FILE"
  # A stale engines/profile loses against the running engines...
  echo lean >"$OT_DATA/engines/profile"
  ot_engines_write_launch_env max >/dev/null 2>&1
  ot_chat_engine_set ot-gufo
  [ "$(ot_active_profile)" = max ]
  # ...and is used when the engines cannot tell (no launch environment).
  rm "$OT_DATA/engines/ot-gufo.env"
  [ "$(ot_active_profile)" = lean ]
  echo bogus >"$OT_DATA/engines/profile"
  [ "$(ot_active_profile)" = standard ]
}

@test "engine switch: the other profile's engines stop (waited for) before the new ones start" {
  ot_dirs_ensure
  ot_units_install "$DEPLOY_DIR"
  write_test_manifest
  ot_profile_apply standard >/dev/null 2>&1
  ot_profile_apply max >/dev/null 2>&1
  : >"$STUB_LOG"
  ot_engines_switch max
  run stub_calls
  expected=(
    "systemctl --user -M $OT_USER@ stop ot-llm-core.service"
    "systemctl --user -M $OT_USER@ stop ot-llm-rerank.service"
    "systemctl --user -M $OT_USER@ restart --no-block ot-gufo.service"
    "systemctl --user -M $OT_USER@ start --no-block ot-llm-embed.service"
  )
  [ "${#lines[@]}" -eq "${#expected[@]}" ] || { echo "$output"; false; }
  for i in "${!expected[@]}"; do
    [ "${lines[$i]}" = "${expected[$i]}" ]
  done
  # Same profile again: nothing changed, nothing is restarted.
  ot_profile_apply max >/dev/null 2>&1
  : >"$STUB_LOG"
  ot_engines_switch max
  run ! grep -q restart "$STUB_LOG"
}

@test "start: root helpers, tailscale operator, then user units in order" {
  ot_dirs_ensure
  ot_units_install "$DEPLOY_DIR"
  : >"$STUB_LOG"
  ot_units_start standard true
  run stub_calls
  expected=(
    "systemctl daemon-reload"
    "systemctl enable opentruffle-airgap.service"
    "systemctl enable --now avahi-daemon.service"
    "systemctl enable opentruffle-lan-mdns.service"
    "systemctl restart opentruffle-lan-mdns.service"
    "systemctl enable --now tailscaled.service"
    "tailscale set --operator=$OT_USER"
    "systemctl --user -M $OT_USER@ daemon-reload"
    "systemctl --user -M $OT_USER@ enable --now podman.socket"
    "systemctl --user -M $OT_USER@ stop ot-gufo.service"
    "systemctl --user -M $OT_USER@ stop ot-llm-rerank.service"
    "systemctl --user -M $OT_USER@ start --no-block ot-llm-core.service"
    "systemctl --user -M $OT_USER@ start --no-block ot-llm-embed.service"
    "systemctl --user -M $OT_USER@ start --no-block ot-searxng.service"
    "systemctl --user -M $OT_USER@ start --no-block ot-browser.service"
    "systemctl --user -M $OT_USER@ restart opentruffle-core.service"
  )
  [ "${#lines[@]}" -eq "${#expected[@]}" ]
  for i in "${!expected[@]}"; do
    [ "${lines[$i]}" = "${expected[$i]}" ]
  done
}

@test "start: air-gap rules are reloaded when the marker exists; --no-lan disables mDNS" {
  ot_dirs_ensure
  ot_units_install "$DEPLOY_DIR"
  touch "$OT_DATA/airgap.on"
  : >"$STUB_LOG"
  ot_units_start turbo false
  grep -qx 'systemctl restart opentruffle-airgap.service' "$STUB_LOG"
  grep -qx 'systemctl disable --now opentruffle-lan-mdns.service' "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-gufo.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ stop ot-llm-core.service" "$STUB_LOG"
  run ! grep -q 'avahi-daemon' "$STUB_LOG"
}

@test "start: the reranker runs in standard and turbo once its model is there" {
  ot_dirs_ensure
  ot_units_install "$DEPLOY_DIR"
  mkdir -p "$OT_DATA/models/rerank"
  echo w >"$OT_DATA/models/rerank/qwen3-reranker-0.6b-q8_0.gguf"
  : >"$STUB_LOG"
  ot_units_start turbo true
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-llm-rerank.service" "$STUB_LOG"
  : >"$STUB_LOG"
  ot_units_start lean true
  grep -qx "systemctl --user -M $OT_USER@ stop ot-llm-rerank.service" "$STUB_LOG"
  run ! grep -q "start --no-block ot-llm-rerank" "$STUB_LOG"
}

@test "core health wait succeeds when /api/auth/status answers and times out otherwise" {
  ot_stub curl
  STUB_BODY_curl='[ "${HEALTH_OK:-0}" = 1 ]; exit $?'
  export STUB_BODY_curl HEALTH_OK=1
  ot_wait_core_healthy 5
  grep -q 'http://127.0.0.1:7300/api/auth/status' "$STUB_LOG"
  HEALTH_OK=0
  run ot_wait_core_healthy 1
  [ "$status" -eq 1 ]
}

@test "ot-browser.container uses valid Quadlet key RunInit=true (Podman 5/6)" {
  grep -qx 'RunInit=true' "$DEPLOY_DIR/quadlets/ot-browser.container"
  run ! grep -qx 'Init=true' "$DEPLOY_DIR/quadlets/ot-browser.container"
  local q
  if q=$(ot_quadlet_binary 2>/dev/null); then
    run env QUADLET_UNIT_DIRS="$DEPLOY_DIR/quadlets" "$q" -dryrun -user
    [ "$status" -eq 0 ] || { echo "$output"; false; }
  fi
}

@test "ufw firewall sync opens :7443 to RFC 1918 LANs when UFW is enabled and closes on --no-lan" {
  ot_stub ufw
  mkdir -p "$(dirname "$OT_UFW_CONF")"
  printf 'ENABLED=yes\n' >"$OT_UFW_CONF"
  ot_firewall_sync true
  grep -qx 'ufw allow in proto tcp from 10.0.0.0/8 to any port 7443 comment opentruffle-lan' "$STUB_LOG"
  grep -qx 'ufw allow in proto tcp from 172.16.0.0/12 to any port 7443 comment opentruffle-lan' "$STUB_LOG"
  grep -qx 'ufw allow in proto tcp from 192.168.0.0/16 to any port 7443 comment opentruffle-lan' "$STUB_LOG"

  : >"$STUB_LOG"
  ot_firewall_sync false
  grep -qx 'ufw --force delete allow in proto tcp from 10.0.0.0/8 to any port 7443' "$STUB_LOG"
  grep -qx 'ufw --force delete allow in proto tcp from 192.168.0.0/16 to any port 7443' "$STUB_LOG"

  # Disabled UFW: no-op.
  printf 'ENABLED=no\n' >"$OT_UFW_CONF"
  : >"$STUB_LOG"
  ot_firewall_sync true
  [ -z "$(stub_calls)" ]
}

@test "airgap: the unit follows nftables.service and orders after ufw.service" {
  # Static check only: a real systemd is needed to see the restart happen (container tier).
  local unit="$DEPLOY_DIR/systemd/opentruffle-airgap.service"
  # Restarted with nftables and ordered after it, so the table is loaded again after the flush.
  grep -qx 'PartOf=nftables.service' "$unit"
  grep -Eq '^After=(.* )?nftables\.service( |$)' "$unit"
  grep -Eq '^After=(.* )?ufw\.service( |$)' "$unit"
  # `systemctl reload nftables` flushes too; a propagated reload needs an ExecReload to run.
  grep -qx 'ReloadPropagatedFrom=nftables.service' "$unit"
  [ "$(grep -c '^ExecReload=' "$unit")" -eq 1 ]
  # The reload loads the same ruleset as the start (the file replaces the table atomically).
  [ "$(sed -n 's/^ExecReload=//p' "$unit")" = "$(sed -n 's/^ExecStart=//p' "$unit")" ]
  grep -q '^delete table inet opentruffle_airgap$' "$DEPLOY_DIR/nftables/airgap.nft"
}

@test "airgap: status JSON from the nft counter" {
  ot_nft() { cat "$FIXTURES/nft-counter.json"; }
  run ot_airgap_status_json
  [ "$(jq -r .loaded <<<"$output")" = true ]
  [ "$(jq -r .packets <<<"$output")" = 42 ]
  [ "$(jq -r .bytes <<<"$output")" = 2520 ]
  [[ "$(jq -r .checked_at <<<"$output")" =~ ^[0-9]{13}$ ]]
}

@test "airgap: an absent table reports loaded=false" {
  ot_nft() { echo "Error: No such file or directory" >&2; return 1; }
  run ot_airgap_status_json
  [ "$output" = "$(printf '{"loaded":false,"packets":0,"bytes":0,"checked_at":%s}' "$(jq -r .checked_at <<<"$output")")" ]
}

@test "airgap: status-json entry point writes the file atomically" {
  ot_stub nft
  STUB_BODY_nft="cat '$FIXTURES/nft-counter.json'"
  export STUB_BODY_nft
  run "$DEPLOY_DIR/lib/airgap.sh" status-json "$BATS_TEST_TMPDIR/status.json"
  [ "$status" -eq 0 ]
  [ "$(jq -r .packets "$BATS_TEST_TMPDIR/status.json")" = 42 ]
  [ "$(stat -c %a "$BATS_TEST_TMPDIR/status.json")" = 644 ]
  run "$DEPLOY_DIR/lib/airgap.sh" bogus
  [ "$status" -eq 1 ]
}

@test "airgap on/off: a running core is told over its control socket instead of restarted" {
  ot_dirs_ensure
  ot_stub curl
  STUB_BODY_curl='printf "{\"on\":true}\n200"'
  export STUB_BODY_curl
  ot_airgap_on
  [ -e "$OT_DATA/airgap.on" ]
  grep -qx 'systemctl start opentruffle-airgap.service' "$STUB_LOG"
  grep -q -- "--unix-socket $OT_DATA/run/control.sock" "$STUB_LOG"
  grep -q -- '--data-binary {"on":true,"sync_only":true} http://localhost/airgap' "$STUB_LOG"
  # The marker and the rules come first, so core reconciles with the new state.
  [ "$(grep -n 'opentruffle-airgap.service' "$STUB_LOG" | head -n 1 | cut -d: -f1)" -lt "$(grep -n -- '--unix-socket' "$STUB_LOG" | head -n 1 | cut -d: -f1)" ]
  ot_airgap_off
  grep -q -- '--data-binary {"on":false,"sync_only":true} http://localhost/airgap' "$STUB_LOG"
  run ! grep -q 'restart opentruffle-core.service' "$STUB_LOG"
}

@test "airgap: core answering with an error is restarted so it reads the marker" {
  ot_dirs_ensure
  ot_stub curl
  STUB_BODY_curl='printf "{\"error\":{\"code\":\"internal\",\"message\":\"boom\"}}\n500"'
  export STUB_BODY_curl
  run ot_airgap_on
  [ "$status" -eq 0 ]
  [[ "$output" == *"core did not take the air-gap change: boom"* ]]
  grep -qx "systemctl --user -M $OT_USER@ restart opentruffle-core.service" "$STUB_LOG"
}

@test "airgap on/off: marker, unit, tailscale, and a core without a control socket restarted" {
  ot_dirs_ensure
  ot_airgap_on
  [ -e "$OT_DATA/airgap.on" ]
  grep -qx 'systemctl start opentruffle-airgap.service' "$STUB_LOG"
  grep -qx 'tailscale down' "$STUB_LOG"
  [ "$(grep -cx "systemctl --user -M $OT_USER@ restart opentruffle-core.service" "$STUB_LOG")" -eq 1 ]
  ot_airgap_off
  [ ! -e "$OT_DATA/airgap.on" ]
  grep -qx 'systemctl stop opentruffle-airgap.service' "$STUB_LOG"
  [ "$(grep -cx "systemctl --user -M $OT_USER@ restart opentruffle-core.service" "$STUB_LOG")" -eq 2 ]
}

@test "airgap on/off leaves a stopped core stopped" {
  ot_dirs_ensure
  STUB_BODY_systemctl='[[ "$*" == *is-active* ]] && exit 3; exit 0'
  export STUB_BODY_systemctl
  ot_stub curl
  ot_airgap_on
  ot_airgap_off
  run ! grep -q 'restart opentruffle-core.service' "$STUB_LOG"
  # A stopped core reads the marker when it starts; nothing to tell it.
  run ! grep -q '^curl' "$STUB_LOG"
}

@test "airgap.nft passes nft --check (needs root, nft and CAP_NET_ADMIN)" {
  [ "${OT_TEST_SYSTEM:-0}" = 1 ] || skip "set OT_TEST_SYSTEM=1 (container tier) to run"
  command -v nft >/dev/null || skip "nft not installed"
  id -u opentruffle >/dev/null 2>&1 || useradd --system opentruffle
  run nft --check -f "$DEPLOY_DIR/nftables/airgap.nft"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
}

@test "airgap.nft loads, counts and drops egress for the service user only" {
  [ "${OT_TEST_SYSTEM:-0}" = 1 ] || skip "set OT_TEST_SYSTEM=1 (container tier) to run"
  command -v nft >/dev/null || skip "nft not installed"
  id -u opentruffle >/dev/null 2>&1 || useradd --system opentruffle
  nft -f "$DEPLOY_DIR/nftables/airgap.nft" || skip "cannot load nftables here"
  # Loading twice is idempotent (declare + delete + define).
  nft -f "$DEPLOY_DIR/nftables/airgap.nft"
  [ "$(nft list tables | grep -c opentruffle_airgap)" -eq 1 ]
  run timeout 3 runuser -u opentruffle -- bash -c 'exec 3<>/dev/tcp/192.0.2.1/443'
  [ "$status" -ne 0 ]
  json=$(ot_airgap_status_json)
  [ "$(jq -r .loaded <<<"$json")" = true ]
  before=$(jq -r .packets <<<"$json")
  [ "$before" -ge 1 ]
  # Local DNS (127.0.0.53:53) is also dropped and counted (blocks DNS exfiltration).
  run timeout 3 runuser -u opentruffle -- bash -c 'exec 3<>/dev/tcp/127.0.0.53/53'
  [ "$status" -ne 0 ]
  after=$(ot_airgap_status_json | jq -r .packets)
  [ "$after" -gt "$before" ]
  nft delete table inet opentruffle_airgap
}
