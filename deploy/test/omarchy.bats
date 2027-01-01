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
  [[ "$output" == *"Preparing missing engine images"* ]]
  [[ "$output" == *"GUFO_VERSION=$OT_GUFO_VERSION"*"GUFO_DIGEST=$OT_GUFO_DIGEST"*'localhost/opentruffle/gufo:current'* ]]
  [[ "$output" == *"LLAMA_CPP_TAG=$OT_LLAMA_CPP_TAG"*'localhost/opentruffle/llama-vulkan:current'* ]]
  [[ "$output" == *"==> [14/14] finish"* ]]
}

@test "source appliance --build-images builds both engine tags with the pinned Gufo runtime" {
  ot_stub podman
  ot_source_build_images "$REPO_ROOT" "$OT_OPT/current"
  grep -Fq "podman build -f $OT_OPT/current/deploy/containers/gufo.Containerfile --build-arg GUFO_VERSION=$OT_GUFO_VERSION --build-arg GUFO_DIGEST=$OT_GUFO_DIGEST -t localhost/opentruffle/gufo:current" "$STUB_LOG"
  grep -q 'LLAMA_CPP_TAG=.* -t localhost/opentruffle/llama-vulkan:current' "$STUB_LOG"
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
  [[ "$output" != *"ot-gufo.container"* ]]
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
  [[ "$output" == *'verify and install Dream eval pack'* ]]
  [[ "$output" == *"ot-gufo.container"* ]]
  [[ "$output" != *"ot models pull --profile turbo"* ]]
}

@test "fresh managed desktop provisions both engines, embeddings and Turbo weights even without web or Dream" {
  local home="$TEST_ROOT/managed"
  ot_stub node systemctl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  run env HOME="$home" bash "$REPO_ROOT/install.sh" --managed-engines --dry-run --skip-build --no-voice --no-web --no-dream --no-desktop
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [[ "$output" == *'supervisor = "systemd"'*'gufo_url = "http://127.0.0.1:7303"'* ]]
  [[ "$output" == *'ot-llm-core.container'*'ot-llm-embed.container'*'ot-gufo.container'* ]]
  [[ "$output" == *'ot models pull --profile turbo --only core,mmproj,embed,max'* ]]
  [[ "$output" == *"GUFO_DIGEST=$OT_GUFO_DIGEST"* ]]
  [[ "$output" != *'ExecStartPost='* && "$output" != *'Requires=opentruffle-local-mock.service'* ]]
  [ ! -e "$home" ]
  run bash "$REPO_ROOT/install.sh" --managed-engines --engine-url http://127.0.0.1:8000
  [ "$status" -eq 2 ]
  run bash "$REPO_ROOT/install.sh" --managed-engines --no-service
  [ "$status" -eq 2 ]
}

setup_managed_desktop() {
  export HOME="$TEST_ROOT/desktop" OT_SYSROOT="$TEST_ROOT/hardware" OT_ALLOW_ROOT_DESKTOP=1
  export OT_LOCAL_CONFIG_DIR="$HOME/config" OT_LOCAL_UNIT_DIR="$HOME/units" OT_LOCAL_QUADLET_DIR="$HOME/quadlets"
  mkdir -p "$OT_SYSROOT/dev/dri" "$OT_SYSROOT/sys/class/kfd/kfd/topology/nodes/1" "$OT_SYSROOT/proc" \
    "$HOME/config" "$HOME/units/opentruffle-local.service.d" "$HOME/quadlets"
  touch "$OT_SYSROOT/dev/kfd"
  echo 'gfx_target_version 110501' >"$OT_SYSROOT/sys/class/kfd/kfd/topology/nodes/1/properties"
  echo 'MemTotal: 128000000 kB' >"$OT_SYSROOT/proc/meminfo"
  printf 'data_dir = "%s/data"\ndev = false\n[engines]\nsupervisor = "systemd"\ncore_url = "http://127.0.0.1:7301"\ngufo_url = "http://127.0.0.1:7301"\n' "$HOME" >"$HOME/config/opentruffle.toml"
  ot_stub node systemctl podman curl
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_systemctl='if [[ "$2" == show ]]; then echo loaded; fi'
  export STUB_BODY_podman='if [[ "$*" == "image exists localhost/opentruffle/gufo:current" ]]; then exit 1; fi'
}

@test "desktop repairs a missing Gufo unit and stale port, preserving custom units, profile, vault and data directory" {
  setup_managed_desktop
  local legacy="$HOME/units/opentruffle-local.service.d/inference.conf"
  printf '[Unit]\nWants=ot-llm-core.service ot-llm-embed.service ot-apps-network.service\nAfter=ot-apps-network.service\n' >"$legacy"
  printf 'custom\n' >"$HOME/quadlets/ot-llm-core.container"
  mkdir -p "$HOME/data/engines"
  echo turbo >"$HOME/data/engines/profile"
  local pass
  for pass in 1 2; do
    run bash "$REPO_ROOT/install.sh" --skip-build --no-web --no-dream --no-voice --no-desktop
    [ "$status" -eq 0 ] || { echo "$output"; false; }
    grep -qx 'podman tag localhost/opentruffle/gufo:'"$OT_GUFO_VERSION"' localhost/opentruffle/gufo:current' "$STUB_LOG"
    grep -qx 'systemctl --user show --property=LoadState --value ot-gufo.service' "$STUB_LOG"
    grep -Fxq "Volume=$HOME/data/cache/gufo:/cache" "$HOME/quadlets/ot-gufo.container"
    grep -Fxq "EnvironmentFile=$HOME/config/engines/gufo.env" "$HOME/quadlets/ot-gufo.container"
    grep -Fxq "EnvironmentFile=-$HOME/data/engines/ot-gufo.env" "$HOME/quadlets/ot-gufo.container"
    grep -Fxq 'PublishPort=127.0.0.1:7303:7303' "$HOME/quadlets/ot-gufo.container"
    grep -Fxq 'gufo_url = "http://127.0.0.1:7303"' "$HOME/config/opentruffle.toml"
    grep -Fxq 'dev = false' "$HOME/config/opentruffle.toml"
    grep -Fxq 'Wants=ot-apps-network.service' "$legacy"
    [ -d "$HOME/data/cache/gufo" ]
    [ -f "$HOME/config/engines/gufo.env" ]
    [ "$(cat "$HOME/data/engines/profile")" = turbo ]
    [ "$(cat "$HOME/quadlets/ot-llm-core.container")" = custom ]
    [[ "$(stub_calls)" != *'podman build'* && "$(stub_calls)" != *'start ot-gufo.service'* ]]
  done
  run bash "$REPO_ROOT/install.sh" uninstall
  [ "$status" -eq 0 ]
  [ ! -e "$HOME/quadlets/ot-gufo.container" ]
  [ -f "$HOME/quadlets/ot-llm-core.container" ]
}

@test "a failed Gufo build or missing generated service fails installation before restarting the running server" {
  setup_managed_desktop
  export STUB_BODY_podman='[[ "$*" == "image exists localhost/opentruffle/llama-vulkan:current" ]] || exit 1'
  run bash "$REPO_ROOT/install.sh" --skip-build --no-web --no-dream --no-voice --no-desktop
  [ "$status" -ne 0 ]
  [[ "$output" == *'could not build localhost/opentruffle/gufo:current'* ]]
  export STUB_BODY_podman=''
  export STUB_BODY_systemctl='if [[ "$*" == *"ot-gufo.service" ]]; then echo not-found; else echo loaded; fi'
  run bash "$REPO_ROOT/install.sh" --skip-build --no-web --no-dream --no-voice --no-desktop
  [ "$status" -ne 0 ]
  [[ "$output" == *'ot-gufo.service did not load'* ]]
  [[ "$(stub_calls)" != *'restart opentruffle-local.service'* ]]
}

@test "changing back to a mock removes only the Quadlets created by the desktop installer" {
  setup_managed_desktop
  echo 'custom' >"$HOME/quadlets/ot-llm-embed.container"
  run bash "$REPO_ROOT/install.sh" --skip-build --no-web --no-dream --no-voice --no-desktop
  [ "$status" -eq 0 ]
  [ -f "$HOME/quadlets/ot-gufo.container" ]
  run bash "$REPO_ROOT/install.sh" --reconfigure --skip-build --no-web --no-dream --no-voice --no-desktop
  [ "$status" -eq 0 ] || { echo "$output"; false; }
  [ -f "$HOME/units/opentruffle-local-mock.service" ]
  [ ! -e "$HOME/quadlets/ot-gufo.container" ]
  [ ! -e "$HOME/quadlets/ot-llm-core.container" ]
  [ "$(cat "$HOME/quadlets/ot-llm-embed.container")" = custom ]
}

@test "managed setup leaves other hardware and air-gapped desktops without local images alone" {
  setup_managed_desktop
  echo 'gfx_target_version 110000' >"$OT_SYSROOT/sys/class/kfd/kfd/topology/nodes/1/properties"
  run bash "$REPO_ROOT/install.sh" --managed-engines --skip-build --no-web --no-dream --no-voice --no-desktop
  [ "$status" -ne 0 ]
  [[ "$output" == *"128 GB Strix Halo"* ]]
  [[ "$(stub_calls)" != *'podman '* ]]
  echo 'gfx_target_version 110501' >"$OT_SYSROOT/sys/class/kfd/kfd/topology/nodes/1/properties"
  mkdir -p "$HOME/data"
  touch "$HOME/data/airgap.on"
  export STUB_BODY_podman='exit 1'
  run bash "$REPO_ROOT/install.sh" --skip-build --no-web --no-dream --no-voice --no-desktop
  [ "$status" -ne 0 ]
  [[ "$output" == *'air-gap mode is on'* ]]
  [[ "$(stub_calls)" != *'podman build'* && "$(stub_calls)" != *'podman pull'* ]]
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
  [[ "$output" != *'ot-gufo.container'* ]]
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
    write_pack "$stage/evals"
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

setup_desktop_dream() {
  export HOME="$TEST_ROOT/desktop" OT_ALLOW_ROOT_DESKTOP=1 OT_LOCAL_FREE_DISK_GIB=300
  export OT_LOCAL_CONFIG_DIR="$HOME/config" OT_LOCAL_DATA_DIR="$HOME/data"
  export OT_CONFIG="$HOME/config/opentruffle.toml"
  mkdir -p "$HOME/config" "$HOME/data/db"
  printf 'data_dir = "%s"\n[engines]\nsupervisor = "systemd"\n' "$HOME/data" >"$OT_CONFIG"
  digest="sha256:$(printf 'a%.0s' {1..64})"
  make_signed_local_release 0.2.1 "$HOME/data/updates/0.2.1" "$HOME/config/minisign.pub" "$digest"
  ot_stub node podman systemctl curl ot
  export OT_LOCAL_BIN_DIR="$STUB_DIR" OT_NODE_BIN="$STUB_DIR/node"
  export STUB_BODY_node='[ "$1" = "--version" ] && echo v26.14.0'
  export STUB_BODY_podman='[ "$1 $2" = "image exists" ] && exit 1'
  export STUB_BODY_ot='[ "$1" = models ] && mkdir -p "$HOME/data/models/core-hf/Qwen4-35B-A3B"'
}

@test "Dream repairs a supervised desktop from a signed release and only downloads the checkpoint once" {
  setup_desktop_dream
  sqlite3 "$HOME/data/db/opentruffle.sqlite" "CREATE TABLE notes(body TEXT); INSERT INTO notes VALUES ('keep me');"
  run bash "$REPO_ROOT/install.sh" dream --yes
  [ "$status" -eq 0 ]
  [ -f "$HOME/data/evals/generation/ifeval.jsonl" ]
  [ "$(ot_toml_get dream trainer_image "$OT_CONFIG")" = "ghcr.io/cgaspart/dream-trainer@$digest" ]
  [ "$(ot_toml_get '' data_dir "$OT_CONFIG")" = "$HOME/data" ]
  [ "$(sqlite3 "$HOME/data/db/opentruffle.sqlite" "SELECT body FROM notes;")" = "keep me" ]
  grep -qx "podman pull --quiet ghcr.io/cgaspart/dream-trainer@$digest" "$STUB_LOG"
  grep -qx "ot models pull --profile standard --include-dream-base --only core_hf" "$STUB_LOG"
  grep -qx "ot dream doctor --local" "$STUB_LOG"
  run bash "$REPO_ROOT/install.sh" dream --yes --skip-doctor
  [ "$status" -eq 0 ]
  [ "$(grep -c '^ot models pull' "$STUB_LOG")" = 1 ]
  [ "$(grep -c '^ot dream doctor' "$STUB_LOG")" = 1 ]
}

@test "Dream avoids large downloads and the smoke test when space is low" {
  setup_desktop_dream
  run env OT_LOCAL_FREE_DISK_GIB=42 bash "$REPO_ROOT/install.sh" dream --yes
  [ "$status" -eq 0 ]
  [ -f "$HOME/data/evals/manifest.json" ]
  [[ "$output" == *"not enough free disk space"* ]]
  [[ "$(stub_calls)" != *"ot models pull"* && "$(stub_calls)" != *"ot dream doctor"* && "$(stub_calls)" != *"podman pull"* ]]
}

@test "Dream skips unmanaged engines and rejects invalid signatures before modifying a managed install" {
  setup_desktop_dream
  printf bad >"$HOME/data/updates/0.2.1/opentruffle-0.2.1-linux-x64.tar.zst.minisig"
  sed -i 's/systemd/none/' "$OT_CONFIG"
  run bash "$REPO_ROOT/install.sh" dream --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"insights-only"* ]]
  sed -i 's/none/systemd/' "$OT_CONFIG"
  run bash "$REPO_ROOT/install.sh" dream --yes
  [ "$status" -ne 0 ]
  [ ! -e "$HOME/data/evals" ]
  [[ "$(cat "$OT_CONFIG")" != *"trainer_image"* ]]
  [[ "$(stub_calls)" != *"curl "* && "$(stub_calls)" != *"ot models pull"* && "$(stub_calls)" != *"podman "* ]]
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

  # Preserve the exact installed pack, even if it differs from the previous release.
  printf previous >"$home/data/evals/anchors.jsonl"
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
  [ "$(cat "$home/data/evals/anchors.jsonl")" = previous ]
}
