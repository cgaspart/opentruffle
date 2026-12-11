#!/usr/bin/env bats
# install.sh command line, the resumable step loop and the standalone bootstrap.

load helpers

setup() {
  ot_test_root
}

@test "--help prints the commands and exits 0" {
  run "$DEPLOY_DIR/install.sh" --help
  [ "$status" -eq 0 ]
  [[ "$output" == *"--dry-run"* ]]
  [[ "$output" == *"reboot required"* ]]
}

@test "usage errors exit 2" {
  run "$DEPLOY_DIR/install.sh" --bogus
  [ "$status" -eq 2 ]
  [[ "$output" == *"unknown option '--bogus'"* ]]
  run "$DEPLOY_DIR/install.sh" --profile huge
  [ "$status" -eq 2 ]
  [[ "$output" == *"invalid profile 'huge'"* ]]
  run "$DEPLOY_DIR/install.sh" update --version '1.0;rm'
  [ "$status" -eq 2 ]
  run "$DEPLOY_DIR/install.sh" frobnicate
  [ "$status" -eq 2 ]
  run "$DEPLOY_DIR/install.sh" airgap sideways
  [ "$status" -eq 2 ]
  run "$DEPLOY_DIR/install.sh" --dry-run reset
  [ "$status" -eq 2 ]
  [[ "$output" == *"--mode keep-models|all"* ]]
  run "$DEPLOY_DIR/install.sh" --dry-run profile huge
  [ "$status" -eq 2 ]
  # Options that take a value refuse a missing one instead of eating the next option.
  run "$DEPLOY_DIR/install.sh" --profile
  [ "$status" -eq 2 ]
  [[ "$output" == *"--profile needs a value"* ]]
  run "$DEPLOY_DIR/install.sh" --version --dry-run
  [ "$status" -eq 2 ]
  [[ "$output" == *"--version needs a value"* ]]
  run "$DEPLOY_DIR/install.sh" --dry-run=yes
  [ "$status" -eq 2 ]
  [[ "$output" == *"--dry-run does not take a value"* ]]
  run "$DEPLOY_DIR/install.sh" --profile=lean --help
  [ "$status" -eq 0 ]
}

@test "install options are remembered across the reboot and can be negated" {
  ot_load_all
  ot_options() {
    OT_KEEP_IOMMU=0 OT_NO_DREAM=0 OT_NO_LAN=0 OT_PROFILE='' OT_PROFILE_EXPLICIT=0
    OT_KEEP_IOMMU_SET=0 OT_NO_DREAM_SET=0 OT_NO_LAN_SET=0
    for a in "$@"; do
      case "$a" in
        --keep-iommu) OT_KEEP_IOMMU=1 OT_KEEP_IOMMU_SET=1 ;;
        --no-keep-iommu) OT_KEEP_IOMMU=0 OT_KEEP_IOMMU_SET=1 ;;
        --no-dream) OT_NO_DREAM=1 OT_NO_DREAM_SET=1 ;;
        --no-lan) OT_NO_LAN=1 OT_NO_LAN_SET=1 ;;
        --lan) OT_NO_LAN=0 OT_NO_LAN_SET=1 ;;
        --profile=*) OT_PROFILE=${a#*=} OT_PROFILE_EXPLICIT=1 ;;
      esac
    done
  }
  # First run (stops for the reboot).
  ot_options --keep-iommu --no-dream --no-lan --profile=turbo
  ot_options_resolve 1
  # The run after the reboot, without options.
  ot_options
  ot_options_resolve 1
  [ "$OT_KEEP_IOMMU" = 1 ] && [ "$OT_NO_DREAM" = 1 ] && [ "$OT_NO_LAN" = 1 ]
  [ "$OT_PROFILE" = turbo ]
  # Negations replace the remembered values.
  ot_options --no-keep-iommu --lan
  ot_options_resolve 1
  ot_options
  ot_options_resolve 1
  [ "$OT_KEEP_IOMMU" = 0 ] && [ "$OT_NO_LAN" = 0 ] && [ "$OT_NO_DREAM" = 1 ]
  # Once the config exists it owns the profile.
  mkdir -p "$(dirname "$OT_CONFIG_FILE")"
  echo 'profile = "lean"' >"$OT_CONFIG_FILE"
  ot_options
  ot_options_resolve 0
  [ -z "$OT_PROFILE" ]
  # Other commands read but never record.
  ot_options --keep-iommu
  ot_options_resolve 0
  ot_options
  ot_options_resolve 0
  [ "$OT_KEEP_IOMMU" = 0 ]
}

@test "kernel step: parameters that are still missing after the reboot stop the installer" {
  ot_load_all
  OT_SYSROOT="$TEST_ROOT/sys"
  mkdir -p "$OT_SYSROOT/proc/sys/kernel/random"
  echo "ro quiet" >"$OT_SYSROOT/proc/cmdline"
  ot_kernel_configure() { return "$OT_EXIT_REBOOT"; }
  echo boot-1 >"$OT_SYSROOT/proc/sys/kernel/random/boot_id"
  run ot_step_kernel
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  [ "$(ot_state_get kernel_reboot_boot_id)" = boot-1 ]
  # Same boot (rerun without rebooting): still asks for the reboot.
  run ot_step_kernel
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  # Rebooted, and the parameters are still not there: no endless reboot loop.
  echo boot-2 >"$OT_SYSROOT/proc/sys/kernel/random/boot_id"
  run ot_step_kernel
  [ "$status" -eq 1 ]
  [[ "$output" == *"still not active after the reboot"* ]]
  [ -z "$(ot_state_get kernel_reboot_boot_id)" ]
}

# An installed system for `install.sh profile`: units, config, a release
# manifest with both engine images, a manifest of models and a fake CLI.
profile_fixture() {
  ot_load_all
  ot_stub systemctl podman
  export OT_TEST_CORE_ACTIVE=1 OT_TEST_HF=1
  STUB_BODY_systemctl='[[ "$*" == *is-active* ]] && { [ "$OT_TEST_CORE_ACTIVE" = 1 ]; exit $?; }; exit 0'
  export STUB_BODY_systemctl
  ot_dirs_ensure
  ot_units_install "$DEPLOY_DIR" >/dev/null 2>&1
  ot_config_write standard true "" 0
  write_test_manifest
  mkdir -p "$OT_OPT/current" "$OT_OPT/node/bin"
  jq -n --arg d "sha256:$(printf '0%.0s' {1..64})" --arg g "sha256:$(printf '1%.0s' {1..64})" \
    '{images: {"llama-vulkan": {ref: "ghcr.io/opentruffle/llama-vulkan:b1", digest: $d},
               "gufo": {ref: "ghcr.io/opentruffle/gufo:1", digest: $g}}}' >"$OT_OPT/current/release-manifest.json"
  # `ot models pull` (the CLI runs on the release's Node): log it like a stub.
  printf '#!/bin/sh\necho "node $*" >>"$STUB_LOG"\n' >"$OT_OPT/node/bin/node"
  chmod +x "$OT_OPT/node/bin/node"
  # The reranker model is already there (no Hub access in tests).
  mkdir -p "$OT_DATA/models/rerank"
  echo w >"$OT_DATA/models/rerank/mxbai-rerank-large-v2.Q8_0.gguf"
  ot_profile_apply standard >/dev/null 2>&1
  : >"$STUB_LOG"
}

line_of() { grep -n -- "$1" "$STUB_LOG" | head -n 1 | cut -d: -f1; }

# A core answering on its control socket: curl is stubbed, and CONTROL_REPLY
# ("<status> <json>") is what POST /profile answers.
control_stub() {
  ot_stub curl
  export CONTROL_REPLY=${1:-'200 {"profile":"lean"}'}
  STUB_BODY_curl='case "$*" in
    *" POST "*"/profile"*) printf "%s\n%s" "${CONTROL_REPLY#* }" "${CONTROL_REPLY%% *}" ;;
    *) printf "{}\n200" ;;
  esac'
  export STUB_BODY_curl
}

@test "profile: a running core switches through its control socket and keeps running" {
  [ "$(id -u)" = 0 ] || skip "needs root (run through deploy/test/run.sh bats)"
  profile_fixture
  ot_rerank_config_sync >/dev/null 2>&1
  control_stub
  run "$DEPLOY_DIR/install.sh" --no-dream profile lean
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  grep -q -- "curl -sS --unix-socket $OT_DATA/run/control.sock --max-time 1800 -X POST" "$STUB_LOG"
  grep -q -- '--data-binary {"profile":"lean"} http://localhost/profile' "$STUB_LOG"
  # Core's supervisor swaps the engines; the installer neither stops core nor
  # touches the chat engines, and only moves the reranker (off in lean).
  run ! grep -q 'opentruffle-core.service' <(grep -v is-active "$STUB_LOG")
  run ! grep -q 'ot-llm-core.service' "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ stop ot-llm-rerank.service" "$STUB_LOG"
  # The downloads come first; the profile is recorded for the installer and the toml.
  [ "$(line_of 'models pull')" -lt "$(line_of 'POST')" ]
  grep -qx 'profile = "lean"' "$OT_CONFIG_FILE"
  [ "$(cat "$OT_DATA/engines/profile")" = lean ]

  # Back to standard, the reranker starts again. When the switch also changes
  # [engines] rerank_url (read at start), core is restarted after it; the
  # engines keep running.
  ot_config_unset engines rerank_url
  : >"$STUB_LOG"
  run "$DEPLOY_DIR/install.sh" --no-dream profile standard
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  grep -q -- '--data-binary {"profile":"standard"} http://localhost/profile' "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-llm-rerank.service" "$STUB_LOG"
  [ "$(ot_toml_get engines rerank_url)" = http://127.0.0.1:7307 ]
  [ "$(line_of 'POST')" -lt "$(line_of 'restart opentruffle-core.service')" ]
  run ! grep -q 'stop opentruffle-core.service' "$STUB_LOG"
}

@test "profile: when core refuses, nothing changes and the reranker follows the old profile" {
  [ "$(id -u)" = 0 ] || skip "needs root (run through deploy/test/run.sh bats)"
  profile_fixture
  control_stub '409 {"error":{"code":"profile_switch_failed","message":"cannot switch to the lean profile: missing core/x.gguf"}}'
  run "$DEPLOY_DIR/install.sh" --no-dream profile lean
  [ "$status" -eq 1 ]
  [[ "$output" == *"core could not switch to the lean profile: cannot switch to the lean profile: missing core/x.gguf"* ]]
  [[ "$output" == *"profile unchanged (standard)"* ]]
  grep -qx 'profile = "standard"' "$OT_CONFIG_FILE"
  [ "$(cat "$OT_DATA/engines/profile")" = standard ]
  # Stopped for the switch, started again for standard after the rollback.
  [ "$(line_of 'stop ot-llm-rerank.service')" -lt "$(line_of 'start --no-block ot-llm-rerank.service')" ]
  run ! grep -q 'opentruffle-core.service' <(grep -v is-active "$STUB_LOG")
}

# A core whose switch outlasts the POST /profile timeout: that request times
# out (curl exit 28), GET /status answers CONTROL_STATUS, and the follow-up
# POST /profile probes answer 409 profile_switch_running CONTROL_RUNNING times
# before 200.
slow_control_stub() {
  ot_stub curl
  export CONTROL_STATUS=$1 CONTROL_RUNNING=${2:-0} CONTROL_PROBES="$BATS_TEST_TMPDIR/probes"
  STUB_BODY_curl='case "$*" in
    *"--max-time 1800 -X POST"*"/profile"*) exit 28 ;;
    *" POST "*"/profile"*)
      n=$(cat "$CONTROL_PROBES" 2>/dev/null || echo 0)
      echo $((n + 1)) >"$CONTROL_PROBES"
      if ((n < CONTROL_RUNNING)); then
        printf "%s\n409" "{\"error\":{\"code\":\"profile_switch_running\",\"message\":\"a profile switch is already running\"}}"
      else
        printf "{\"profile\":\"lean\"}\n200"
      fi ;;
    *" GET "*"/status"*) printf "%s\n200" "$CONTROL_STATUS" ;;
    *) printf "{}\n200" ;;
  esac'
  export STUB_BODY_curl
  export OT_CONTROL_POLL_INTERVAL=0
}

@test "profile: a switch that outlasts the request is watched until core finishes it" {
  [ "$(id -u)" = 0 ] || skip "needs root (run through deploy/test/run.sh bats)"
  profile_fixture
  slow_control_stub '{"version":"1","profile":"lean","profile_error":null,"airgap":false}' 2
  run "$DEPLOY_DIR/install.sh" --no-dream profile lean
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"core is still switching to the lean profile"* ]]
  # Probed with short requests until core no longer reports the switch running.
  [ "$(cat "$BATS_TEST_TMPDIR/probes")" = 3 ]
  grep -q -- "--max-time 30 -X GET .*http://localhost/status" "$STUB_LOG"
  grep -qx 'profile = "lean"' "$OT_CONFIG_FILE"
  [ "$(cat "$OT_DATA/engines/profile")" = lean ]
  run ! grep -q 'start --no-block ot-llm-rerank.service' "$STUB_LOG"
}

@test "profile: a switch that outlasts the request and then fails leaves the old profile" {
  [ "$(id -u)" = 0 ] || skip "needs root (run through deploy/test/run.sh bats)"
  profile_fixture
  slow_control_stub '{"version":"1","profile":"standard","profile_error":"ot-llm-core did not become healthy","airgap":false}'
  run "$DEPLOY_DIR/install.sh" --no-dream profile lean
  [ "$status" -eq 1 ]
  [[ "$output" == *"core could not switch to the lean profile: ot-llm-core did not become healthy"* ]]
  [[ "$output" == *"profile unchanged (standard)"* ]]
  # No probe: the failure is in the status.
  [ ! -e "$BATS_TEST_TMPDIR/probes" ]
  grep -qx 'profile = "standard"' "$OT_CONFIG_FILE"
  [ "$(cat "$OT_DATA/engines/profile")" = standard ]
  [ "$(line_of 'stop ot-llm-rerank.service')" -lt "$(line_of 'start --no-block ot-llm-rerank.service')" ]
}

@test "profile: a switch core is still running is left to core: nothing else changes" {
  [ "$(id -u)" = 0 ] || skip "needs root (run through deploy/test/run.sh bats)"
  profile_fixture
  export OT_CONTROL_PROFILE_WAIT=0
  slow_control_stub '{"version":"1","profile":"lean","profile_error":null,"airgap":false}' 99
  run "$DEPLOY_DIR/install.sh" --no-dream profile lean
  [ "$status" -eq 1 ]
  [[ "$output" == *"core has not finished switching to the lean profile; nothing else was changed"* ]]
  [[ "$output" != *"profile unchanged"* ]]
  # Neither the toml nor the record claims a profile, and the reranker (off
  # for lean) is not started next to the loading engine.
  grep -qx 'profile = "standard"' "$OT_CONFIG_FILE"
  [ "$(cat "$OT_DATA/engines/profile")" = standard ]
  grep -qx "systemctl --user -M $OT_USER@ stop ot-llm-rerank.service" "$STUB_LOG"
  run ! grep -q 'start --no-block ot-llm-rerank.service' "$STUB_LOG"
  run ! grep -q 'opentruffle-core.service' <(grep -v is-active "$STUB_LOG")
}

@test "profile: a running core without a control socket (or --force) is stopped for the switch" {
  [ "$(id -u)" = 0 ] || skip "needs root (run through deploy/test/run.sh bats)"
  profile_fixture
  # No socket: core predates it, or is still starting.
  run "$DEPLOY_DIR/install.sh" --no-dream profile lean
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"does not answer on $OT_DATA/run/control.sock"* ]]
  grep -q "stop opentruffle-core.service" "$STUB_LOG"
  # lean: ot-llm-core restarted with the Q4 launch environment, Gufo and the
  # reranker stopped, embeddings (environment unchanged) left alone.
  grep -q "restart --no-block ot-llm-core.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ stop ot-gufo.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ stop ot-llm-rerank.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-llm-embed.service" "$STUB_LOG"
  run ! grep -q "restart --no-block ot-llm-embed" "$STUB_LOG"
  # Core ran before, so it is started again.
  grep -qx "systemctl --user -M $OT_USER@ start opentruffle-core.service" "$STUB_LOG"
  grep -qx 'profile = "lean"' "$OT_CONFIG_FILE"
  [ "$(cat "$OT_DATA/engines/profile")" = lean ]
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-llm-core ]
  [ "$(ot_active_profile)" = lean ]
  # The models are pulled before core is stopped.
  [ "$(line_of 'models pull')" -lt "$(line_of 'stop opentruffle-core.service')" ]

  # --force skips the socket even when core answers on it.
  control_stub
  : >"$STUB_LOG"
  run "$DEPLOY_DIR/install.sh" --no-dream profile standard --force
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  run ! grep -q '^curl' "$STUB_LOG"
  grep -q "stop opentruffle-core.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ start opentruffle-core.service" "$STUB_LOG"
  [ "$(ot_active_profile)" = standard ]
}

@test "profile: the old chat engine is stopped before the new one starts; a stopped core stays stopped" {
  [ "$(id -u)" = 0 ] || skip "needs root (run through deploy/test/run.sh bats)"
  profile_fixture
  export OT_TEST_CORE_ACTIVE=0
  run "$DEPLOY_DIR/install.sh" --no-dream profile max
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(line_of 'stop ot-llm-core.service')" -lt "$(line_of 'restart --no-block ot-gufo.service')" ]
  grep -qx "systemctl --user -M $OT_USER@ stop ot-llm-rerank.service" "$STUB_LOG" # off in max
  run ! grep -q "opentruffle-core.service" <(grep -v is-active "$STUB_LOG")
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-gufo ]
  [ "$(ot_active_profile)" = max ]
  # Back to standard: Gufo stopped first, then ot-llm-core and the reranker.
  : >"$STUB_LOG"
  run "$DEPLOY_DIR/install.sh" --no-dream profile standard
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(line_of 'stop ot-gufo.service')" -lt "$(line_of 'ot-llm-core.service')" ]
  grep -qx "systemctl --user -M $OT_USER@ start --no-block ot-llm-rerank.service" "$STUB_LOG"
  [ "$(ot_toml_get engines rerank_url)" = http://127.0.0.1:7307 ]
}

@test "operations that change the system refuse to run unprivileged" {
  local -a as_user=()
  if [ "$(id -u)" = 0 ]; then
    id -u nobody >/dev/null 2>&1 || skip "no unprivileged user to test with"
    as_user=(runuser -u nobody --)
  fi
  for cmd in backup lan-cert "airgap on" "airgap verify" "reset --mode all" "update --check"; do
    # shellcheck disable=SC2086 # split the command words
    run "${as_user[@]}" "$DEPLOY_DIR/install.sh" $cmd
    [ "$status" -eq 1 ] || { echo "$cmd: $output"; false; }
    [[ "$output" == *"root"* ]]
  done
}

@test "steps run in order, record progress and skip finished one-shot steps on resume" {
  ot_load_all
  OT_TEST_STEPS_LOG="$BATS_TEST_TMPDIR/steps"
  for s in "${OT_STEPS[@]}"; do
    eval "ot_step_$s() { echo $s >>\"\$OT_TEST_STEPS_LOG\"; }"
  done
  OT_DRY_RUN=0 OT_REDO=''
  ot_require_root() { :; }
  ot_install_main 2>/dev/null
  [ "$(tr '\n' ' ' <"$OT_TEST_STEPS_LOG")" = "${OT_STEPS[*]} " ]
  [ "$(ot_state_get finish)" = "done" ]
  : >"$OT_TEST_STEPS_LOG"
  run ot_install_main
  [[ "$output" == *"packages: already done (use --redo packages to run it again)"* ]]
  [[ "$output" == *"models: already done"* ]]
  run ! grep -qx packages "$OT_TEST_STEPS_LOG"
  grep -qx preflight "$OT_TEST_STEPS_LOG" # checks always run again
  grep -qx units "$OT_TEST_STEPS_LOG"
  : >"$OT_TEST_STEPS_LOG"
  OT_REDO=' models'
  ot_install_main 2>/dev/null
  grep -qx models "$OT_TEST_STEPS_LOG"
  run ! grep -qx packages "$OT_TEST_STEPS_LOG"
}

@test "a failing step stops the run and is retried next time" {
  ot_load_all
  OT_TEST_STEPS_LOG="$BATS_TEST_TMPDIR/steps"
  for s in "${OT_STEPS[@]}"; do
    eval "ot_step_$s() { echo $s >>\"\$OT_TEST_STEPS_LOG\"; }"
  done
  ot_step_images() { ot_die "image pull failed"; }
  ot_require_root() { :; }
  OT_DRY_RUN=0 OT_REDO=''
  run ot_install_main
  [ "$status" -ne 0 ]
  [ "$(ot_state_get config)" = "done" ]
  [ -z "$(ot_state_get images)" ]
  [ -z "$(ot_state_get units)" ]
}

@test "bootstrap: a lone install.sh describes itself in dry-run" {
  cp "$DEPLOY_DIR/install.sh" "$BATS_TEST_TMPDIR/install.sh"
  run bash "$BATS_TEST_TMPDIR/install.sh" --dry-run
  [ "$status" -eq 0 ]
  [[ "$output" == *"bootstrap (dry-run)"* ]]
  run bash -c "bash -s -- --dry-run <'$BATS_TEST_TMPDIR/install.sh'"
  [ "$status" -eq 0 ]
  [[ "$output" == *"bootstrap (dry-run)"* ]]
}

@test "bootstrap: refuses without a signing key" {
  [ "$(id -u)" = 0 ] || skip "the bootstrap checks root first"
  cp "$DEPLOY_DIR/install.sh" "$BATS_TEST_TMPDIR/install.sh"
  run env -u OT_MINISIGN_PUBKEY bash "$BATS_TEST_TMPDIR/install.sh"
  [ "$status" -eq 1 ]
  [[ "$output" == *"no release signing key"* ]]
}

@test "bootstrap: verifies, extracts and hands over to the release's installer" {
  [ "$(id -u)" = 0 ] || skip "the bootstrap needs root"
  ot_test_keys
  ot_stub apt-get dnf pacman omarchy-pkg-add
  asset=$(ot_test_release 1.0.0 "$BATS_TEST_TMPDIR/mirror")
  cp "$DEPLOY_DIR/install.sh" "$BATS_TEST_TMPDIR/install.sh"
  run bash "$BATS_TEST_TMPDIR/install.sh" status --version 1.0.0 --release-tarball "$asset" --pubkey "$KEY_DIR/pub"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"release 1.0.0 verified and extracted; starting its installer"* ]]
  [[ "$output" == *"release: not installed"* ]] # the extracted installer ran `status`
  [ "$(cat "$OT_OPT/releases/1.0.0/VERSION")" = 1.0.0 ]
  [ -x "$OT_OPT/releases/1.0.0/deploy/install.sh" ]
  [ -z "$(find "$OT_OPT/releases" -name '.extract.*')" ]
}

@test "bootstrap: a resumed install leaves the release it already extracted in place" {
  [ "$(id -u)" = 0 ] || skip "the bootstrap needs root"
  ot_test_keys
  ot_stub apt-get dnf pacman omarchy-pkg-add
  asset=$(ot_test_release 1.0.0 "$BATS_TEST_TMPDIR/mirror")
  cp "$DEPLOY_DIR/install.sh" "$BATS_TEST_TMPDIR/install.sh"
  run bash "$BATS_TEST_TMPDIR/install.sh" status --version 1.0.0 --release-tarball "$asset" --pubkey "$KEY_DIR/pub"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  # Core runs from this directory once installed: a second pass must not replace it.
  before=$(stat -c %i "$OT_OPT/releases/1.0.0")
  run bash "$BATS_TEST_TMPDIR/install.sh" status --version 1.0.0 --release-tarball "$asset" --pubkey "$KEY_DIR/pub"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"release 1.0.0 verified (already extracted)"* ]]
  [ "$(stat -c %i "$OT_OPT/releases/1.0.0")" = "$before" ]
  [ -z "$(find "$OT_OPT/releases" -name '.extract.*')" ]
}

@test "bootstrap: a tampered tarball is rejected before extraction" {
  [ "$(id -u)" = 0 ] || skip "the bootstrap needs root"
  ot_test_keys
  ot_stub apt-get dnf pacman omarchy-pkg-add
  asset=$(ot_test_release 1.0.0 "$BATS_TEST_TMPDIR/mirror")
  printf 'x' >>"$asset"
  cp "$DEPLOY_DIR/install.sh" "$BATS_TEST_TMPDIR/install.sh"
  run bash "$BATS_TEST_TMPDIR/install.sh" --version 1.0.0 --release-tarball "$asset" --pubkey "$KEY_DIR/pub"
  [ "$status" -eq 1 ]
  [[ "$output" == *"signature verification FAILED"* ]]
  [ ! -e "$OT_OPT/releases/1.0.0" ]
}
