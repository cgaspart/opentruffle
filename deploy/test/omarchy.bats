#!/usr/bin/env bats
# Omarchy desktop integration (deploy/lib/omarchy.sh), local source install
# (deploy/lib/source.sh), and the unified root ./install.sh entrypoint.

load helpers

setup() {
  ot_test_root
  ot_load_all
  REPO_ROOT=$(cd "$DEPLOY_DIR/.." && pwd)
}

@test "omarchy desktop: installs icons and calls omarchy-webapp-install with icon theme name" {
  local fake_home="$TEST_ROOT/user-home"
  mkdir -p "$fake_home"
  HOME="$fake_home"
  ot_stub omarchy-webapp-install rsvg-convert gtk-update-icon-cache
  STUB_BODY_rsvg_convert='out=""; while (($#)); do [ "$1" = -o ] && out=$2; shift; done; [ -n "$out" ] && printf PNG >"$out"'
  export STUB_BODY_rsvg_convert

  ot_omarchy_desktop_install http://127.0.0.1:7300 "$(id -un)"
  [ -f "$fake_home/.local/share/icons/hicolor/scalable/apps/opentruffle.svg" ]
  [ -f "$fake_home/.local/share/icons/hicolor/256x256/apps/opentruffle.png" ]
  # Must pass the theme icon name ("opentruffle") rather than the 256x256 path so
  # omarchy-webapp-install never attempts `cp file file` onto itself.
  grep -qx 'omarchy-webapp-install opentruffle http://127.0.0.1:7300 opentruffle' "$STUB_LOG"

  ot_stub omarchy-webapp-remove
  : >"$STUB_LOG"
  ot_omarchy_desktop_remove "$(id -un)"
  grep -qx 'omarchy-webapp-remove opentruffle' "$STUB_LOG"
  [ ! -e "$fake_home/.local/share/icons/hicolor/scalable/apps/opentruffle.svg" ]
  [ ! -e "$fake_home/.local/share/icons/hicolor/256x256/apps/opentruffle.png" ]
}

@test "omarchy desktop: falls back to an XDG .desktop entry when omarchy-webapp-install is absent" {
  local fake_home="$TEST_ROOT/xdg-home"
  mkdir -p "$fake_home"
  HOME="$fake_home"
  ot_have() {
    case "$1" in
      omarchy-webapp-install | omarchy-webapp-remove | rsvg-convert | gtk-update-icon-cache) return 1 ;;
      *) command -v "$1" >/dev/null 2>&1 ;;
    esac
  }
  ot_omarchy_desktop_install http://127.0.0.1:7300 "$(id -un)"
  local desktop="$fake_home/.local/share/applications/opentruffle.desktop"
  [ -x "$desktop" ]
  grep -q 'Exec=xdg-open "http://127.0.0.1:7300"' "$desktop"
  grep -q 'Icon=opentruffle' "$desktop"

  ot_omarchy_desktop_remove "$(id -un)"
  [ ! -e "$desktop" ]
}

@test "source install: resolves checkout version and plans assembly in dry-run" {
  local v
  v=$(ot_source_version "$REPO_ROOT")
  ot_valid_release_version "$v"
  [[ "$v" == 0.0.0-local* ]]

  OT_DRY_RUN=1 OT_FROM_SOURCE=1
  run ot_source_install
  [ "$status" -eq 0 ]
  [[ "$output" == *"assemble-release.sh --repo $REPO_ROOT --out $OT_OPT/releases/"* ]]
}

@test "deploy/install.sh --from-source --dry-run runs all 14 steps without needing a release" {
  run bash "$DEPLOY_DIR/install.sh" --from-source --dry-run --yes --no-desktop
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"assemble-release.sh"* ]]
  [[ "$output" == *"source install has no release-manifest.json; skipping container image pulls"* ]]
  [[ "$output" == *"==> [14/14] finish"* ]]
}

@test "root ./install.sh: --help and usage errors" {
  run bash "$REPO_ROOT/install.sh" --help
  [ "$status" -eq 0 ]
  [[ "$output" == *"desktop (default)"* ]]
  [[ "$output" == *"appliance"* ]]
  [[ "$output" == *"uninstall"* ]]

  run bash "$REPO_ROOT/install.sh" --bogus
  [ "$status" -eq 2 ]
  run bash "$REPO_ROOT/install.sh" --port notaport
  [ "$status" -eq 2 ]
  run bash "$REPO_ROOT/install.sh" --engine-url ftp://bad
  [ "$status" -eq 2 ]
  run bash "$REPO_ROOT/install.sh" --port
  [ "$status" -eq 2 ]
}

@test "root ./install.sh desktop --dry-run plans config, CLI, systemd unit and Omarchy web app" {
  local fake_home="$TEST_ROOT/desktop-home"
  mkdir -p "$fake_home"
  ot_stub node pnpm systemctl omarchy-webapp-install tailscale sudo
  STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  STUB_BODY_pnpm='[ "$1" = "--version" ] && echo 10.34.9'
  export STUB_BODY_node STUB_BODY_pnpm

  run env HOME="$fake_home" OT_LOCAL_CONFIG_DIR="$fake_home/.config/opentruffle" \
    OT_LOCAL_DATA_DIR="$fake_home/.local/share/opentruffle" \
    OT_LOCAL_BIN_DIR="$fake_home/.local/bin" \
    OT_LOCAL_UNIT_DIR="$fake_home/.config/systemd/user" \
    bash "$REPO_ROOT/install.sh" --dry-run
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"opentruffle.toml"* ]]
  [[ "$output" == *"minisign.pub"* ]]
  [[ "$output" == *"opentruffle-local-mock.service"* ]]
  [[ "$output" == *"opentruffle-local.service"* ]]
  [[ "$output" == *"OT_UPDATE_UNIT=user:opentruffle-local-update.service"* ]]
  [[ "$output" == *"opentruffle-local-update.service"* ]]
  [[ "$output" == *"omarchy-webapp-install opentruffle http://localhost:7300 opentruffle"* ]]
  [[ "$output" == *"./install.sh tailscale"* ]]
  [[ "$output" != *"set --operator="* ]]
  [[ "$(stub_calls)" != *"sudo "* && "$(stub_calls)" != *"tailscale "* ]]
  # Voice models, web search and the browser are part of a desktop install.
  [[ "$output" == *"ot models pull --only stt,vad,tts"* ]]
  [[ "$output" == *"containers/browser.Containerfile"* ]]
  [[ "$output" == *"write $fake_home/.config/containers/systemd/ot-searxng.container"* ]]
  [[ "$output" == *"write $fake_home/.config/containers/systemd/ot-browser.container"* ]]
  [[ "$output" == *"Wants=ot-searxng.service ot-browser.service"* ]]
  # The quadlets point at this user's directories and follow opentruffle-local, not the boot.
  [[ "$output" == *"Volume=$fake_home/.local/share/opentruffle/browser-profiles:/profiles:Z"* ]]
  [[ "$output" == *"Volume=$fake_home/.config/opentruffle/searxng/settings.yml:"* ]]
  [[ "$output" == *"PartOf=opentruffle-local.service"* ]]
  [[ "$output" != *"/var/lib/opentruffle"* ]]
  # They do not wait for network-online.target, which a desktop may never reach.
  [[ "$output" == *"DefaultDependencies=false"* ]]
  # Dry-run must not create anything on disk.
  [ ! -e "$fake_home/.config/opentruffle" ]
  [ ! -e "$fake_home/.config/containers" ]
  [ ! -e "$fake_home/.local/bin/ot" ]
}

stub_desktop_tailscale() {
  ot_stub id tailscale sudo pnpm systemctl
  export STUB_BODY_id='case "$1" in -u) echo 1001 ;; -un) echo alex ;; -gn) echo users ;; esac'
  export STUB_BODY_tailscale='[ "$*" = "debug prefs" ] || exit 1; echo "$TEST_PREFS"'
  export TEST_PREFS='{"WantRunning":true}'
}

@test "desktop --tailscale-operator dry-run shows the permission change without running it" {
  stub_desktop_tailscale
  ot_stub node
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_pnpm='[ "$1" = "--version" ] && echo 10.34.9'
  run env HOME="$TEST_ROOT/home" bash "$REPO_ROOT/install.sh" --dry-run --no-desktop --no-voice --no-web --tailscale-operator
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *"+ sudo tailscale set --operator=alex"* ]]
  [[ "$(stub_calls)" != *"sudo "* && "$(stub_calls)" != *"tailscale "* ]]
}

@test "install.sh tailscale grants the current desktop user permission without publishing or reinstalling" {
  stub_desktop_tailscale
  run env USER=another bash "$REPO_ROOT/install.sh" tailscale
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  grep -qx 'sudo tailscale set --operator=alex' "$STUB_LOG"
  [[ "$(stub_calls)" != *"pnpm "* && "$(stub_calls)" != *"systemctl "* ]]
  [[ "$(stub_calls)" != *"tailscale serve"* && "$(stub_calls)" != *"tailscale up"* ]]

  : >"$STUB_LOG"
  export TEST_PREFS='{"OperatorUser":"alex"}'
  run bash "$REPO_ROOT/install.sh" tailscale
  [ "$status" -eq 0 ]
  [[ "$(stub_calls)" != *"sudo "* ]]
}

@test "desktop Tailscale setup preserves another operator and fails closed on unreadable preferences" {
  stub_desktop_tailscale
  local prefs
  for prefs in '{"OperatorUser":"someone-else"}' 'bad json' 'null' ''; do
    export TEST_PREFS="$prefs"
    run bash "$REPO_ROOT/install.sh" tailscale --yes
    [ "$status" -ne 0 ]
    [[ "$(stub_calls)" != *"sudo "* ]]
  done
}

@test "desktop Tailscale setup reports a denied sudo and never runs as root" {
  stub_desktop_tailscale
  export STUB_BODY_sudo='exit 1'
  run bash "$REPO_ROOT/install.sh" tailscale
  [ "$status" -ne 0 ]
  [[ "$output" == *"sudo tailscale set --operator=alex"* ]]
  : >"$STUB_LOG"
  export STUB_BODY_id='echo 0'
  run bash "$REPO_ROOT/install.sh" tailscale
  [ "$status" -ne 0 ]
  [[ "$(stub_calls)" != *"sudo "* ]]
}

@test "root ./install.sh desktop --no-web --no-voice leaves the containers and voice models out" {
  local fake_home="$TEST_ROOT/bare-home"
  mkdir -p "$fake_home"
  ot_stub node pnpm systemctl
  STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  STUB_BODY_pnpm='[ "$1" = "--version" ] && echo 10.34.9'
  export STUB_BODY_node STUB_BODY_pnpm

  run env HOME="$fake_home" XDG_CONFIG_HOME="$fake_home/.config" XDG_DATA_HOME="$fake_home/.local/share" \
    bash "$REPO_ROOT/install.sh" --dry-run --no-desktop --no-web --no-voice
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" != *"models pull"* ]]
  [[ "$output" != *"podman"* ]]
  [[ "$output" != *".container"* ]]
}

@test "root ./install.sh desktop --engine-url skips mock-llm and points core at the external engine" {
  local fake_home="$TEST_ROOT/ext-home"
  mkdir -p "$fake_home"
  ot_stub node pnpm systemctl
  STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  STUB_BODY_pnpm='[ "$1" = "--version" ] && echo 10.34.9'
  export STUB_BODY_node STUB_BODY_pnpm

  run env HOME="$fake_home" OT_LOCAL_CONFIG_DIR="$fake_home/.config/opentruffle" \
    OT_LOCAL_DATA_DIR="$fake_home/.local/share/opentruffle" \
    OT_LOCAL_BIN_DIR="$fake_home/.local/bin" \
    OT_LOCAL_UNIT_DIR="$fake_home/.config/systemd/user" \
    bash "$REPO_ROOT/install.sh" --dry-run --no-desktop --engine-url http://127.0.0.1:8080 --embed-url http://127.0.0.1:8081
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *'core_url = "http://127.0.0.1:8080"'* ]]
  [[ "$output" == *'embed_url = "http://127.0.0.1:8081"'* ]]
  [[ "$output" != *"write $fake_home/.config/systemd/user/opentruffle-local-mock.service"* ]]
}

desktop_reinstall() {
  local home="$TEST_ROOT/existing"
  mkdir -p "$home/config" "$home/data/engines"
  cat >"$home/config/opentruffle.toml"
  ot_stub node pnpm systemctl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_pnpm='[ "$1" = "--version" ] && echo 10.34.9'
  run env HOME="$home" OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    bash "$REPO_ROOT/install.sh" --dry-run --skip-build --no-voice --no-web --no-desktop "$@"
  [ "$status" -eq 0 ] || { echo "$output"; false; }
}

@test "a desktop reinstall keeps the managed engines available to Dream without tying core to their lifetime" {
  desktop_reinstall <<'TOML'
profile = "standard"
[engines]
supervisor = "systemd"
core_url = "http://127.0.0.1:7301"
embed_url = "http://127.0.0.1:7302"
TOML
  [[ "$output" != *'ot-llm-core.service'* ]]
  [[ "$output" != *'ot-llm-embed.service'* ]]
  [[ "$output" != *'Requires=opentruffle-local-mock.service'* ]]
  [[ "$output" != *'Backend:   mock-llm'* ]]
}

@test "a default or literal managed supervisor cannot be mistaken for an old bundled mock" {
  mkdir -p "$TEST_ROOT/existing/units"
  touch "$TEST_ROOT/existing/units/opentruffle-local-mock.service"
  local supervisor
  for supervisor in '' "supervisor = 'systemd'"; do
    desktop_reinstall <<TOML
[engines]
$supervisor
core_url = "http://127.0.0.1:7301"
embed_url = "http://127.0.0.1:7301"
TOML
    [[ "$output" != *'Requires=opentruffle-local-mock.service'* ]]
  done
}

@test "an external desktop engine stays external, and --reconfigure can return to the bundled mock" {
  local config='[engines]
supervisor = "none"
core_url = "http://127.0.0.1:7301"
embed_url = "http://127.0.0.1:7301"'
  desktop_reinstall <<<"$config"
  [[ "$output" != *'Requires=opentruffle-local-mock.service'* ]]
  [[ "$output" != *'ot-llm-core.service'* ]]
  desktop_reinstall --reconfigure <<<"$config"
  [[ "$output" == *'Requires=opentruffle-local-mock.service'* ]]
  [[ "$output" == *'supervisor = "none"'* ]]
  [[ "$output" == *'# Bundled mock-llm selected by ./install.sh'* ]]
}

@test "a reinstall preserves the bundled mock's original port, including before the first service install" {
  local config='[engines]
supervisor = "none"
core_url = "http://127.0.0.1:7390"
embed_url = "http://127.0.0.1:7390"'
  desktop_reinstall <<<"# Bundled mock-llm selected by ./install.sh
$config"
  [[ "$output" == *'Requires=opentruffle-local-mock.service'* ]]
  [[ "$output" == *'Environment=MOCK_PORT=7390'* ]]
  mkdir -p "$TEST_ROOT/existing/units"
  touch "$TEST_ROOT/existing/units/opentruffle-local-mock.service"
  desktop_reinstall <<<"$config"
  [[ "$output" == *'Environment=MOCK_PORT=7390'* ]]
}

# Build a verified built Dream eval pack inside DIR (matching OT_EVALS_METRICS + anchors + generation).
make_built_evals_pack() {
  local dir=$1 m metrics='{}' suites='{}' sum
  mkdir -p "$dir/generation"
  for m in "${OT_EVALS_METRICS[@]}"; do
    printf '{"id":"%s-1","text":"sample"}\n' "$m" >"$dir/$m.jsonl"
    sum=$(sha256sum "$dir/$m.jsonl" | awk '{print $1}')
    metrics=$(jq --arg m "$m" --arg s "$sum" \
      '. + {($m): {file: "\($m).jsonl", count: 1, sha256: $s}}' <<<"$metrics")
  done
  printf '{"kind":"anchor"}\n' >"$dir/anchors.jsonl"
  for m in "${OT_EVALS_GENERATION[@]}"; do
    printf '{"id":"%s-1"}\n' "$m" >"$dir/generation/$m.jsonl"
    sum=$(sha256sum "$dir/generation/$m.jsonl" | awk '{print $1}')
    suites=$(jq --arg m "$m" --arg s "$sum" \
      '. + {($m): {file: "generation/\($m).jsonl", count: 1, sha256: $s}}' <<<"$suites")
  done
  sum=$(sha256sum "$dir/anchors.jsonl" | awk '{print $1}')
  jq -n --argjson metrics "$metrics" --argjson suites "$suites" --arg s "$sum" \
    '{schema_version: 1, metrics: $metrics, anchors: {file: "anchors.jsonl", count: 1, sha256: $s}, generation: {suites: $suites}}' \
    >"$dir/manifest.json"
}

# Build a synthetic release tarball and sign it with an ephemeral Ed25519 minisign key.
make_signed_local_release() {
  local version=$1 out_dir=$2 pub_file=$3 trainer_digest=${4:-}
  local stage="$TEST_ROOT/rel-stage-$version"
  rm -rf "$stage"
  mkdir -p "$stage/server" "$stage/cli" "$stage/web/app" "$out_dir"
  printf '%s\n' "$version" >"$stage/VERSION"
  printf '// server %s\n' "$version" >"$stage/server/main.js"
  printf '// cli %s\n' "$version" >"$stage/cli/ot.js"
  printf '<!doctype html><title>%s</title>\n' "$version" >"$stage/web/app/index.html"
  if [[ -n "$trainer_digest" ]]; then
    make_built_evals_pack "$stage/evals"
    cat >"$stage/release-manifest.json" <<EOF
{"version":"$version","images":{"dream-trainer":{"ref":"ghcr.io/cgaspart/dream-trainer:$version","digest":"$trainer_digest"}}}
EOF
  fi
  local tarball="$out_dir/opentruffle-$version-linux-x64.tar.zst"
  tar -C "$stage" -cf - . | zstd -q -o "$tarball"
  if command -v minisign >/dev/null 2>&1; then
    ot_test_keys
    cp "$KEY_DIR/pub" "$pub_file"
    minisign -S -s "$KEY_DIR/sec" -m "$tarball" -x "$tarball.minisig" -t "opentruffle $version test" </dev/null >/dev/null 2>&1
  else
    node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const [tarball, pubOut, version] = process.argv.slice(1);
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const rawPub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
const keyId = crypto.randomBytes(8);
const pubPayload = Buffer.concat([Buffer.from("Ed", "latin1"), keyId, rawPub]).toString("base64");
fs.writeFileSync(pubOut, `untrusted comment: test release key\n${pubPayload}\n`);
const hash = crypto.createHash("blake2b512").update(fs.readFileSync(tarball)).digest();
const sig = crypto.sign(null, hash, privateKey);
const sigPayload = Buffer.concat([Buffer.from("ED", "latin1"), keyId, sig]).toString("base64");
const tc = `opentruffle ${version} test`;
const globalSig = crypto.sign(null, Buffer.concat([sig, Buffer.from(tc, "utf8")]), privateKey).toString("base64");
fs.writeFileSync(
  tarball + ".minisig",
  `untrusted comment: signature\n${sigPayload}\ntrusted comment: ${tc}\n${globalSig}\n`,
);
' "$tarball" "$pub_file" "$version"
  fi
}

@test "root ./install.sh update --apply-staged verifies signature, swaps release, preserves unit Wants, and records last-result" {
  local home="$TEST_ROOT/update-ok"
  mkdir -p "$home/config" "$home/data/updates/0.3.0" "$home/data/db" "$home/bin" "$home/units"
  cat >"$home/config/opentruffle.toml" <<'TOML'
[server]
host = "127.0.0.1"
port = 7355
TOML
  cat >"$home/units/opentruffle-local.service" <<'UNIT'
[Unit]
Description=opentruffle personal AI server (local desktop)
Wants=ot-searxng.service ot-browser.service custom-extra.service

[Service]
Type=simple
ExecStart=/usr/bin/node --enable-source-maps /old/repo/packages/server/dist/main.js
UNIT
  printf '#!/bin/sh\nexec /usr/bin/node /old/repo/packages/cli/dist/ot.js "$@"\n' >"$home/bin/ot"
  chmod 0755 "$home/bin/ot"
  sqlite3 "$home/data/db/opentruffle.sqlite" "CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('ok');"

  make_signed_local_release 0.3.0 "$home/data/updates/0.3.0" "$home/config/minisign.pub"
  printf '0.3.0\n' >"$home/data/updates/staged"

  ot_stub node systemctl curl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_systemctl='exit 0'
  export STUB_BODY_curl='exit 0'
  local fake_node="$STUB_DIR/node"

  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$fake_node" OT_LOCAL_UPDATE_HEALTH_TIMEOUT=5 \
    bash "$REPO_ROOT/install.sh" update --apply-staged --yes
  [ "$status" -eq 0 ] || { echo "$output"; false; }

  # Release activated, staged file cleared, DB backed up, custom Wants preserved.
  [ "$(readlink "$home/data/current")" = "releases/0.3.0" ]
  [ "$(cat "$home/data/current/VERSION")" = "0.3.0" ]
  [ ! -e "$home/data/updates/staged" ]
  grep -q 'Wants=ot-searxng.service ot-browser.service custom-extra.service' "$home/units/opentruffle-local.service"
  grep -q "Environment=OT_UPDATE_UNIT=user:opentruffle-local-update.service" "$home/units/opentruffle-local.service"
  grep -q "ExecStart=$fake_node --enable-source-maps $home/data/current/server/main.js" "$home/units/opentruffle-local.service"
  grep -q "$home/data/current/cli/ot.js" "$home/bin/ot"
  [ "$(find "$home/data/backups" -name 'pre-update-*.sqlite.zst' | wc -l)" -eq 1 ]
  [ "$(jq -r '.ok' "$home/data/updates/last-result.json")" = "true" ]
  [ "$(jq -r '.to' "$home/data/updates/last-result.json")" = "0.3.0" ]
  grep -q 'curl .*http://127.0.0.1:7355/api/auth/status' "$STUB_LOG"
}

@test "root ./install.sh update --apply-staged rolls back on failed health check and refuses bad signatures or downgrades" {
  local home="$TEST_ROOT/update-rb"
  mkdir -p "$home/config" "$home/data/updates/0.3.0" "$home/data/db" "$home/bin" "$home/units"
  printf '[server]\nport = 7356\n' >"$home/config/opentruffle.toml"
  cat >"$home/units/opentruffle-local.service" <<'UNIT'
[Unit]
Description=opentruffle local

[Service]
ExecStart=/usr/bin/node --enable-source-maps /old/repo/packages/server/dist/main.js
UNIT
  printf '#!/bin/sh\nexec /usr/bin/node /old/repo/packages/cli/dist/ot.js "$@"\n' >"$home/bin/ot"
  chmod 0755 "$home/bin/ot"
  sqlite3 "$home/data/db/opentruffle.sqlite" "CREATE TABLE t(x TEXT); INSERT INTO t VALUES ('before');"

  make_signed_local_release 0.3.0 "$home/data/updates/0.3.0" "$home/config/minisign.pub"
  printf '0.3.0\n' >"$home/data/updates/staged"

  ot_stub node systemctl curl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_systemctl='exit 0'
  export STUB_BODY_curl='exit 1'
  local fake_node="$STUB_DIR/node"

  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$fake_node" OT_LOCAL_UPDATE_HEALTH_TIMEOUT=1 \
    bash "$REPO_ROOT/install.sh" update --apply-staged --yes
  [ "$status" -ne 0 ]
  [ ! -e "$home/data/current" ]
  grep -q '/old/repo/packages/server/dist/main.js' "$home/units/opentruffle-local.service"
  grep -q '/old/repo/packages/cli/dist/ot.js' "$home/bin/ot"
  [ "$(jq -r '.ok' "$home/data/updates/last-result.json")" = "false" ]
  [ ! -e "$home/data/updates/staged" ]

  # Tampered tarball must be rejected before touching anything.
  printf 'tampered' >>"$home/data/updates/0.3.0/opentruffle-0.3.0-linux-x64.tar.zst"
  printf '0.3.0\n' >"$home/data/updates/staged"
  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$fake_node" OT_LOCAL_UPDATE_HEALTH_TIMEOUT=1 \
    bash "$REPO_ROOT/install.sh" update --apply-staged --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"signature verification FAILED"* ]]
  [ "$(jq -r '.ok' "$home/data/updates/last-result.json")" = "false" ]

  # Staged downgrade must be refused when already running a newer release.
  mkdir -p "$home/data/releases/0.4.0"
  printf '0.4.0\n' >"$home/data/releases/0.4.0/VERSION"
  ln -sfn releases/0.4.0 "$home/data/current"
  sed -i "s|/old/repo/packages/server/dist/main.js|$home/data/current/server/main.js|" "$home/units/opentruffle-local.service"
  printf '0.3.0\n' >"$home/data/updates/staged"
  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$fake_node" OT_LOCAL_UPDATE_HEALTH_TIMEOUT=1 \
    bash "$REPO_ROOT/install.sh" update --apply-staged --yes
  [ "$status" -ne 0 ]
  [[ "$output" == *"not newer than the installed 0.4.0"* ]]
}

@test "root ./install.sh dream repairs an existing desktop install from a cached signed release without touching user data" {
  local home="$TEST_ROOT/dream-repair" digest
  digest="sha256:$(printf 'a%.0s' {1..64})"
  mkdir -p "$home/config" "$home/data/updates/0.2.1" "$home/data/db" "$home/data/engines" "$home/bin" "$home/units"
  cat >"$home/config/opentruffle.toml" <<'TOML'
data_dir = "/custom/preserved"
dev = true

[server]
host = "127.0.0.1"
port = 7300

[engines]
supervisor = "systemd"
core_url = "http://127.0.0.1:7301"
embed_url = "http://127.0.0.1:7302"
TOML
  printf 'standard\n' >"$home/data/engines/profile"
  sqlite3 "$home/data/db/opentruffle.sqlite" "CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('keep me');"
  make_signed_local_release 0.2.1 "$home/data/updates/0.2.1" "$home/config/minisign.pub" "$digest"

  cat >"$home/bin/ot" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$OT_CALL_LOG"
exit 0
SH
  chmod 0755 "$home/bin/ot"

  ot_stub node podman systemctl curl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_podman='[ "$1 $2" = "image exists" ] && exit 1; exit 0'
  export STUB_BODY_systemctl='exit 0'
  export STUB_BODY_curl='exit 0'
  export OT_CALL_LOG="$TEST_ROOT/ot-dream.log"

  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$STUB_DIR/node" OT_LOCAL_FREE_DISK_GIB=300 OT_ALLOW_ROOT_DESKTOP=1 \
    bash "$REPO_ROOT/install.sh" dream --yes
  [ "$status" -eq 0 ] || { echo "$output"; false; }

  # Verified eval pack installed, trainer image pinned, checkpoint pulled, doctor run, and user data intact.
  [ -f "$home/data/evals/manifest.json" ]
  [ -f "$home/data/evals/generation/ifeval.jsonl" ]
  [ "$(ot_toml_get dream trainer_image "$home/config/opentruffle.toml")" = "ghcr.io/cgaspart/dream-trainer@$digest" ]
  [ "$(ot_toml_get '' data_dir "$home/config/opentruffle.toml")" = "/custom/preserved" ]
  [ "$(sqlite3 "$home/data/db/opentruffle.sqlite" "SELECT body FROM notes;")" = "keep me" ]
  grep -qx "podman pull --quiet ghcr.io/cgaspart/dream-trainer@$digest" "$STUB_LOG"
  grep -qx "models pull --profile standard --include-dream-base" "$OT_CALL_LOG"
  grep -qx "dream doctor --local" "$OT_CALL_LOG"
}

@test "root ./install.sh dream checks free disk space before downloading the 114 GB checkpoint" {
  local home="$TEST_ROOT/dream-low-disk" digest
  digest="sha256:$(printf 'c%.0s' {1..64})"
  mkdir -p "$home/config" "$home/data/updates/0.2.2" "$home/bin" "$home/units"
  cat >"$home/config/opentruffle.toml" <<'TOML'
[engines]
supervisor = "systemd"
core_url = "http://127.0.0.1:7301"
embed_url = "http://127.0.0.1:7302"
TOML
  make_signed_local_release 0.2.2 "$home/data/updates/0.2.2" "$home/config/minisign.pub" "$digest"
  cat >"$home/bin/ot" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$OT_CALL_LOG"
exit 0
SH
  chmod 0755 "$home/bin/ot"

  ot_stub node podman systemctl curl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_podman='exit 0'
  export STUB_BODY_systemctl='exit 0'
  export STUB_BODY_curl='exit 0'
  export OT_CALL_LOG="$TEST_ROOT/ot-low-disk.log"
  : >"$OT_CALL_LOG"

  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$STUB_DIR/node" OT_LOCAL_FREE_DISK_GIB=42 OT_ALLOW_ROOT_DESKTOP=1 \
    bash "$REPO_ROOT/install.sh" dream --yes
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ -f "$home/data/evals/manifest.json" ]
  [ "$(ot_toml_get dream trainer_image "$home/config/opentruffle.toml")" = "ghcr.io/cgaspart/dream-trainer@$digest" ]
  [[ "$output" == *"not enough free disk space"* ]]
  [[ "$(cat "$OT_CALL_LOG")" != *"--include-dream-base"* ]]
  [[ "$(cat "$OT_CALL_LOG")" != *"dream doctor"* ]]
}

@test "root ./install.sh update installs the release eval pack and pins trainer_image (and rolls back on failure)" {
  local home="$TEST_ROOT/update-dream" digest_old digest_new
  digest_old="sha256:$(printf '1%.0s' {1..64})"
  digest_new="sha256:$(printf '2%.0s' {1..64})"
  mkdir -p "$home/config" "$home/data/updates/0.4.0" "$home/data/db" "$home/bin" "$home/units"
  cat >"$home/config/opentruffle.toml" <<TOML
[server]
port = 7357

[dream]
trainer_image = "ghcr.io/cgaspart/dream-trainer@$digest_old"
TOML
  cat >"$home/units/opentruffle-local.service" <<'UNIT'
[Unit]
Description=opentruffle local
[Service]
ExecStart=/usr/bin/node --enable-source-maps /old/repo/packages/server/dist/main.js
UNIT
  printf '#!/bin/sh\nexit 0\n' >"$home/bin/ot"
  chmod 0755 "$home/bin/ot"
  make_signed_local_release 0.4.0 "$home/data/updates/0.4.0" "$home/config/minisign.pub" "$digest_new"
  printf '0.4.0\n' >"$home/data/updates/staged"

  ot_stub node systemctl curl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_systemctl='exit 0'
  export STUB_BODY_curl='exit 0'
  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$STUB_DIR/node" OT_LOCAL_UPDATE_HEALTH_TIMEOUT=5 \
    bash "$REPO_ROOT/install.sh" update --apply-staged --yes
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ -f "$home/data/evals/manifest.json" ]
  [ "$(ot_toml_get dream trainer_image "$home/config/opentruffle.toml")" = "ghcr.io/cgaspart/dream-trainer@$digest_new" ]

  # Failed health check on next release rolls back trainer_image to digest_new.
  local digest_bad
  digest_bad="sha256:$(printf '9%.0s' {1..64})"
  mkdir -p "$home/data/updates/0.5.0"
  make_signed_local_release 0.5.0 "$home/data/updates/0.5.0" "$home/config/minisign.pub" "$digest_bad"
  printf '0.5.0\n' >"$home/data/updates/staged"
  export STUB_BODY_curl='exit 1'
  run env HOME="$home" OT_CONFIG="$home/config/opentruffle.toml" \
    OT_LOCAL_CONFIG_DIR="$home/config" OT_LOCAL_DATA_DIR="$home/data" \
    OT_LOCAL_BIN_DIR="$home/bin" OT_LOCAL_UNIT_DIR="$home/units" \
    OT_NODE_BIN="$STUB_DIR/node" OT_LOCAL_UPDATE_HEALTH_TIMEOUT=1 \
    bash "$REPO_ROOT/install.sh" update --apply-staged --yes
  [ "$status" -ne 0 ]
  [ "$(ot_toml_get dream trainer_image "$home/config/opentruffle.toml")" = "ghcr.io/cgaspart/dream-trainer@$digest_new" ]
}
