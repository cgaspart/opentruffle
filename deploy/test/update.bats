#!/usr/bin/env bats
# Updates with automatic rollback (spec §6.4), driven end to end against a
# temporary root: real minisign, tar/zstd, symlinks, env files and SQLite
# backups; podman, systemctl and the health check are recording stubs.

load helpers

setup() {
  [ "$(id -u)" = 0 ] || skip "update tests need root (run them through deploy/test/run.sh bats)"
  ot_test_root
  ot_load_all
  ot_test_keys
  MIRROR="$BATS_TEST_TMPDIR/mirror"
  mkdir -p "$MIRROR"
  export OT_RELEASE_BASE_URL="file://$MIRROR" OT_UPDATE_HEALTH_TIMEOUT=2 HEALTH_OK=1
  cp "$KEY_DIR/pub" "$OT_PUBKEY_FILE"

  # Each release pins its own Dream trainer build (digest aaa… for 1.0.0, bbb… for 1.1.0).
  local trainer='.images["dream-trainer"] = {ref: ("ghcr.io/opentruffle/dream-trainer:" + .version),
    digest: ("sha256:" + ((if .version == "1.0.0" then "a" else "b" end) * 64))}'
  ot_test_release 1.0.0 "$MIRROR" "$trainer" >/dev/null
  ot_test_release 1.1.0 "$MIRROR" "$trainer" >/dev/null

  # Fake Node runtime already installed at the manifest's version. It logs the
  # `ot` commands it runs and fails `ot dream doctor` when DREAM_FAIL=1.
  mkdir -p "$OT_OPT/node-v26.14.0/bin"
  cat >"$OT_OPT/node-v26.14.0/bin/node" <<'EOF'
#!/bin/sh
case "$*" in
  --version) echo v26.14.0 ;;
  *"dream doctor"*)
    echo "$*" >>"$NODE_LOG"
    [ "${DREAM_FAIL:-0}" = 1 ] && exit 1
    ;;
  *) echo "$*" >>"$NODE_LOG"; echo v26.14.0 ;;
esac
exit 0
EOF
  chmod +x "$OT_OPT/node-v26.14.0/bin/node"
  ln -s node-v26.14.0 "$OT_OPT/node"
  export NODE_LOG="$BATS_TEST_TMPDIR/node.log"

  install_stubs

  # An installed 1.0.0 with its images, config and a database.
  ot_pubkey_resolve
  ot_release_extract 1.0.0 "$(ot_release_download 1.0.0)"
  ot_release_activate 1.0.0 >/dev/null
  ot_dirs_ensure
  ot_units_install "$OT_OPT/current/deploy"
  ot_images_ensure "$OT_OPT/current/release-manifest.json" standard
  ot_config_write standard true "" 0 "$(ot_manifest_image_ref "$OT_OPT/current/release-manifest.json" dream-trainer)"
  sqlite3 "$OT_DATA/db/opentruffle.sqlite" "CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('original');"
  : >"$STUB_LOG"
}

trainer_pin() { ot_toml_get dream trainer_image; }

install_stubs() {
  export PODMAN_STATE="$BATS_TEST_TMPDIR/podman"
  mkdir -p "$PODMAN_STATE"
  ot_stub podman systemctl curl tailscale
  # podman: a tiny image store keyed by tag; image inspect prints the digest.
  STUB_BODY_podman='
    key() { printf "%s" "$1" | tr "/:@" "___"; }
    case "$1 $2" in
      "image inspect") f="$PODMAN_STATE/$(key "$5")"; [ -f "$f" ] && cat "$f" && echo || exit 1 ;;
      "pull --quiet") ;;
      "tag "*)
        if [[ "$2" == *@* ]]; then d=${2#*@}; else d=$(cat "$PODMAN_STATE/$(key "$2")") || exit 1; fi
        printf "%s" "$d" >"$PODMAN_STATE/$(key "$3")" ;;
    esac'
  # systemctl: restarting core on the new release "migrates" the database.
  STUB_BODY_systemctl='
    if [[ "$*" == *"restart opentruffle-core.service"* && "$(readlink "$OT_OPT/current")" == releases/1.1.0 ]]; then
      sqlite3 "$OT_DATA/db/opentruffle.sqlite" "UPDATE t SET v = '\''migrated'\''"
    fi'
  STUB_BODY_curl='
    if [[ "$*" == *127.0.0.1:7300* ]]; then [ "$HEALTH_OK" = 1 ]; exit $?; fi
    exec /usr/bin/curl "$@"'
  export STUB_BODY_podman STUB_BODY_systemctl STUB_BODY_curl
}

local_digest() { cat "$PODMAN_STATE/$(printf '%s' "localhost/opentruffle/$1:${2:-current}" | tr '/:@' '___')"; }
db_value() { sqlite3 "$OT_DATA/db/opentruffle.sqlite" 'SELECT v FROM t'; }
manifest_digest() { jq -r --arg n "$2" '.images[$n].digest' "$OT_OPT/releases/$1/release-manifest.json"; }

stage_update() {
  mkdir -p "$OT_DATA/updates/$1"
  cp "$MIRROR/v$1/opentruffle-$1-linux-x64.tar.zst"* "$OT_DATA/updates/$1/"
  echo "$1" >"$OT_DATA/updates/staged"
}

@test "update applies a signed release: images, current, units, restart, result" {
  run ot_update_apply 1.1.0 "$MIRROR/v1.1.0/opentruffle-1.1.0-linux-x64.tar.zst"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(readlink "$OT_OPT/current")" = releases/1.1.0 ]
  [ "$(local_digest llama-vulkan)" = "$(manifest_digest 1.1.0 llama-vulkan)" ]
  [ "$(local_digest llama-vulkan previous)" = "$(manifest_digest 1.0.0 llama-vulkan)" ]
  [ "$(jq -r .ok "$OT_DATA/updates/last-result.json")" = true ]
  [ "$(jq -r .from "$OT_DATA/updates/last-result.json")" = 1.0.0 ]
  [ "$(jq -r .to "$OT_DATA/updates/last-result.json")" = 1.1.0 ]
  ls "$OT_DATA/backups"/pre-update-1.0.0-to-1.1.0-*.sqlite.zst
  grep -qx "systemctl --user -M $OT_USER@ stop opentruffle-core.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ restart --no-block ot-llm-core.service" "$STUB_LOG"
  grep -qx "systemctl --user -M $OT_USER@ restart opentruffle-core.service" "$STUB_LOG"
  [ "$(db_value)" = migrated ]
  [ -d "$OT_OPT/releases/1.0.0" ] # kept for rollback
  # The new release pins its trainer image and regenerates the launch environment.
  [ "$(trainer_pin)" = "ghcr.io/opentruffle/dream-trainer@sha256:$(printf 'b%.0s' {1..64})" ]
  [ "$(cat "$OT_DATA/engines/chat-engine")" = ot-llm-core ]
  [ -n "$(env_value "$OT_DATA/engines/ot-llm-core.env" OT_ENGINE_ARGS)" ]
  # Dream smoke test after the update (standard profile, Dream on).
  grep -q 'dream doctor' "$NODE_LOG"
  [ "$(jq -r .dream_doctor "$OT_DATA/updates/last-result.json")" = passed ]
}

@test "the install phase runs the NEW release's installer" {
  export PHASE_LOG="$BATS_TEST_TMPDIR/phase.log"
  OT_TEST_RELEASE_HOOK='sed -i "/^set -euo pipefail$/a [[ \"\${1:-}\" != __update-install ]] || echo \"new installer: \$*\" >>\"\$PHASE_LOG\"" deploy/install.sh'
  ot_test_release 1.2.0 "$MIRROR" >/dev/null
  run ot_update_apply 1.2.0 "$MIRROR/v1.2.0/opentruffle-1.2.0-linux-x64.tar.zst"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(cat "$PHASE_LOG")" = "new installer: __update-install 1.2.0 standard 26.14.0" ]
  [ "$(readlink "$OT_OPT/current")" = releases/1.2.0 ]
}

@test "a new release whose installer fails is rolled back" {
  OT_TEST_RELEASE_HOOK='sed -i "/^set -euo pipefail$/a [[ \"\${1:-}\" != __update-install ]] || exit 3" deploy/install.sh'
  ot_test_release 1.2.0 "$MIRROR" >/dev/null
  run ot_update_apply 1.2.0 "$MIRROR/v1.2.0/opentruffle-1.2.0-linux-x64.tar.zst"
  [ "$status" -eq 1 ]
  [[ "$output" == *"installing release 1.2.0 failed"* ]]
  [ "$(readlink "$OT_OPT/current")" = releases/1.0.0 ]
  [ "$(db_value)" = original ]
  [ "$(jq -r .ok "$OT_DATA/updates/last-result.json")" = false ]
}

@test "a failing Dream smoke test does not fail the update and is recorded" {
  export DREAM_FAIL=1
  run ot_update_apply 1.1.0 "$MIRROR/v1.1.0/opentruffle-1.1.0-linux-x64.tar.zst"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"insights-only"* ]]
  [ "$(jq -r .ok "$OT_DATA/updates/last-result.json")" = true ]
  [ "$(jq -r .dream_doctor "$OT_DATA/updates/last-result.json")" = failed ]
}

@test "the Dream smoke test is skipped without Dream or outside llama.cpp profiles" {
  OT_NO_DREAM=1
  run ot_update_apply 1.1.0 "$MIRROR/v1.1.0/opentruffle-1.1.0-linux-x64.tar.zst"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(jq -r .dream_doctor "$OT_DATA/updates/last-result.json")" = skipped ]
  run ! grep -q 'dream doctor' "$NODE_LOG"
  OT_NO_DREAM=0
  [ "$(ot_update_dream_doctor turbo)" = skipped ]
  # Dream turned off in opentruffle.toml (Settings) counts too.
  ot_config_update dream enabled false
  [ "$(ot_update_dream_doctor standard)" = skipped ]
}

@test "a failed health check rolls back release, database and images" {
  HEALTH_OK=0
  run ot_update_apply 1.1.0 "$MIRROR/v1.1.0/opentruffle-1.1.0-linux-x64.tar.zst"
  [ "$status" -eq 1 ]
  [[ "$output" == *"rolling back to 1.0.0"* ]]
  [ "$(readlink "$OT_OPT/current")" = releases/1.0.0 ]
  [ "$(db_value)" = original ]
  [ ! -e "$OT_DATA/db/opentruffle.sqlite-wal" ]
  [ "$(local_digest llama-vulkan)" = "$(manifest_digest 1.0.0 llama-vulkan)" ]
  [ "$(jq -r .ok "$OT_DATA/updates/last-result.json")" = false ]
  [[ "$(jq -r .error "$OT_DATA/updates/last-result.json")" == *"did not become healthy"* ]]
  [ "$(jq -r .dream_doctor "$OT_DATA/updates/last-result.json")" = null ]
  # The previous release's trainer image is pinned again.
  [ "$(trainer_pin)" = "ghcr.io/opentruffle/dream-trainer@sha256:$(printf 'a%.0s' {1..64})" ]
}

@test "updating to the running version is a no-op" {
  run ot_update_apply 1.0.0 "$MIRROR/v1.0.0/opentruffle-1.0.0-linux-x64.tar.zst"
  [ "$status" -eq 0 ]
  [[ "$output" == *"already running 1.0.0"* ]]
  [ ! -s "$STUB_LOG" ]
}

@test "apply-staged takes the version core staged and clears it" {
  stage_update 1.1.0
  run ot_update_apply_staged
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(readlink "$OT_OPT/current")" = releases/1.1.0 ]
  [ ! -e "$OT_DATA/updates/staged" ]
}

@test "apply-staged refuses a tampered download before changing anything" {
  stage_update 1.1.0
  printf 'evil' >>"$OT_DATA/updates/1.1.0/opentruffle-1.1.0-linux-x64.tar.zst"
  run ot_update_apply_staged
  [ "$status" -eq 1 ]
  [[ "$output" == *"signature verification FAILED"* ]]
  [ "$(readlink "$OT_OPT/current")" = releases/1.0.0 ]
  [ ! -e "$OT_OPT/releases/1.1.0" ]
  [ ! -s "$STUB_LOG" ]
}

@test "apply-staged rejects path tricks and symlinks in the staged file" {
  echo '../../../etc' >"$OT_DATA/updates/staged"
  run ot_update_apply_staged
  [ "$status" -eq 1 ]
  [[ "$output" == *"invalid version"* ]]
  rm "$OT_DATA/updates/staged"
  echo 1.1.0 >"$BATS_TEST_TMPDIR/elsewhere"
  ln -s "$BATS_TEST_TMPDIR/elsewhere" "$OT_DATA/updates/staged"
  run ot_update_apply_staged
  [ "$status" -eq 1 ]
  [[ "$output" == *"no staged update"* ]]
}

@test "update --check compares the running and latest versions" {
  printf '{"tag_name":"v1.1.0"}' >"$BATS_TEST_TMPDIR/latest.json"
  OT_RELEASE_LATEST_URL="file://$BATS_TEST_TMPDIR/latest.json"
  run ot_update_check
  [ "$status" -eq 0 ]
  [ "$output" = "current=1.0.0 latest=1.1.0" ]
  printf '{"tag_name":"v1.0.0"}' >"$BATS_TEST_TMPDIR/latest.json"
  run ot_update_check
  [ "$status" -eq 1 ]
}

@test "install.sh update --apply-staged runs as the systemd unit would" {
  stage_update 1.1.0
  run "$DEPLOY_DIR/install.sh" update --apply-staged --yes
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ "$(readlink "$OT_OPT/current")" = releases/1.1.0 ]
}
