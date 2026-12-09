#!/usr/bin/env bats
# common.sh: dry-run aware mutations, install state, env files, versions.

load helpers

setup() {
  ot_test_root
  ot_load common
}

@test "ot_run executes normally and prints in dry-run mode" {
  ot_run touch "$TEST_ROOT/a"
  [ -f "$TEST_ROOT/a" ]
  OT_DRY_RUN=1
  run ot_run touch "$TEST_ROOT/b"
  [ "$status" -eq 0 ]
  [ "$output" = "+ touch $TEST_ROOT/b" ]
  [ ! -e "$TEST_ROOT/b" ]
}

@test "ot_quote quotes only what needs quoting" {
  [ "$(ot_quote a --b=c /x/y)" = "a --b=c /x/y" ]
  [ "$(ot_quote 'two words' "it's")" = "two\\ words it\\'s" ]
}

@test "ot_write_file writes atomically with the requested mode" {
  ot_write_file "$TEST_ROOT/dir/file" 0640 < <(printf 'hello\n')
  [ "$(cat "$TEST_ROOT/dir/file")" = hello ]
  [ "$(stat -c %a "$TEST_ROOT/dir/file")" = 640 ]
  [ "$OT_WRITE_CHANGED" = 1 ]
  [ -z "$(find "$TEST_ROOT/dir" -name '.ot-write.*')" ]
}

@test "ot_write_file is a no-op when content and mode match" {
  ot_write_file "$TEST_ROOT/f" 0644 < <(printf 'x\n')
  ot_write_file "$TEST_ROOT/f" 0644 < <(printf 'x\n')
  [ "$OT_WRITE_CHANGED" = 0 ]
  ot_write_file "$TEST_ROOT/f" 0600 < <(printf 'x\n')
  [ "$OT_WRITE_CHANGED" = 1 ]
  [ "$(stat -c %a "$TEST_ROOT/f")" = 600 ]
}

@test "ot_write_file preserves trailing newlines and empty content" {
  printf 'a\n\n\n' | ot_write_file "$TEST_ROOT/f"
  [ "$(wc -c <"$TEST_ROOT/f")" -eq 4 ]
  : | ot_write_file "$TEST_ROOT/empty"
  [ -f "$TEST_ROOT/empty" ]
  [ ! -s "$TEST_ROOT/empty" ]
}

@test "ot_write_file in dry-run prints the content, or hides secrets" {
  run env OT_DRY_RUN=1 bash -c "source '$DEPLOY_DIR/lib/common.sh'; printf 'line1\nline2\n' | ot_write_file '$TEST_ROOT/f' 0644"
  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "+ write $TEST_ROOT/f (mode 0644, root:root)" ]
  [ "${lines[1]}" = "  | line1" ]
  [ "${lines[2]}" = "  | line2" ]
  [ ! -e "$TEST_ROOT/f" ]
  run env OT_DRY_RUN=1 bash -c "source '$DEPLOY_DIR/lib/common.sh'; printf 'topsecret' | ot_write_file --secret '$TEST_ROOT/f' 0600"
  [[ "$output" == *"<secret, 9 bytes>"* ]]
  [[ "$output" != *topsecret* ]]
}

@test "ot_write_file never reads through a link the service user planted (container tier)" {
  ot_test_service_user
  ot_load user
  ot_dirs_ensure
  secret="$BATS_TEST_TMPDIR/root-only"
  printf 'same\n' >"$secret"
  chmod 0600 "$secret"
  ln -s "$secret" "$OT_DATA/engines/x.env"
  printf 'same\n' >"$BATS_TEST_TMPDIR/same"
  # Root comparing through the link would find "same" and leave the link; as
  # the user it cannot read it, so the file is (re)written as the user's own.
  ot_write_file "$OT_DATA/engines/x.env" 0644 ottest ottest <"$BATS_TEST_TMPDIR/same"
  [ "$OT_WRITE_CHANGED" = 1 ]
  [ ! -L "$OT_DATA/engines/x.env" ]
  [ "$(stat -c %U "$OT_DATA/engines/x.env")" = ottest ]
  [ "$(cat "$secret")" = same ]
  # Unchanged content and metadata, compared as the user: a no-op.
  ot_write_file "$OT_DATA/engines/x.env" 0644 ottest ottest <"$BATS_TEST_TMPDIR/same"
  [ "$OT_WRITE_CHANGED" = 0 ]
  ot_write_file "$OT_DATA/engines/x.env" 0640 ottest ottest <"$BATS_TEST_TMPDIR/same"
  [ "$OT_WRITE_CHANGED" = 1 ]
  [ "$(stat -c %a "$OT_DATA/engines/x.env")" = 640 ]
}

@test "state file: set, get, overwrite, clear; dry-run does not write" {
  [ -z "$(ot_state_get packages)" ]
  ot_state_set packages "done"
  ot_state_set kernel reboot-pending
  [ "$(ot_state_get packages)" = "done" ]
  [ "$(ot_state_get kernel)" = reboot-pending ]
  ot_state_set kernel "done"
  [ "$(ot_state_get kernel)" = "done" ]
  [ "$(grep -c '^kernel=' "$OT_STATE_FILE")" -eq 1 ]
  [ "$(stat -c %a "$OT_STATE_FILE")" = 600 ]
  ot_state_clear packages
  [ -z "$(ot_state_get packages)" ]
  OT_DRY_RUN=1
  run ot_state_set models "done"
  [ "$output" = "+ state models=done" ]
  OT_DRY_RUN=0
  [ -z "$(ot_state_get models)" ]
  # A link planted in place of the state file is ignored and replaced.
  rm "$OT_STATE_FILE"
  echo 'kernel=forged' >"$TEST_ROOT/elsewhere"
  ln -s "$TEST_ROOT/elsewhere" "$OT_STATE_FILE"
  [ -z "$(ot_state_get kernel 2>/dev/null)" ]
  ot_state_set kernel "done" 2>/dev/null
  [ ! -L "$OT_STATE_FILE" ]
  [ "$(cat "$TEST_ROOT/elsewhere")" = 'kernel=forged' ]
}

@test "env files: get handles comments, quotes and last-assignment-wins" {
  cat >"$TEST_ROOT/e.env" <<'EOF'
# OT_A=commented
OT_A=one
OT_B="quoted value"
OT_C=
OT_A=two
EOF
  [ "$(ot_env_get "$TEST_ROOT/e.env" OT_A)" = two ]
  [ "$(ot_env_get "$TEST_ROOT/e.env" OT_B)" = "quoted value" ]
  ot_env_get "$TEST_ROOT/e.env" OT_C
  [ -z "$(ot_env_get "$TEST_ROOT/e.env" OT_C)" ]
  run ot_env_get "$TEST_ROOT/e.env" OT_MISSING
  [ "$status" -eq 1 ]
}

@test "env files: set replaces every assignment once and keeps the rest" {
  printf '# header\nOT_X=1\nOT_Y=2\nOT_X=3\n' >"$TEST_ROOT/e.env"
  ot_env_set "$TEST_ROOT/e.env" OT_X "--lora /a --lora-init-without-apply"
  run cat "$TEST_ROOT/e.env"
  [ "${lines[0]}" = "# header" ]
  [ "${lines[1]}" = "OT_X=--lora /a --lora-init-without-apply" ]
  [ "${lines[2]}" = "OT_Y=2" ]
  [ "${#lines[@]}" -eq 3 ]
  ot_env_set "$TEST_ROOT/new.env" OT_Z z
  [ "$(cat "$TEST_ROOT/new.env")" = "OT_Z=z" ]
}

@test "env files: newline in a value is refused" {
  run ot_env_render_set "$TEST_ROOT/e.env" OT_X $'a\nb'
  [ "$status" -eq 1 ]
}

@test "ot_env_load exports values verbatim and rejects invalid lines" {
  printf 'OT_P=1.2.3\nOT_Q=a $(whoami) b\n' >"$TEST_ROOT/v.env"
  ot_env_load "$TEST_ROOT/v.env"
  [ "$OT_P" = 1.2.3 ]
  [ "$OT_Q" = 'a $(whoami) b' ]
  printf 'not a line\n' >"$TEST_ROOT/bad.env"
  run ot_env_load "$TEST_ROOT/bad.env"
  [ "$status" -eq 1 ]
}

@test "version comparison" {
  ot_version_ge 6.18.4 6.18.4
  ot_version_ge 6.18.10 6.18.4
  ot_version_ge 7.0.0 6.18.4
  run ! ot_version_ge 6.18.3 6.18.4
  ot_version_ge 1.106.10 1.106.4
  run ! ot_version_ge 1.98.0 1.106.4
}

@test "release versions compare by semver precedence: a pre-release is older than its release" {
  ot_version_newer 1.1.0 1.0.0
  ot_version_newer 1.0.10 1.0.9
  ot_version_newer 2.0.0 1.99.99
  run ! ot_version_newer 1.0.0 1.0.0
  run ! ot_version_newer 1.0.0 1.1.0
  # What sort -V gets backwards: 1.2.3-rc.1 comes BEFORE 1.2.3.
  ot_version_newer 1.2.3 1.2.3-rc.1
  run ! ot_version_newer 1.2.3-rc.1 1.2.3
  ot_version_newer 1.2.4-rc.1 1.2.3
  ot_version_newer 1.2.3-rc.2 1.2.3-rc.1
  ot_version_newer 1.2.3-rc.10 1.2.3-rc.9
  ot_version_newer 1.2.3-rc.1 1.2.3-beta.4
  ot_version_newer 1.2.3-rc.1.1 1.2.3-rc.1
  ot_version_newer 1.2.3-alpha 1.2.3-1
  run ! ot_version_newer 1.2.3-rc.1 1.2.3-rc.1
  run ! ot_version_newer 1.2.3-rc.1 1.2.3-rc.2
  # Leading zeros are numbers, not octal.
  ot_version_newer 1.0.09 1.0.8
  # Anything that is not a release version is never an upgrade.
  run ! ot_version_newer 9.9.9 none
  run ! ot_version_newer "" 1.0.0
  run ! ot_version_newer '../../etc' 1.0.0
}

@test "release version validation blocks path tricks" {
  ot_valid_release_version 1.2.3
  ot_valid_release_version 1.2.3-rc.1
  run ! ot_valid_release_version v1.2.3
  run ! ot_valid_release_version ../../etc
  run ! ot_valid_release_version "1.2.3/../x"
  run ! ot_valid_release_version ""
}

@test "ot_symlink_swap points the link atomically and is idempotent" {
  mkdir -p "$TEST_ROOT/r/1" "$TEST_ROOT/r/2"
  ot_symlink_swap 1 "$TEST_ROOT/r/current"
  [ "$(readlink "$TEST_ROOT/r/current")" = 1 ]
  ot_symlink_swap 2 "$TEST_ROOT/r/current"
  [ "$(readlink "$TEST_ROOT/r/current")" = 2 ]
  [ ! -e "$TEST_ROOT/r/current.new" ]
  OT_DRY_RUN=1
  run ot_symlink_swap 2 "$TEST_ROOT/r/current"
  [ -z "$output" ]
}

@test "ot_confirm: --yes answers yes, no TTY takes the default" {
  OT_ASSUME_YES=1 ot_confirm "go?"
  OT_ASSUME_YES=0 run ot_confirm "go?" n </dev/null
  [ "$status" -eq 1 ]
  OT_ASSUME_YES=0 run ot_confirm "go?" y </dev/null
  [ "$status" -eq 0 ]
}

@test "ot_existing_ancestor walks up to an existing directory" {
  [ "$(ot_existing_ancestor "$TEST_ROOT/a/b/c")" = "$TEST_ROOT" ]
  [ "$(ot_existing_ancestor /)" = / ]
}
