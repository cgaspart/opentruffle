#!/usr/bin/env bash
# opentruffle easy installer for Omarchy and Linux desktops.
#
#   ./install.sh                  Install and start opentruffle for your user
#                                 (systemd user service, `ot` CLI, Omarchy web app)
#   ./install.sh demo             Build and launch the Maya Lindqvist sandbox
#   ./install.sh appliance [...]  Full dedicated Strix Halo appliance install
#   ./install.sh preflight        Check hardware, Omarchy/OS, kernel and firmware
#   ./install.sh status           Show local desktop and appliance status
#   ./install.sh uninstall        Remove the local desktop install (--purge wipes data)
#
# See docs/omarchy.md and docs/install.md for details.

set -euo pipefail

if ((BASH_VERSINFO[0] < 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] < 4))); then
  echo "error: bash >= 4.4 is required" >&2
  exit 1
fi

OT_REPO_ROOT=$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd -P)
OT_SRC_DEPLOY="$OT_REPO_ROOT/deploy"

# shellcheck source=deploy/lib/common.sh
source "$OT_SRC_DEPLOY/lib/common.sh"
# shellcheck source=deploy/lib/config.sh
source "$OT_SRC_DEPLOY/lib/config.sh"
# shellcheck source=deploy/lib/omarchy.sh
source "$OT_SRC_DEPLOY/lib/omarchy.sh"

# Defaults for user-level desktop install.
: "${OT_LOCAL_PORT:=7300}"
: "${OT_LOCAL_MOCK_PORT:=7301}"
: "${OT_LOCAL_CONFIG_DIR:=${XDG_CONFIG_HOME:-$HOME/.config}/opentruffle}"
: "${OT_LOCAL_DATA_DIR:=${XDG_DATA_HOME:-$HOME/.local/share}/opentruffle}"
: "${OT_LOCAL_BIN_DIR:=$HOME/.local/bin}"
: "${OT_LOCAL_UNIT_DIR:=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
: "${OT_LOCAL_QUADLET_DIR:=${XDG_CONFIG_HOME:-$HOME/.config}/containers/systemd}"
: "${OT_LOCAL_LAUNCHD_DIR:=$HOME/Library/LaunchAgents}"
: "${OT_LOCAL_LAUNCHD_LABEL:=ai.opentruffle.local}"

ot_local_is_macos() { [[ "$(uname -s)" == Darwin ]]; }
ot_local_is_apple_silicon() { [[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]]; }

# Probe common local OpenAI-compatible servers on Apple Silicon / desktop when
# --engine-url was not supplied explicitly. Prints the first healthy base URL.
ot_local_detect_external_engine() {
  local url
  for url in "http://127.0.0.1:7301" "http://127.0.0.1:8080" "http://127.0.0.1:11434/v1" "http://127.0.0.1:1234/v1"; do
    if curl -fsS -o /dev/null --max-time 1 "${url%/v1}/health" 2>/dev/null ||
      curl -fsS -o /dev/null --max-time 1 "${url%/v1}/v1/models" 2>/dev/null; then
      printf '%s' "${url%/v1}"
      return 0
    fi
  done
  return 1
}

ot_local_apple_silicon_hint() {
  local mem_bytes mem_gib ctx=131072 quant='UD-Q4_K_XL'
  mem_bytes=$(sysctl -n hw.memsize 2>/dev/null || printf '0')
  mem_gib=$((mem_bytes / 1024 / 1024 / 1024))
  if ((mem_gib >= 96)); then
    ctx=524288
    quant='UD-Q6_K_XL'
  fi
  ot_info ""
  ot_info "  Apple Silicon external-engine quickstart (detected ${mem_gib:-?} GiB unified memory):"
  ot_info "    brew install llama.cpp ffmpeg"
  ot_info "    llama-server --host 127.0.0.1 --port 7301 --alias core -hf unsloth/Qwen4-35B-A3B-GGUF:${quant} \\"
  ot_info "      -ngl 999 -fa on --jinja -c ${ctx} -np 4 --metrics --slots"
  ot_info "    llama-server --host 127.0.0.1 --port 7302 --alias embed -hf mradermacher/harrier-oss-v1-0.6b-GGUF:Q8_0 \\"
  ot_info "      --embedding --pooling last -ngl 999 -fa on -c 32768 -np 4"
  ot_info "    ./install.sh --engine-url http://127.0.0.1:7301 --embed-url http://127.0.0.1:7302 --skip-build"
}

ot_local_render_launchd_plist() {
  local config_file=$1 log_dir="$OT_LOCAL_DATA_DIR/logs"
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$OT_LOCAL_LAUNCHD_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$OT_NODE_BIN</string>
    <string>--enable-source-maps</string>
    <string>$OT_REPO_ROOT/packages/server/dist/main.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$OT_LOCAL_DATA_DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>OT_CONFIG</key>
    <string>$config_file</string>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>$log_dir/opentruffle.log</string>
  <key>StandardErrorPath</key>
  <string>$log_dir/opentruffle.err.log</string>
</dict>
</plist>
EOF
}

OT_LOCAL_CMD=''
OT_LOCAL_ENGINE_UNITS=()
OT_LOCAL_ENGINE_URL=''
OT_LOCAL_EMBED_URL=''
OT_LOCAL_SKIP_BUILD=0
OT_LOCAL_NO_SERVICE=0
OT_LOCAL_NO_DESKTOP=0
OT_LOCAL_NO_WEB=0
OT_LOCAL_NO_VOICE=0
OT_LOCAL_RECONFIGURE=0
OT_LOCAL_PURGE=0
OT_LOCAL_PASSTHROUGH=()

ot_local_usage() {
  cat <<'EOF'
Usage: ./install.sh [COMMAND] [OPTIONS]

Commands:
  desktop (default)   Install opentruffle for the current user: builds the repo,
                      installs ~/.local/bin/ot, enables the systemd user service
                      and registers an Omarchy web app launcher (Super + Space).
  demo                Build and launch the seeded Maya Lindqvist sandbox
                      (http://127.0.0.1:7480, passphrase: devworld e2e passphrase).
  appliance [ARGS...] Run the full dedicated Strix Halo appliance installer
                      (sudo bash deploy/install.sh). Automatically passes
                      --from-source unless a release or OT_GITHUB_REPO is given.
  preflight           Run hardware, OS, kernel, firmware and disk checks.
  status              Show local desktop and/or appliance installation status.
  uninstall           Stop and remove the user systemd service, ~/.local/bin/ot
                      and desktop web app launcher. Pass --purge to also remove
                      data (~/.local/share/opentruffle) and config.

Options (desktop / uninstall):
  -n, --dry-run             Print every change without making it
  -y, --yes                 Non-interactive defaults
      --port PORT           HTTP port for opentruffle core (default: 7300)
      --mock-port PORT      Port for bundled mock-llm (default: 7301)
      --engine-url URL      Use an external OpenAI-compatible LLM server (e.g.
                            llama-server or `omarchy models`) instead of mock-llm
      --embed-url URL       External embedding server URL (defaults to --engine-url)
      --data-dir DIR        Data directory (default: ~/.local/share/opentruffle)
      --config-dir DIR      Config directory (default: ~/.config/opentruffle)
      --bin-dir DIR         Directory for `ot` CLI shim (default: ~/.local/bin)
      --skip-build          Skip `pnpm install` and `pnpm build`
      --no-service          Do not install or start systemd user services
      --no-desktop          Do not register the Omarchy/XDG desktop web app
      --no-web              Do not set up web search and the browser (Podman
                            containers ot-searxng and ot-browser)
      --no-voice            Do not download the voice models (dictation,
                            meeting transcription and speech)
      --reconfigure         Overwrite an existing ~/.config/opentruffle/opentruffle.toml
      --purge               With `uninstall`: also delete data and config directories
  -h, --help                Show this help

Examples:
  ./install.sh                                           # instant Omarchy desktop install
  ./install.sh --engine-url http://127.0.0.1:8080        # connect to a local llama-server
  ./install.sh demo                                      # try the Maya Lindqvist sandbox
  ./install.sh appliance --profile standard              # full Strix Halo box install
  ./install.sh uninstall                                 # cleanly remove local install
EOF
}

ot_local_usage_error() {
  ot_err "$*"
  ot_local_usage >&2
  exit 2
}

ot_local_valid_port() {
  [[ "$1" =~ ^[0-9]+$ ]] && ((10#$1 >= 1 && 10#$1 <= 65535))
}

ot_local_valid_url() {
  [[ "$1" =~ ^https?://[^[:space:]]+$ ]]
}

# Ensure Node.js >= 22.18 is available; sets OT_NODE_BIN.
OT_NODE_BIN=''
ot_local_ensure_node() {
  # Pick up mise shims on Omarchy even from minimal shells.
  if ! ot_have node && [[ -d "$HOME/.local/share/mise/shims" ]]; then
    PATH="$HOME/.local/share/mise/shims:$PATH"
    export PATH
  fi
  if ! ot_have node; then
    if ot_have omarchy-install-dev-env; then
      ot_info "Node.js not found; installing via Omarchy (omarchy install dev-env node)"
      ot_run omarchy-install-dev-env node
      PATH="$HOME/.local/share/mise/shims:$PATH"
      export PATH
    elif ot_have mise; then
      ot_info "Node.js not found; installing via mise (mise use --global node)"
      ot_run mise use --global node
      PATH="$HOME/.local/share/mise/shims:$PATH"
      export PATH
    fi
  fi
  if ! ot_have node; then
    if ot_is_dry_run; then
      OT_NODE_BIN=/usr/bin/node
      return 0
    fi
    ot_die "Node.js >= 22.18 is required (on Omarchy: omarchy install dev-env node)"
  fi
  OT_NODE_BIN=$(command -v node)
  local ver major minor
  ver=$("$OT_NODE_BIN" --version 2>/dev/null || true)
  ver=${ver#v}
  major=${ver%%.*}
  minor=${ver#*.}
  minor=${minor%%.*}
  if [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]]; then
    if ((major < 22 || (major == 22 && minor < 18))); then
      ot_die "Node.js v$ver is too old; opentruffle requires Node.js >= 22.18 (on Omarchy: omarchy install dev-env node)"
    fi
    ot_ok "Node.js v$ver ($OT_NODE_BIN)"
  fi
  # Standalone pnpm (such as `mise x pnpm@10`) does not prepend npm's bundled
  # node-gyp-bin directory to PATH, which better-sqlite3 needs when compiling.
  local node_gyp_bin
  node_gyp_bin="$(cd "$(dirname "$OT_NODE_BIN")/.." && pwd -P)/lib/node_modules/npm/bin/node-gyp-bin"
  if ! ot_have node-gyp && [[ -x "$node_gyp_bin/node-gyp" ]]; then
    PATH="$node_gyp_bin:$PATH"
    export PATH
  fi
}

# Resolve pnpm 10 without relying on corepack (removed in Node 25+).
# Populates OT_PNPM_CMD array.
OT_PNPM_CMD=()
ot_local_ensure_pnpm() {
  local pinned=''
  pinned=$("$OT_NODE_BIN" -e '
    const fs = require("node:fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const m = /^pnpm@([0-9]+\.[0-9]+\.[0-9]+)/.exec(pkg.packageManager || "");
    if (m) process.stdout.write(m[1]);
  ' "$OT_REPO_ROOT/package.json" 2>/dev/null || true)
  local spec="pnpm@${pinned:-10.34.9}"

  if ot_have pnpm; then
    local major
    major=$(pnpm --version 2>/dev/null | cut -d. -f1 || true)
    if [[ "$major" == 10 ]]; then
      OT_PNPM_CMD=(pnpm)
      ot_ok "pnpm $(pnpm --version) ($(command -v pnpm))"
      return 0
    fi
  fi
  if ot_have mise; then
    if ot_is_dry_run; then
      OT_PNPM_CMD=(mise x "$spec" -- pnpm)
      ot_ok "using $spec via mise"
      return 0
    fi
    local mise_pnpm=''
    mise_pnpm=$(mise x "$spec" -- which pnpm 2>/dev/null || true)
    if [[ -n "$mise_pnpm" && -x "$mise_pnpm" ]]; then
      # Prepend the mise-installed pnpm directory to PATH (ahead of mise shims)
      # so nested `pnpm` calls inside package.json scripts and dev.mjs resolve
      # without needing a global mise pnpm default, while keeping node-gyp-bin.
      PATH="$(dirname "$mise_pnpm"):$PATH"
      export PATH
      OT_PNPM_CMD=("$mise_pnpm")
      ot_ok "using $spec ($mise_pnpm)"
      return 0
    fi
    OT_PNPM_CMD=(mise x "$spec" -- pnpm)
    ot_ok "using $spec via mise"
    return 0
  fi
  if ot_have npx; then
    OT_PNPM_CMD=(npx --yes "$spec")
    ot_ok "using $spec via npx"
    return 0
  fi
  if ot_have pnpm; then
    OT_PNPM_CMD=(pnpm)
    ot_warn "using system pnpm $(pnpm --version) (repo pins $spec)"
    return 0
  fi
  if ot_is_dry_run; then
    OT_PNPM_CMD=(npx --yes "$spec")
    return 0
  fi
  ot_die "pnpm 10 is required (install with: mise use --global $spec)"
}

ot_local_build() {
  if [[ "$OT_LOCAL_SKIP_BUILD" == 1 ]]; then
    ot_info "skipping build (--skip-build)"
    return 0
  fi
  ot_heading "installing dependencies and building workspace"
  if ot_is_dry_run; then
    printf '+ (cd %s && %s install --frozen-lockfile && %s build)\n' \
      "$OT_REPO_ROOT" "$(ot_quote "${OT_PNPM_CMD[@]}")" "$(ot_quote "${OT_PNPM_CMD[@]}")"
    return 0
  fi
  (cd "$OT_REPO_ROOT" && "${OT_PNPM_CMD[@]}" install --frozen-lockfile && "${OT_PNPM_CMD[@]}" build)
  ot_ok "workspace built"
}

ot_local_render_toml() {
  local core_url=$1 embed_url=$2 gufo_url=$3 use_mock=$4 hw_line=''
  if [[ "$use_mock" == 1 ]]; then
    printf '# Bundled mock-llm selected by ./install.sh\n'
  fi
  if ot_local_is_apple_silicon; then
    hw_line='hardware = "apple-silicon"
'
  fi
  cat <<EOF
# opentruffle local desktop configuration, written by ./install.sh.
# Edit freely and restart with: systemctl --user restart opentruffle-local
${hw_line}data_dir = "$OT_LOCAL_DATA_DIR"
dev = true
log_level = "info"

[server]
host = "127.0.0.1"
port = $OT_LOCAL_PORT

[lan]
enabled = false

[engines]
supervisor = "none"
core_url = "$core_url"
embed_url = "$embed_url"
gufo_url = "$gufo_url"
EOF
}

ot_local_render_cli_wrapper() {
  local config_file=$1
  cat <<EOF
#!/bin/sh
# opentruffle CLI shim installed by ./install.sh (local desktop mode).
: "\${OT_CONFIG:=$config_file}"
export OT_CONFIG
exec "$OT_NODE_BIN" --enable-source-maps "$OT_REPO_ROOT/packages/cli/dist/ot.js" "\$@"
EOF
}

ot_local_render_mock_unit() {
  cat <<EOF
# opentruffle local mock-llm engine (installed by ./install.sh).
[Unit]
Description=opentruffle local mock LLM engine
PartOf=opentruffle-local.service

[Service]
Type=simple
WorkingDirectory=$OT_REPO_ROOT
Environment=MOCK_HOST=127.0.0.1
Environment=MOCK_PORT=$OT_LOCAL_MOCK_PORT
ExecStart=$OT_NODE_BIN $OT_REPO_ROOT/packages/mock-llm/dist/index.js
Restart=on-failure
RestartSec=2
EOF
}

ot_local_render_core_unit() {
  local config_file=$1 use_mock=$2
  local -a wants=("${OT_LOCAL_ENGINE_UNITS[@]}" "${OT_LOCAL_WEB_UNITS[@]}")
  cat <<EOF
# opentruffle local desktop server (installed by ./install.sh).
[Unit]
Description=opentruffle personal AI server (local desktop)
Wants=${wants[*]/%/.service}
After=network-online.target$([[ "$use_mock" == 1 ]] && printf ' opentruffle-local-mock.service')
$([[ "$use_mock" == 1 ]] && printf 'Requires=opentruffle-local-mock.service\n')
[Service]
Type=simple
WorkingDirectory=$OT_LOCAL_DATA_DIR
Environment=OT_CONFIG=$config_file
Environment=NODE_ENV=production
ExecStart=$OT_NODE_BIN --enable-source-maps $OT_REPO_ROOT/packages/server/dist/main.js
UMask=0077
Restart=on-failure
RestartSec=3
TimeoutStopSec=25

[Install]
WantedBy=default.target
EOF
}

ot_local_wait_healthy() {
  local url="http://127.0.0.1:$OT_LOCAL_PORT/api/auth/status" timeout=${1:-30} deadline
  if ot_is_dry_run; then
    printf '+ wait for %s (up to %ss)\n' "$url" "$timeout"
    return 0
  fi
  deadline=$(($(ot_now) + timeout))
  while (($(ot_now) < deadline)); do
    if curl -fsS -o /dev/null --max-time 3 "$url" 2>/dev/null; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# Web search (SearXNG) and the browser run as rootless Podman Quadlets, the same ones the appliance
# installs (deploy/quadlets), pointed at this user's directories and tied to opentruffle-local.
OT_LOCAL_WEB_UNITS=(ot-searxng ot-browser)

ot_local_render_quadlet() {
  local unit=$1
  sed -e "s|/var/lib/opentruffle|$OT_LOCAL_DATA_DIR|g" \
    -e "s|%h/.config/opentruffle|$OT_LOCAL_CONFIG_DIR|g" \
    -e '/^\[Unit\]/a PartOf=opentruffle-local.service' \
    -e '/^\[Install\]/,$d' \
    "$OT_SRC_DEPLOY/quadlets/$unit.container"
  # Quadlet makes every rootless container wait for the system's network-online.target, which a
  # desktop may never reach: each start would then hang until that wait times out (90 seconds).
  printf '\n[Quadlet]\nDefaultDependencies=false\n'
}

ot_local_install_web() {
  if [[ "$OT_LOCAL_NO_WEB" == 1 ]]; then
    ot_info "skipping web search and the browser (--no-web)"
    return 0
  fi
  if [[ "$OT_LOCAL_NO_SERVICE" == 1 ]] || ! ot_have systemctl; then
    ot_info "skipping web search and the browser (they run as systemd user services)"
    return 0
  fi
  ot_heading "setting up web search and the browser"
  if ! ot_have podman && ! ot_is_dry_run; then
    ot_warn "podman is not installed; web search and the browser will not work (install podman and run this again)"
    return 0
  fi
  local searxng='localhost/opentruffle/searxng:current' browser='localhost/opentruffle/browser:current'
  if ot_is_dry_run || ! podman image exists "$searxng"; then
    if ! ot_run podman pull --quiet docker.io/searxng/searxng:latest ||
      ! ot_run podman tag docker.io/searxng/searxng:latest "$searxng"; then
      ot_warn "could not pull the SearXNG image; web search will not work until you run this again"
    fi
  fi
  if ot_is_dry_run || [[ "$OT_LOCAL_SKIP_BUILD" != 1 ]] || ! podman image exists "$browser"; then
    ot_info "building the browser image (a few minutes the first time)"
    ot_run podman build --quiet -f "$OT_SRC_DEPLOY/containers/browser.Containerfile" -t "$browser" "$OT_REPO_ROOT" ||
      ot_warn "building the browser image failed; the browser will not work until you run this again"
  fi
  # Bind-mounted into ot-browser, so it must exist before the container starts.
  ot_mkdir "$OT_LOCAL_DATA_DIR/browser-profiles" 0700 "$(id -un)" "$(id -gn)"
  ot_mkdir "$OT_LOCAL_QUADLET_DIR" 0755 "$(id -un)" "$(id -gn)"
  local unit
  for unit in "${OT_LOCAL_WEB_UNITS[@]}"; do
    # A unit without its image would only fail and restart forever.
    ot_is_dry_run || podman image exists "localhost/opentruffle/${unit#ot-}:current" || continue
    ot_local_render_quadlet "$unit" |
      ot_write_file "$OT_LOCAL_QUADLET_DIR/$unit.container" 0644 "$(id -un)" "$(id -gn)"
  done
}

# The voice models only (about 1 GB); the chat and embedding models are up to --engine-url.
ot_local_install_voice() {
  if [[ "$OT_LOCAL_NO_VOICE" == 1 ]]; then
    ot_info "skipping the voice models (--no-voice)"
    return 0
  fi
  ot_heading "downloading the voice models"
  ot_run "$OT_LOCAL_BIN_DIR/ot" models pull --only stt,vad,tts ||
    ot_warn "downloading the voice models failed; voice will not work until you run: ot models pull --only stt,vad,tts"
  if ot_have ffmpeg; then
    ot_ok "ffmpeg available (video captioning and iOS Safari MP4 dictation)"
  else
    local hint="install ffmpeg"
    case "${OT_OS_ID:-$(uname -s)}" in
      omarchy) hint="omarchy pkg add ffmpeg" ;;
      arch) hint="sudo pacman -S ffmpeg" ;;
      ubuntu | debian) hint="sudo apt install ffmpeg" ;;
      fedora) hint="sudo dnf install ffmpeg-free" ;;
      Darwin) hint="brew install ffmpeg" ;;
    esac
    ot_warn "ffmpeg is not installed; video captioning and iOS Safari MP4 dictation need it ($hint)"
  fi
}

# Keep the server up when Dream stops one of its engines. Wants= starts them on boot
# but lets the supervisor release GPU memory and restart them independently.
ot_local_managed_units() {
  local config_file=$1 data_dir profile recorded=''
  data_dir=$(ot_toml_get '' data_dir "$config_file" || printf '%s' "$OT_LOCAL_DATA_DIR")
  profile=$(ot_toml_get '' profile "$config_file" || printf standard)
  if [[ -f "$data_dir/engines/profile" ]]; then
    read -r -n 32 recorded <"$data_dir/engines/profile" || true
    if ot_valid_profile "$recorded"; then profile=$recorded; fi
  fi
  case "$profile" in
    turbo | max) OT_LOCAL_ENGINE_UNITS=(ot-gufo ot-llm-embed) ;;
    standard | lean) OT_LOCAL_ENGINE_UNITS=(ot-llm-core ot-llm-embed) ;;
    *) ot_die "unknown profile in $config_file" ;;
  esac
}

ot_cmd_desktop() {
  if [[ "$(id -u)" == 0 && "${OT_ALLOW_ROOT_DESKTOP:-0}" != 1 ]] && ! ot_is_dry_run; then
    ot_die "run './install.sh desktop' as your regular user (not root). For the full system appliance install, run './install.sh appliance'."
  fi
  ot_parse_os_release || true
  local mode_note=''
  ot_is_dry_run && mode_note=' (dry-run: nothing is changed)'
  ot_info "opentruffle desktop installer on ${OT_OS_PRETTY:-$(uname -s)}$mode_note"

  ot_heading "checking Node.js and pnpm"
  ot_local_ensure_node
  ot_local_ensure_pnpm
  ot_local_build

  local use_mock=1 core_url embed_url gufo_url keep_config=0
  local config_file="$OT_LOCAL_CONFIG_DIR/opentruffle.toml"
  if [[ -f "$config_file" && "$OT_LOCAL_RECONFIGURE" != 1 && -z "$OT_LOCAL_ENGINE_URL" ]]; then
    keep_config=1
  elif [[ -z "$OT_LOCAL_ENGINE_URL" ]] && ot_local_is_apple_silicon && ! ot_is_dry_run; then
    local detected=''
    detected=$(ot_local_detect_external_engine || true)
    if [[ -n "$detected" ]]; then
      ot_ok "detected running local LLM server at $detected"
      OT_LOCAL_ENGINE_URL=$detected
      if [[ -z "$OT_LOCAL_EMBED_URL" ]] && curl -fsS -o /dev/null --max-time 1 "http://127.0.0.1:7302/health" 2>/dev/null; then
        OT_LOCAL_EMBED_URL="http://127.0.0.1:7302"
        ot_ok "detected running embedding server at $OT_LOCAL_EMBED_URL"
      fi
    fi
  fi
  if ((keep_config)); then
    # A previously configured desktop can own the real engines on the very port
    # the bundled mock would bind. Match the config we are about to keep.
    use_mock=0
    core_url=$(ot_toml_get engines core_url "$config_file" || true)
    embed_url=$(ot_toml_get engines embed_url "$config_file" || true)
    if [[ "$(ot_toml_get engines supervisor "$config_file" || true)" == "systemd" ]]; then
      ot_local_managed_units "$config_file"
    elif [[ "$embed_url" == "$core_url" && "$core_url" =~ ^http://127\.0\.0\.1:([0-9]+)$ ]]; then
      # An external llama-server can use the mock's port, too. Older installs
      # have only the mock unit. The comment also covers a first --no-service install.
      local saved_port=${BASH_REMATCH[1]}
      if [[ -f "$OT_LOCAL_UNIT_DIR/opentruffle-local-mock.service" ]] ||
        grep -Fxq '# Bundled mock-llm selected by ./install.sh' "$config_file"; then
        ot_local_valid_port "$saved_port" || ot_die "invalid mock port in $config_file"
        OT_LOCAL_MOCK_PORT=$saved_port
        use_mock=1
      fi
    fi
  elif [[ -n "$OT_LOCAL_ENGINE_URL" ]]; then
    use_mock=0
    core_url=${OT_LOCAL_ENGINE_URL%/}
    embed_url=${OT_LOCAL_EMBED_URL:-$core_url}
    embed_url=${embed_url%/}
    gufo_url=$core_url
  else
    core_url="http://127.0.0.1:$OT_LOCAL_MOCK_PORT"
    embed_url=$core_url
    gufo_url=$core_url
  fi

  ot_heading "configuring directories, config and CLI"
  ot_mkdir "$OT_LOCAL_DATA_DIR" 0700 "$(id -un)" "$(id -gn)"
  ot_mkdir "$OT_LOCAL_CONFIG_DIR" 0700 "$(id -un)" "$(id -gn)"
  ot_mkdir "$OT_LOCAL_BIN_DIR" 0755 "$(id -un)" "$(id -gn)"

  if ((keep_config)); then
    ot_ok "keeping existing $config_file (pass --reconfigure to overwrite)"
  else
    ot_local_render_toml "$core_url" "$embed_url" "$gufo_url" "$use_mock" |
      ot_write_file "$config_file" 0600 "$(id -un)" "$(id -gn)"
    ot_ok "wrote $config_file"
  fi

  ot_local_render_cli_wrapper "$config_file" |
    ot_write_file "$OT_LOCAL_BIN_DIR/ot" 0755 "$(id -un)" "$(id -gn)"
  ot_ok "installed CLI shim at $OT_LOCAL_BIN_DIR/ot"

  ot_local_install_voice
  ot_local_install_web

  if [[ "$OT_LOCAL_NO_SERVICE" != 1 ]] && ot_have systemctl; then
    ot_heading "installing systemd user service"
    ot_mkdir "$OT_LOCAL_UNIT_DIR" 0755 "$(id -un)" "$(id -gn)"
    if [[ "$use_mock" == 1 ]]; then
      ot_local_render_mock_unit |
        ot_write_file "$OT_LOCAL_UNIT_DIR/opentruffle-local-mock.service" 0644 "$(id -un)" "$(id -gn)"
    else
      ot_run systemctl --user stop opentruffle-local-mock.service 2>/dev/null || true
      ot_rm_file "$OT_LOCAL_UNIT_DIR/opentruffle-local-mock.service"
    fi
    ot_local_render_core_unit "$config_file" "$use_mock" |
      ot_write_file "$OT_LOCAL_UNIT_DIR/opentruffle-local.service" 0644 "$(id -un)" "$(id -gn)"
    ot_run systemctl --user daemon-reload
    ot_run systemctl --user enable opentruffle-local.service
    ot_run systemctl --user restart opentruffle-local.service
    local unit
    for unit in "${OT_LOCAL_WEB_UNITS[@]}"; do
      [[ -f "$OT_LOCAL_QUADLET_DIR/$unit.container" ]] || continue
      ot_run systemctl --user start "$unit.service" ||
        ot_warn "$unit did not start; check: journalctl --user -u $unit -n 50"
    done
    if ot_local_wait_healthy 30; then
      ot_ok "opentruffle-local.service is healthy at http://127.0.0.1:$OT_LOCAL_PORT"
    else
      ot_warn "opentruffle-local.service did not respond on http://127.0.0.1:$OT_LOCAL_PORT within 30s; check: journalctl --user -u opentruffle-local -n 50"
    fi
  elif [[ "$OT_LOCAL_NO_SERVICE" != 1 ]] && ot_local_is_macos && ot_have launchctl; then
    ot_heading "installing macOS launchd service"
    local plist="$OT_LOCAL_LAUNCHD_DIR/$OT_LOCAL_LAUNCHD_LABEL.plist"
    ot_mkdir "$OT_LOCAL_LAUNCHD_DIR" 0755 "$(id -un)" "$(id -gn)"
    ot_mkdir "$OT_LOCAL_DATA_DIR/logs" 0700 "$(id -un)" "$(id -gn)"
    ot_local_render_launchd_plist "$config_file" |
      ot_write_file "$plist" 0644 "$(id -un)" "$(id -gn)"
    ot_run launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
    ot_run launchctl bootstrap "gui/$(id -u)" "$plist"
    if ot_local_wait_healthy 30; then
      ot_ok "$OT_LOCAL_LAUNCHD_LABEL is healthy at http://127.0.0.1:$OT_LOCAL_PORT"
    else
      ot_warn "$OT_LOCAL_LAUNCHD_LABEL did not respond within 30s; check $OT_LOCAL_DATA_DIR/logs/opentruffle.err.log"
    fi
  elif [[ "$OT_LOCAL_NO_SERVICE" == 1 ]]; then
    ot_info "skipping systemd user service (--no-service)"
  else
    ot_warn "systemctl not found; start manually with: OT_CONFIG=$config_file $OT_NODE_BIN $OT_REPO_ROOT/packages/server/dist/main.js"
  fi

  local url="http://127.0.0.1:$OT_LOCAL_PORT"
  if [[ "$OT_LOCAL_NO_DESKTOP" != 1 ]]; then
    ot_heading "installing desktop launcher"
    ot_omarchy_desktop_install "$url" "$(id -un)"
  fi

  ot_heading "opentruffle is ready"
  ot_info "  Web app:   $url"
  if ot_have omarchy-webapp-install && [[ "$OT_LOCAL_NO_DESKTOP" != 1 ]]; then
    ot_info "  Launcher:  press Super + Space and search for 'opentruffle'"
  fi
  ot_info "  CLI:       $OT_LOCAL_BIN_DIR/ot --help"
  if [[ ":$PATH:" != *":$OT_LOCAL_BIN_DIR:"* ]]; then
    ot_info "  Note:      add '$OT_LOCAL_BIN_DIR' to your PATH (in ~/.bashrc)"
  fi
  ot_info "  Config:    $config_file"
  ot_info "  Data:      $OT_LOCAL_DATA_DIR"
  if [[ "$use_mock" == 1 ]]; then
    ot_info "  Backend:   mock-llm (scripted replies; connect a real local model with:"
    ot_info "             ./install.sh --engine-url http://127.0.0.1:<port> --skip-build)"
    if ot_local_is_apple_silicon; then
      ot_local_apple_silicon_hint
    fi
  elif ((${#OT_LOCAL_ENGINE_UNITS[@]})); then
    ot_info "  Backend:   systemd (${OT_LOCAL_ENGINE_UNITS[*]})"
  elif ((keep_config)); then
    ot_info "  Backend:   existing engine configuration in $config_file"
  else
    ot_info "  Backend:   $core_url (embeddings: $embed_url)"
  fi
  if [[ "$OT_LOCAL_NO_SERVICE" != 1 ]] && ot_have systemctl; then
    ot_info "  Logs:      journalctl --user -u opentruffle-local -f"
  fi
  ot_info "  Uninstall: ./install.sh uninstall"
}

ot_cmd_demo() {
  ot_heading "starting the Maya Lindqvist sandbox demo"
  ot_local_ensure_node
  ot_local_ensure_pnpm
  if ot_is_dry_run; then
    printf '+ (cd %s && %s install --frozen-lockfile && %s demo)\n' \
      "$OT_REPO_ROOT" "$(ot_quote "${OT_PNPM_CMD[@]}")" "$(ot_quote "${OT_PNPM_CMD[@]}")"
    return 0
  fi
  ot_info "Sign in with passphrase: devworld e2e passphrase"
  cd "$OT_REPO_ROOT"
  "${OT_PNPM_CMD[@]}" install --frozen-lockfile
  exec "${OT_PNPM_CMD[@]}" demo
}

ot_cmd_appliance() {
  local args=("${OT_LOCAL_PASSTHROUGH[@]}")
  local has_source=0 a
  for a in "${args[@]}"; do
    case "$a" in
      --from-source | --no-from-source | --source-dir | --source-dir=* | --version | --version=* | --release-tarball | --release-tarball=* | --tarball | --tarball=*)
        has_source=1
        ;;
    esac
  done
  if [[ $has_source == 0 && -z "${OT_GITHUB_REPO:-}" ]]; then
    ot_info "building from this checkout with --from-source (pass --no-from-source or set OT_GITHUB_REPO to use a signed release)"
    args=(--from-source "${args[@]}")
  fi
  if ot_is_dry_run; then
    args=(--dry-run "${args[@]}")
    exec bash "$OT_SRC_DEPLOY/install.sh" "${args[@]}"
  fi
  if [[ "$(id -u)" == 0 ]]; then
    exec bash "$OT_SRC_DEPLOY/install.sh" "${args[@]}"
  fi
  exec sudo -E bash "$OT_SRC_DEPLOY/install.sh" "${args[@]}"
}

ot_cmd_status() {
  ot_heading "local desktop install"
  local config_file="$OT_LOCAL_CONFIG_DIR/opentruffle.toml"
  ot_info "  config:   $([[ -f "$config_file" ]] && printf '%s' "$config_file" || printf 'not installed')"
  ot_info "  data:     $([[ -d "$OT_LOCAL_DATA_DIR" ]] && printf '%s' "$OT_LOCAL_DATA_DIR" || printf 'not created')"
  ot_info "  cli:      $([[ -x "$OT_LOCAL_BIN_DIR/ot" ]] && printf '%s' "$OT_LOCAL_BIN_DIR/ot" || printf 'not installed')"
  local desktop_file="$HOME/.local/share/applications/$OT_DESKTOP_APP_NAME.desktop"
  ot_info "  launcher: $([[ -f "$desktop_file" ]] && printf '%s' "$desktop_file" || printf 'not installed')"
  if ot_have systemctl; then
    local st
    st=$(systemctl --user is-active opentruffle-local.service 2>/dev/null || true)
    ot_info "  service:  ${st:-inactive}"
  elif ot_local_is_macos && ot_have launchctl; then
    local st='inactive'
    launchctl print "gui/$(id -u)/$OT_LOCAL_LAUNCHD_LABEL" >/dev/null 2>&1 && st='active'
    ot_info "  service:  $st ($OT_LOCAL_LAUNCHD_LABEL)"
  fi
  if curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:$OT_LOCAL_PORT/api/auth/status" 2>/dev/null; then
    ot_ok "  health:   responding on http://127.0.0.1:$OT_LOCAL_PORT"
  else
    ot_info "  health:   not listening on http://127.0.0.1:$OT_LOCAL_PORT"
  fi
  if [[ -e "$OT_OPT/current/VERSION" || -e "$OT_CONFIG_FILE" ]]; then
    ot_heading "system appliance install"
    bash "$OT_SRC_DEPLOY/install.sh" status || true
  fi
}

ot_cmd_uninstall() {
  ot_heading "removing local opentruffle desktop install"
  if ot_have systemctl; then
    ot_run systemctl --user disable --now opentruffle-local.service 2>/dev/null || true
    ot_run systemctl --user stop opentruffle-local-mock.service 2>/dev/null || true
  elif ot_local_is_macos && ot_have launchctl; then
    local plist="$OT_LOCAL_LAUNCHD_DIR/$OT_LOCAL_LAUNCHD_LABEL.plist"
    if [[ -f "$plist" ]]; then
      ot_run launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
      ot_rm_file "$plist"
    fi
  fi
  ot_rm_file "$OT_LOCAL_UNIT_DIR/opentruffle-local.service"
  ot_rm_file "$OT_LOCAL_UNIT_DIR/opentruffle-local-mock.service"
  local unit
  for unit in "${OT_LOCAL_WEB_UNITS[@]}"; do
    [[ -f "$OT_LOCAL_QUADLET_DIR/$unit.container" ]] || continue
    ot_run systemctl --user stop "$unit.service" 2>/dev/null || true
    ot_rm_file "$OT_LOCAL_QUADLET_DIR/$unit.container"
  done
  if ot_have systemctl; then
    ot_run systemctl --user daemon-reload 2>/dev/null || true
  fi
  ot_rm_file "$OT_LOCAL_BIN_DIR/ot"
  ot_omarchy_desktop_remove "$(id -un)" || true

  if [[ "$OT_LOCAL_PURGE" == 1 ]]; then
    if ot_confirm "Delete all local opentruffle data ($OT_LOCAL_DATA_DIR) and config ($OT_LOCAL_CONFIG_DIR)?" n; then
      ot_run rm -rf -- "$OT_LOCAL_DATA_DIR" "$OT_LOCAL_CONFIG_DIR"
      ot_ok "removed data and config"
    else
      ot_info "kept $OT_LOCAL_DATA_DIR and $OT_LOCAL_CONFIG_DIR"
    fi
  else
    ot_info "kept data ($OT_LOCAL_DATA_DIR) and config ($OT_LOCAL_CONFIG_DIR); pass --purge to delete them"
  fi
  ot_ok "local opentruffle install removed"
}

ot_local_parse_args() {
  local arg inline value
  # Detect `appliance` first so every remaining flag passes straight through.
  if (($# > 0)) && [[ "$1" == appliance ]]; then
    OT_LOCAL_CMD=appliance
    shift
    OT_LOCAL_PASSTHROUGH=("$@")
    return 0
  fi

  while (($#)); do
    arg=$1
    shift
    inline=0
    if [[ "$arg" == --*=* ]]; then
      set -- "${arg#*=}" "$@"
      arg=${arg%%=*}
      inline=1
    fi
    case "$arg" in
      --port | --mock-port | --engine-url | --embed-url | --data-dir | --config-dir | --bin-dir)
        if (($# == 0)) || [[ $inline == 0 && ("$1" == -* || -z "$1") ]]; then
          ot_local_usage_error "$arg needs a value"
        fi
        value=$1
        shift
        inline=0
        ;;
    esac
    case "$arg" in
      -n | --dry-run) OT_DRY_RUN=1 ;;
      -y | --yes) OT_ASSUME_YES=1 ;;
      -v | --verbose) OT_VERBOSE=1 ;;
      -h | --help)
        ot_local_usage
        exit 0
        ;;
      --port)
        ot_local_valid_port "$value" || ot_local_usage_error "invalid port '$value'"
        OT_LOCAL_PORT=$value
        ;;
      --mock-port)
        ot_local_valid_port "$value" || ot_local_usage_error "invalid mock port '$value'"
        OT_LOCAL_MOCK_PORT=$value
        ;;
      --engine-url)
        ot_local_valid_url "$value" || ot_local_usage_error "invalid engine URL '$value' (expected http:// or https://)"
        OT_LOCAL_ENGINE_URL=$value
        ;;
      --embed-url)
        ot_local_valid_url "$value" || ot_local_usage_error "invalid embed URL '$value' (expected http:// or https://)"
        OT_LOCAL_EMBED_URL=$value
        ;;
      --data-dir) OT_LOCAL_DATA_DIR=$value ;;
      --config-dir) OT_LOCAL_CONFIG_DIR=$value ;;
      --bin-dir) OT_LOCAL_BIN_DIR=$value ;;
      --skip-build) OT_LOCAL_SKIP_BUILD=1 ;;
      --no-service) OT_LOCAL_NO_SERVICE=1 ;;
      --no-desktop) OT_LOCAL_NO_DESKTOP=1 ;;
      --no-web) OT_LOCAL_NO_WEB=1 ;;
      --no-voice) OT_LOCAL_NO_VOICE=1 ;;
      --reconfigure) OT_LOCAL_RECONFIGURE=1 ;;
      --purge) OT_LOCAL_PURGE=1 ;;
      -*) ot_local_usage_error "unknown option '$arg'" ;;
      *)
        if [[ -z "$OT_LOCAL_CMD" ]]; then
          OT_LOCAL_CMD=$arg
          if [[ "$OT_LOCAL_CMD" == appliance ]]; then
            OT_LOCAL_PASSTHROUGH=("$@")
            break
          fi
        else
          ot_local_usage_error "unexpected argument '$arg'"
        fi
        ;;
    esac
    [[ $inline == 0 ]] || ot_local_usage_error "$arg does not take a value"
  done
  OT_LOCAL_CMD=${OT_LOCAL_CMD:-desktop}
  export OT_DRY_RUN OT_ASSUME_YES OT_VERBOSE
}

ot_local_main() {
  ot_local_parse_args "$@"
  case "$OT_LOCAL_CMD" in
    desktop) ot_cmd_desktop ;;
    demo) ot_cmd_demo ;;
    appliance) ot_cmd_appliance ;;
    preflight) exec bash "$OT_SRC_DEPLOY/install.sh" preflight ;;
    status) ot_cmd_status ;;
    uninstall) ot_cmd_uninstall ;;
    help) ot_local_usage ;;
    *) ot_local_usage_error "unknown command '$OT_LOCAL_CMD'" ;;
  esac
}

ot_local_main "$@"
