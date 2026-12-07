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
}

@test "operations that change the system refuse to run unprivileged" {
  local -a as_user=()
  if [ "$(id -u)" = 0 ]; then
    id -u nobody >/dev/null 2>&1 || skip "no unprivileged user to test with"
    as_user=(runuser -u nobody --)
  fi
  for cmd in backup lan-cert "airgap on" "reset --mode all" "update --check"; do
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
  ot_stub apt-get dnf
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

@test "bootstrap: a tampered tarball is rejected before extraction" {
  [ "$(id -u)" = 0 ] || skip "the bootstrap needs root"
  ot_test_keys
  ot_stub apt-get dnf
  asset=$(ot_test_release 1.0.0 "$BATS_TEST_TMPDIR/mirror")
  printf 'x' >>"$asset"
  cp "$DEPLOY_DIR/install.sh" "$BATS_TEST_TMPDIR/install.sh"
  run bash "$BATS_TEST_TMPDIR/install.sh" --version 1.0.0 --release-tarball "$asset" --pubkey "$KEY_DIR/pub"
  [ "$status" -eq 1 ]
  [[ "$output" == *"signature verification FAILED"* ]]
  [ ! -e "$OT_OPT/releases/1.0.0" ]
}
