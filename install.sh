#!/usr/bin/env bash
# opentruffle easy installer for Omarchy and Linux desktops.
#
#   ./install.sh                  Install and start opentruffle for your user
#                                 (systemd user service, `ot` CLI, Omarchy web app)
#   ./install.sh dream            Set up or repair Dream (eval pack, trainer, checkpoint, check)
#   ./install.sh demo             Build and launch the Maya Lindqvist sandbox
#   ./install.sh appliance [...]  Full dedicated Strix Halo appliance install
#   ./install.sh preflight        Check hardware, Omarchy/OS, kernel and firmware
#   ./install.sh tailscale        Allow this Linux user to manage Tailscale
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
# shellcheck source=deploy/lib/evals.sh
source "$OT_SRC_DEPLOY/lib/evals.sh"
# shellcheck source=deploy/lib/images.sh
source "$OT_SRC_DEPLOY/lib/images.sh"
# shellcheck source=deploy/lib/omarchy.sh
source "$OT_SRC_DEPLOY/lib/omarchy.sh"

# Defaults for user-level desktop install.
: "${OT_LOCAL_PORT:=7300}"
: "${OT_LOCAL_MOCK_PORT:=7301}"
: "${OT_DREAM_CHECKPOINT_GB:=114}"
: "${OT_DREAM_CHECKPOINT_MIN_GIB:=125}"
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
OT_LOCAL_ENGINE_URL=''
OT_LOCAL_EMBED_URL=''
OT_LOCAL_SKIP_BUILD=0
OT_LOCAL_NO_SERVICE=0
OT_LOCAL_NO_DESKTOP=0
OT_LOCAL_NO_WEB=0
OT_LOCAL_NO_VOICE=0
OT_LOCAL_NO_DREAM=0
OT_LOCAL_NO_DREAM_BASE=0
OT_LOCAL_SKIP_DOCTOR=0
OT_LOCAL_TAILSCALE_OPERATOR=0
OT_LOCAL_RECONFIGURE=0
OT_LOCAL_PURGE=0
OT_LOCAL_UPDATE_APPLY_STAGED=0
OT_LOCAL_UPDATE_VERSION=''
OT_LOCAL_UPDATE_TARBALL=''
OT_LOCAL_PUBKEY_ARG=''
OT_LOCAL_PASSTHROUGH=()
OT_LOCAL_CONFIG_CHANGED=0
OT_DREAM_EVALS_SRC=''
OT_DREAM_MANIFEST_SRC=''

ot_local_usage() {
  cat <<'EOF'
Usage: ./install.sh [COMMAND] [OPTIONS]

Commands:
  desktop (default)   Install opentruffle for the current user: builds the repo,
                      installs ~/.local/bin/ot, enables the systemd user service
                      and registers an Omarchy web app launcher (Super + Space).
  dream               Set up or repair Dream on an existing desktop install
                      (verified eval pack, pinned trainer container, optional
                      bf16 training checkpoint with disk check, and smoke test).
                      Also accepts `repair-dream`.
  demo                Build and launch the seeded Maya Lindqvist sandbox
                      (http://127.0.0.1:7480, passphrase: devworld e2e passphrase).
  appliance [ARGS...] Run the full dedicated Strix Halo appliance installer
                      (sudo bash deploy/install.sh). Automatically passes
                      --from-source unless a release or OT_GITHUB_REPO is given.
  preflight           Run hardware, OS, kernel, firmware and disk checks.
  tailscale           Grant the current Linux desktop user Tailscale operator
                      permissions (uses sudo). Does not publish the app.
  status              Show local desktop and/or appliance installation status.
  update              Apply a staged release (--apply-staged) or install a
                      signed GitHub release (--version V) for local desktop,
                      with automatic rollback on failure.
  uninstall           Stop and remove the user systemd service, ~/.local/bin/ot
                      and desktop web app launcher. Pass --purge to also remove
                      data (~/.local/share/opentruffle) and config.

Options (desktop / dream / uninstall):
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
      --no-dream            Do not install the Dream evaluation pack or trainer setup
      --no-dream-base       Skip downloading the ~114 GB bf16 Dream training checkpoint
      --skip-doctor         Skip the post-setup `ot dream doctor` smoke test
      --tailscale-operator  Also run the optional tailscale command (Linux)
      --reconfigure         Overwrite an existing ~/.config/opentruffle/opentruffle.toml
      --purge               With `uninstall`: also delete data and config directories
  -h, --help                Show this help

Examples:
  ./install.sh                                           # instant Omarchy desktop install
  ./install.sh dream                                     # set up or repair Dream in place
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
: "${OT_NODE_BIN:=}"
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
  local config_file=$1 cli_entry=${2:-$OT_REPO_ROOT/packages/cli/dist/ot.js}
  cat <<EOF
#!/bin/sh
# opentruffle CLI shim installed by ./install.sh (local desktop mode).
: "\${OT_CONFIG:=$config_file}"
export OT_CONFIG
exec "$OT_NODE_BIN" --enable-source-maps "$cli_entry" "\$@"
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
  local config_file=$1 use_mock=$2 server_entry=${3:-$OT_REPO_ROOT/packages/server/dist/main.js}
  cat <<EOF
# opentruffle local desktop server (installed by ./install.sh).
[Unit]
Description=opentruffle personal AI server (local desktop)
Wants=${OT_LOCAL_WEB_UNITS[*]/%/.service}
After=network-online.target$([[ "$use_mock" == 1 ]] && printf ' opentruffle-local-mock.service')
$([[ "$use_mock" == 1 ]] && printf 'Requires=opentruffle-local-mock.service\n')
[Service]
Type=simple
WorkingDirectory=$OT_LOCAL_DATA_DIR
Environment=OT_CONFIG=$config_file
Environment=NODE_ENV=production
Environment=OT_UPDATE_UNIT=user:opentruffle-local-update.service
ExecStart=$OT_NODE_BIN --enable-source-maps $server_entry
UMask=0077
Restart=on-failure
RestartSec=3
TimeoutStopSec=25

[Install]
WantedBy=default.target
EOF
}

ot_local_render_update_unit() {
  local config_file=$1
  cat <<EOF
# opentruffle local desktop staged updater (installed by ./install.sh).
[Unit]
Description=opentruffle apply staged update (local desktop)
After=network-online.target

[Service]
Type=oneshot
Environment=OT_CONFIG=$config_file
Environment=OT_LOCAL_CONFIG_DIR=$OT_LOCAL_CONFIG_DIR
Environment=OT_LOCAL_DATA_DIR=$OT_LOCAL_DATA_DIR
Environment=OT_LOCAL_BIN_DIR=$OT_LOCAL_BIN_DIR
Environment=OT_LOCAL_UNIT_DIR=$OT_LOCAL_UNIT_DIR
Environment=OT_LOCAL_PORT=$OT_LOCAL_PORT
Environment=OT_NODE_BIN=$OT_NODE_BIN
ExecStart=/usr/bin/env bash $OT_REPO_ROOT/install.sh update --apply-staged --yes
TimeoutStartSec=15m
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

# ---------------------------------------------------------------------------
# Dream prerequisites (eval pack, pinned trainer container, bf16 checkpoint)
# ---------------------------------------------------------------------------

# Verify a built Dream eval pack directory (15 likelihood metrics, anchors, 2 generation suites + sha256).
ot_local_evals_verify() {
  local dir=$1
  [[ -d "$dir" && -f "$dir/manifest.json" && ! -L "$dir/manifest.json" ]] || return 1
  if ot_have jq && ot_have sha256sum; then
    ot_evals_verify "$dir" >/dev/null 2>&1
    return $?
  fi
  [[ -n "${OT_NODE_BIN:-}" && -x "${OT_NODE_BIN:-}" ]] || ot_local_ensure_node
  "$OT_NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const dir = process.argv[1];
const metrics = ["fineweb_edu_ppl","wikitext_ppl","mmlu_pro","arc_challenge","hellaswag","gsm8k_gold_ll","math500_gold_ll","mbpp_ppl","humaneval_ppl","hermes_fc_traj_ppl","bfcl_traj_ppl","multiturn_chat_ppl","flores_ppl","needle_16k_ll","refusal_pref_ll"];
const gen = ["ifeval","hermes_fc"];
const hex64 = /^[0-9a-f]{64}$/;
const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
const entries = [];
for (const k of metrics) {
  const e = m.metrics && m.metrics[k];
  if (!e || !(e.count > 0) || !hex64.test(e.sha256 || "")) process.exit(1);
  entries.push(e);
}
if (!m.anchors || !(m.anchors.count > 0) || !hex64.test(m.anchors.sha256 || "")) process.exit(1);
entries.push(m.anchors);
for (const k of gen) {
  const e = m.generation && m.generation.suites && m.generation.suites[k];
  if (!e || !(e.count > 0) || !hex64.test(e.sha256 || "")) process.exit(1);
  entries.push(e);
}
for (const e of entries) {
  const f = e.file;
  if (typeof f !== "string" || !f || f.startsWith("/") || f.includes("..")) process.exit(1);
  const base = f.startsWith("generation/") ? f.slice("generation/".length) : f;
  if (!base || base.includes("/")) process.exit(1);
  const full = path.join(dir, f);
  const h = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
  if (h !== e.sha256.toLowerCase()) process.exit(1);
}
' "$dir" >/dev/null 2>&1
}

# Atomically install a verified Dream eval pack from SRC into $OT_LOCAL_DATA_DIR/evals.
ot_local_install_evals_dir() {
  local src=$1 dest="$OT_LOCAL_DATA_DIR/evals"
  if ot_is_dry_run; then
    printf '+ verify the Dream eval pack %s (sha256) and install it into %s\n' "$src" "$dest"
    return 0
  fi
  ot_local_evals_verify "$src" || {
    ot_err "the Dream eval pack at $src is missing required files or failed sha256 verification"
    return 1
  }
  if [[ -f "$dest/manifest.json" && ! -L "$dest" ]] &&
    [[ "$(ot_sha256 "$dest/manifest.json")" == "$(ot_sha256 "$src/manifest.json")" ]] &&
    ot_local_evals_verify "$dest"; then
    ot_ok "Dream eval pack up to date ($dest)"
    return 0
  fi
  mkdir -p "$OT_LOCAL_DATA_DIR"
  (
    umask 077
    rm -rf -- "$dest.new" "$dest.old"
    mkdir -- "$dest.new"
    cp -R -- "$src"/. "$dest.new"/
    if [[ -e "$dest" || -L "$dest" ]]; then mv -- "$dest" "$dest.old"; fi
    mv -- "$dest.new" "$dest"
    rm -rf -- "$dest.old"
  ) || {
    ot_err "cannot install the Dream eval pack into $dest"
    return 1
  }
  ot_local_evals_verify "$dest" || {
    ot_err "the Dream eval pack in $dest failed verification after copy"
    return 1
  }
  ot_ok "Dream eval pack installed ($dest)"
}

# Resolve pinned image@sha256:... for NAME from a release-manifest.json (works with jq or node).
ot_local_manifest_image_ref() {
  local manifest=$1 name=$2
  [[ -r "$manifest" ]] || return 1
  if ot_have jq; then
    ot_manifest_image_ref "$manifest" "$name"
    return $?
  fi
  [[ -n "${OT_NODE_BIN:-}" && -x "${OT_NODE_BIN:-}" ]] || ot_local_ensure_node
  "$OT_NODE_BIN" -e '
const fs = require("node:fs");
const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const img = m.images && m.images[process.argv[2]];
if (!img || typeof img.ref !== "string" || typeof img.digest !== "string") process.exit(1);
const noDigest = img.ref.split("@")[0];
const last = noDigest.split("/").pop() || "";
const repo = last.includes(":") ? noDigest.slice(0, noDigest.lastIndexOf(":")) : noDigest;
process.stdout.write(repo + "@" + img.digest);
' "$manifest" "$name" 2>/dev/null
}

# Pin [dream] trainer_image in CONFIG_FILE from MANIFEST without disturbing any other settings.
ot_local_pin_trainer_image() {
  local config_file=$1 manifest=$2 ref current updated
  [[ -f "$config_file" && -r "$manifest" ]] || return 0
  ref=$(ot_local_manifest_image_ref "$manifest" dream-trainer 2>/dev/null || true)
  [[ -n "$ref" ]] || return 0
  [[ "$ref" =~ ^[A-Za-z0-9._/:-]+@sha256:[0-9a-f]{64}$ ]] || {
    ot_warn "ignoring invalid dream-trainer reference '$ref' in $manifest"
    return 0
  }
  current=$(ot_toml_get dream trainer_image "$config_file" 2>/dev/null || true)
  if [[ "$current" == "$ref" ]]; then
    ot_ok "Dream trainer image pinned ($ref)"
    return 0
  fi
  if ot_is_dry_run; then
    printf '+ set [dream] trainer_image = "%s" in %s\n' "$ref" "$config_file"
    return 0
  fi
  updated=$(ot_toml_set dream trainer_image "\"$ref\"" <"$config_file") || return 1
  printf '%s\n' "$updated" | ot_write_file "$config_file" 0600 "$(id -un)" "$(id -gn)"
  OT_LOCAL_CONFIG_CHANGED=1
  ot_ok "Dream trainer image pinned to $ref"
}

# Return the newest cached signed release tarball under $OT_LOCAL_DATA_DIR/updates/<ver>/.
ot_local_find_cached_tarball() {
  local best_ver='' best_file='' d ver candidate
  for d in "$OT_LOCAL_DATA_DIR"/updates/*/; do
    [[ -d "$d" ]] || continue
    ver=$(basename "$d")
    ot_valid_release_version "$ver" || continue
    candidate="$d/opentruffle-$ver-linux-x64.tar.zst"
    [[ -f "$candidate" && ! -L "$candidate" && -f "$candidate.minisig" && ! -L "$candidate.minisig" ]] || continue
    if [[ -z "$best_ver" ]] || ot_version_newer "$ver" "$best_ver"; then
      best_ver=$ver
      best_file=$candidate
    fi
  done
  [[ -n "$best_file" ]] || return 1
  printf '%s' "$best_file"
}

# Extract only evals/ and release-manifest.json from a verified signed release tarball into OUT_DIR.
ot_local_extract_dream_assets_from_tarball() {
  local tarball=$1 out_dir=$2 pubkey=''
  if ! pubkey=$(ot_local_pubkey_resolve); then
    ot_err "no release signing key found ($OT_LOCAL_CONFIG_DIR/minisign.pub missing)"
    return 1
  fi
  ot_local_minisign_verify "$tarball" "$tarball.minisig" "$pubkey" || return 1
  local evals_dir_entry='' evals_files=() manifest_entry='' member
  while IFS= read -r member; do
    case "$member" in
      ./evals | ./evals/ | evals | evals/)
        [[ -z "$evals_dir_entry" ]] && evals_dir_entry=$member
        ;;
      ./evals/*/ | evals/*/) ;;
      ./evals/* | evals/*)
        evals_files+=("$member")
        ;;
      ./release-manifest.json | release-manifest.json)
        [[ -z "$manifest_entry" ]] && manifest_entry=$member
        ;;
    esac
  done < <(zstd -dc --quiet "$tarball" | tar -tf - 2>/dev/null)
  local members=()
  if [[ -n "$evals_dir_entry" ]]; then
    members+=("$evals_dir_entry")
  elif ((${#evals_files[@]} > 0)); then
    members+=("${evals_files[@]}")
  fi
  [[ -n "$manifest_entry" ]] && members+=("$manifest_entry")
  ((${#members[@]} > 0)) || {
    ot_err "release tarball $tarball contains no Dream eval pack or release-manifest.json"
    return 1
  }
  mkdir -p "$out_dir"
  zstd -dc --quiet "$tarball" | tar -x --no-same-owner --no-same-permissions -C "$out_dir" "${members[@]}" || {
    ot_err "cannot extract Dream assets from $tarball"
    return 1
  }
}

# Locate verified Dream eval pack and release-manifest.json; sets OT_DREAM_EVALS_SRC / OT_DREAM_MANIFEST_SRC.
ot_local_resolve_dream_assets() {
  local config_file=$1 work_dir=$2 tarball='' version=''
  OT_DREAM_EVALS_SRC=''
  OT_DREAM_MANIFEST_SRC=''

  if ot_is_dry_run; then
    if [[ -n "$OT_LOCAL_UPDATE_TARBALL" ]]; then
      printf '+ verify %s and extract evals/ and release-manifest.json\n' "$OT_LOCAL_UPDATE_TARBALL"
    elif [[ -d "$OT_LOCAL_DATA_DIR/current/evals" ]]; then
      OT_DREAM_EVALS_SRC="$OT_LOCAL_DATA_DIR/current/evals"
      [[ -r "$OT_LOCAL_DATA_DIR/current/release-manifest.json" ]] &&
        OT_DREAM_MANIFEST_SRC="$OT_LOCAL_DATA_DIR/current/release-manifest.json"
    elif tarball=$(ot_local_find_cached_tarball 2>/dev/null); then
      printf '+ verify cached release %s and extract evals/ and release-manifest.json\n' "$tarball"
    else
      printf '+ fetch and verify signed release evals/ and release-manifest.json into %s/evals\n' "$OT_LOCAL_DATA_DIR"
    fi
    return 0
  fi

  if [[ -n "$OT_LOCAL_UPDATE_TARBALL" ]]; then
    tarball=$OT_LOCAL_UPDATE_TARBALL
  elif [[ -n "$OT_LOCAL_UPDATE_VERSION" ]]; then
    version=$OT_LOCAL_UPDATE_VERSION
    ot_valid_release_version "$version" || {
      ot_err "invalid release version '$version'"
      return 1
    }
    tarball=$(ot_local_release_fetch "$version" "$config_file") || return 1
  elif ot_local_evals_verify "$OT_LOCAL_DATA_DIR/current/evals"; then
    OT_DREAM_EVALS_SRC="$OT_LOCAL_DATA_DIR/current/evals"
    [[ -r "$OT_LOCAL_DATA_DIR/current/release-manifest.json" ]] &&
      OT_DREAM_MANIFEST_SRC="$OT_LOCAL_DATA_DIR/current/release-manifest.json"
    return 0
  elif tarball=$(ot_local_find_cached_tarball 2>/dev/null); then
    ot_info "using verified cached release $(basename "$tarball")"
  elif ot_local_evals_verify "$OT_REPO_ROOT/evals"; then
    OT_DREAM_EVALS_SRC="$OT_REPO_ROOT/evals"
    [[ -r "$OT_REPO_ROOT/release-manifest.json" ]] && OT_DREAM_MANIFEST_SRC="$OT_REPO_ROOT/release-manifest.json"
    return 0
  elif [[ -e "$OT_LOCAL_DATA_DIR/airgap.on" ]]; then
    ot_warn "air-gap mode is on and no cached signed release is present; cannot fetch the Dream eval pack"
    return 1
  else
    ot_info "fetching latest signed release for the Dream eval pack and trainer manifest"
    version=$(ot_local_latest_version "$config_file") || return 1
    tarball=$(ot_local_release_fetch "$version" "$config_file") || return 1
  fi

  ot_local_extract_dream_assets_from_tarball "$tarball" "$work_dir" || return 1
  [[ -d "$work_dir/evals" ]] && OT_DREAM_EVALS_SRC="$work_dir/evals"
  [[ -r "$work_dir/release-manifest.json" ]] && OT_DREAM_MANIFEST_SRC="$work_dir/release-manifest.json"
  [[ -n "$OT_DREAM_EVALS_SRC" ]]
}

ot_local_active_profile() {
  local config_file=$1 p=''
  if [[ -r "$OT_LOCAL_DATA_DIR/engines/profile" ]]; then
    p=$(tr -d '[:space:]' <"$OT_LOCAL_DATA_DIR/engines/profile")
  fi
  if ! ot_valid_profile "$p" && [[ -r "$config_file" ]]; then
    p=$(ot_toml_get '' profile "$config_file" 2>/dev/null || true)
  fi
  ot_valid_profile "$p" || p=standard
  printf '%s' "$p"
}

ot_local_free_disk_gib() {
  if [[ -n "${OT_LOCAL_FREE_DISK_GIB:-}" ]]; then
    printf '%s' "$OT_LOCAL_FREE_DISK_GIB"
    return 0
  fi
  local dir=$1
  while [[ ! -e "$dir" && "$dir" != / ]]; do
    dir=$(dirname "$dir")
  done
  df -Pk "$dir" 2>/dev/null | awk 'NR==2 { print int($4 / 1048576) }'
}

ot_local_base_model_dir() {
  local config_file=$1 dir=''
  if [[ -r "$config_file" ]]; then
    dir=$(ot_toml_get dream base_model_dir "$config_file" 2>/dev/null || true)
  fi
  printf '%s' "${dir:-$OT_LOCAL_DATA_DIR/models/core-hf/Qwen4-35B-A3B}"
}

ot_local_base_model_ready() {
  local dir=$1
  [[ -d "$dir" && -s "$dir/config.json" ]] || return 1
  if [[ -f "$dir/model.safetensors.index.json" ]]; then
    if ot_have jq; then
      local shard count=0
      while IFS= read -r shard; do
        [[ -n "$shard" && "$shard" != /* && "$shard" != *..* ]] || return 1
        [[ -f "$dir/$shard" && -s "$dir/$shard" ]] || return 1
        count=$((count + 1))
      done < <(jq -er '[(.weight_map // {}) | values | select(type == "string")] | unique | .[]' "$dir/model.safetensors.index.json" 2>/dev/null)
      ((count > 0))
      return $?
    fi
    [[ -n "${OT_NODE_BIN:-}" && -x "${OT_NODE_BIN:-}" ]] || ot_local_ensure_node
    "$OT_NODE_BIN" -e '
const fs = require("node:fs");
const path = require("node:path");
const dir = process.argv[1];
const idx = JSON.parse(fs.readFileSync(path.join(dir, "model.safetensors.index.json"), "utf8"));
const shards = [...new Set(Object.values(idx.weight_map || {}).filter((v) => typeof v === "string"))];
if (shards.length === 0) process.exit(1);
for (const s of shards) {
  if (s.startsWith("/") || s.includes("..")) process.exit(1);
  const st = fs.statSync(path.join(dir, s));
  if (!st.isFile() || st.size <= 0) process.exit(1);
}
' "$dir" >/dev/null 2>&1
    return $?
  fi
  local f
  for f in "$dir"/*.safetensors; do
    [[ -f "$f" && -s "$f" ]] && return 0
  done
  return 1
}

ot_local_ensure_dream_base() {
  local config_file=$1 profile=$2 base_dir free_gib
  if [[ "$profile" != standard && "$profile" != lean && "$profile" != turbo ]]; then
    ot_info "profile '$profile' does not use Dream weight updates; skipping training checkpoint"
    return 0
  fi
  base_dir=$(ot_local_base_model_dir "$config_file")
  if ! ot_is_dry_run && ot_local_base_model_ready "$base_dir"; then
    ot_ok "Dream training checkpoint present ($base_dir)"
    return 0
  fi
  if [[ "$OT_LOCAL_NO_DREAM_BASE" == 1 ]]; then
    ot_info "skipping the Dream training checkpoint (--no-dream-base)"
    return 1
  fi
  free_gib=$(ot_local_free_disk_gib "$OT_LOCAL_DATA_DIR" || printf '0')
  if [[ "$free_gib" =~ ^[0-9]+$ ]] && ((free_gib < OT_DREAM_CHECKPOINT_MIN_GIB)); then
    ot_warn "not enough free disk space for the Dream training checkpoint (${free_gib} GiB free under $OT_LOCAL_DATA_DIR, need at least ${OT_DREAM_CHECKPOINT_MIN_GIB} GiB for the ~${OT_DREAM_CHECKPOINT_GB} GB checkpoint plus 10 GiB headroom)"
    ot_info "  Free disk space and rerun: ./install.sh dream"
    return 1
  fi
  if ot_is_dry_run; then
    printf '+ %s models pull --profile %s --include-dream-base\n' "$OT_LOCAL_BIN_DIR/ot" "$profile"
    return 0
  fi
  ot_info "Dream trains on the bf16 checkpoint of the core model (about ${OT_DREAM_CHECKPOINT_GB} GB; ${free_gib} GiB free)."
  if ot_confirm "Download the Dream training checkpoint now?" y; then
    if ot_run "$OT_LOCAL_BIN_DIR/ot" models pull --profile "$profile" --include-dream-base; then
      ot_ok "Dream training checkpoint ready ($base_dir)"
      return 0
    fi
    ot_warn "downloading the Dream training checkpoint failed; retry with: ./install.sh dream"
    return 1
  fi
  ot_warn "skipped the Dream training checkpoint; Dream stays insights-only until you run: ./install.sh dream"
  return 1
}

ot_local_ensure_trainer_image() {
  local config_file=$1 ref=''
  if [[ -r "$config_file" ]]; then
    ref=$(ot_toml_get dream trainer_image "$config_file" 2>/dev/null || true)
  fi
  ref=${ref:-ghcr.io/cgaspart/dream-trainer:latest}
  if ! ot_have podman && ! ot_is_dry_run; then
    ot_warn "podman is not installed; Dream training requires podman"
    return 1
  fi
  if ot_is_dry_run; then
    printf '+ podman pull --quiet %s\n' "$ref"
    return 0
  fi
  if podman image exists "$ref" 2>/dev/null; then
    ot_ok "Dream trainer image present ($ref)"
    return 0
  fi
  ot_info "pulling the Dream trainer image ($ref)"
  if ot_run podman pull --quiet "$ref"; then
    ot_ok "Dream trainer image ready ($ref)"
    return 0
  fi
  ot_warn "could not pull the Dream trainer image ($ref); retry with: ./install.sh dream"
  return 1
}

# Set up or repair Dream on a desktop install.
# MODE is "desktop" (during install.sh desktop) or "repair" (install.sh dream).
ot_local_setup_dream() {
  local config_file=$1 mode=${2:-desktop}
  if [[ "$OT_LOCAL_NO_DREAM" == 1 && "$mode" == desktop ]]; then
    ot_info "skipping Dream setup (--no-dream)"
    return 0
  fi
  ot_heading "setting up Dream (eval pack and trainer)"
  local supervisor='none' profile
  if [[ -r "$config_file" ]]; then
    supervisor=$(ot_toml_get engines supervisor "$config_file" 2>/dev/null || printf 'none')
  fi
  profile=$(ot_local_active_profile "$config_file")
  OT_LOCAL_CONFIG_CHANGED=0

  local work_dir='' evals_ok=0
  if ! ot_is_dry_run; then
    work_dir=$(mktemp -d "${TMPDIR:-/tmp}/opentruffle-dream-assets.XXXXXX")
    # shellcheck disable=SC2064
    trap "rm -rf -- $(printf '%q' "$work_dir")" RETURN
  fi

  if ot_local_resolve_dream_assets "$config_file" "$work_dir"; then
    if [[ -n "$OT_DREAM_EVALS_SRC" ]]; then
      if ot_local_install_evals_dir "$OT_DREAM_EVALS_SRC"; then
        evals_ok=1
      fi
    elif ot_is_dry_run; then
      evals_ok=1
    fi
    if [[ -n "$OT_DREAM_MANIFEST_SRC" ]]; then
      ot_local_pin_trainer_image "$config_file" "$OT_DREAM_MANIFEST_SRC" || true
    fi
  else
    ot_warn "could not install the Dream eval pack; Dream stays insights-only until you run: ./install.sh dream"
  fi

  if [[ "$supervisor" != systemd ]]; then
    if [[ "$mode" == repair ]]; then
      ot_warn "engines.supervisor is '$supervisor' in $config_file; Dream weight training requires systemd-managed local engines so training can stop and restart them"
    fi
    return 0
  fi

  local trainer_ok=0 base_ok=0
  ot_local_ensure_trainer_image "$config_file" && trainer_ok=1 || true
  ot_local_ensure_dream_base "$config_file" "$profile" && base_ok=1 || true

  if [[ "$OT_LOCAL_CONFIG_CHANGED" == 1 && "$OT_LOCAL_NO_SERVICE" != 1 ]] && ot_have systemctl; then
    if ot_is_dry_run || systemctl --user is-active --quiet opentruffle-local.service 2>/dev/null; then
      ot_run systemctl --user restart opentruffle-local.service || true
      ot_local_wait_healthy 30 || ot_warn "opentruffle-local.service did not respond after config update"
    fi
  fi

  if [[ "$OT_LOCAL_SKIP_DOCTOR" == 1 ]]; then
    ot_info "skipping Dream smoke test (--skip-doctor)"
    return 0
  fi

  if ((evals_ok && trainer_ok && base_ok)) && [[ "$profile" == standard || "$profile" == lean || "$profile" == turbo ]]; then
    ot_heading "running Dream smoke test"
    if ot_is_dry_run; then
      printf '+ %s dream doctor --local\n' "$OT_LOCAL_BIN_DIR/ot"
      return 0
    fi
    if ot_run "$OT_LOCAL_BIN_DIR/ot" dream doctor --local; then
      ot_ok "Dream smoke test passed; overnight weight training is active"
      if ! ot_local_wait_healthy 30; then
        ot_warn "core did not respond after Dream smoke test; check: journalctl --user -u opentruffle-local -n 50"
      fi
    else
      ot_warn "Dream smoke test failed; Dream stays in insights-only mode (see Settings → Dream)"
      return 1
    fi
  elif [[ "$mode" == repair ]]; then
    ot_info "Dream stays in insights-only mode until the missing prerequisites above are in place."
  fi
}

ot_cmd_dream() {
  if [[ "$(id -u)" == 0 && "${OT_ALLOW_ROOT_DESKTOP:-0}" != 1 ]] && ! ot_is_dry_run; then
    ot_die "run './install.sh dream' as your regular user (not root)."
  fi
  local config_file="${OT_CONFIG:-$OT_LOCAL_CONFIG_DIR/opentruffle.toml}"
  if [[ ! -f "$config_file" ]] && ! ot_is_dry_run; then
    ot_die "no desktop config found at $config_file (run './install.sh' first)"
  fi
  OT_LOCAL_PORT=$(ot_local_effective_port "$config_file")
  ot_local_ensure_node
  ot_local_setup_dream "$config_file" repair
}

# Tailscale has one operator for the whole machine. Never take that role
# from another account, or grant it implicitly (including with --yes).
ot_cmd_tailscale() {
  local user operator
  [[ "$(uname -s)" == Linux ]] || ot_die "Tailscale operator setup is for Linux desktops"
  user=$(id -un)
  if ! ot_is_dry_run; then
    [[ "$(id -u)" != 0 ]] || ot_die "run ./install.sh tailscale as your desktop user, without sudo"
    ot_have tailscale || ot_die "install Tailscale first, then run ./install.sh tailscale"
    # Read only OperatorUser from the preferences. An unset operator is omitted.
    if ! operator=$(tailscale debug prefs | ot_local_read_operator 2>/dev/null); then
      ot_die "could not read Tailscale preferences. Check that tailscaled is running and try again."
    fi
    if [[ "$operator" == "$user" ]]; then
      ot_ok "$user is already the Tailscale operator"
      return 0
    fi
    [[ -z "$operator" ]] || ot_die "keeping existing Tailscale operator '$operator'. See docs/omarchy.md for manual setup."
  fi
  ot_info "This lets '$user' manage Tailscale on this machine without sudo, including other services."
  ot_run sudo tailscale set --operator="$user" ||
    ot_die "could not set the operator. Run sudo tailscale set --operator=$user as an administrator."
  ot_ok "Turn on remote access in onboarding or Settings when ready."
}

ot_local_read_operator() {
  if ot_have jq; then
    jq -er 'objects | if has("OperatorUser") then .OperatorUser else "" end | strings'
  else
    node -e '
      const prefs = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) process.exit(1);
      const user = "OperatorUser" in prefs ? prefs.OperatorUser : "";
      if (typeof user !== "string") process.exit(1);
      process.stdout.write(user);
    '
  fi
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
    if [[ "$(ot_toml_get engines supervisor "$config_file" || true)" == none &&
      "$embed_url" == "$core_url" && "$core_url" =~ ^http://127\.0\.0\.1:([0-9]+)$ ]]; then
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

  if [[ -f "$OT_REPO_ROOT/minisign.pub" ]]; then
    ot_write_file "$OT_LOCAL_CONFIG_DIR/minisign.pub" 0644 "$(id -un)" "$(id -gn)" <"$OT_REPO_ROOT/minisign.pub"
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
    ot_local_render_update_unit "$config_file" |
      ot_write_file "$OT_LOCAL_UNIT_DIR/opentruffle-local-update.service" 0644 "$(id -un)" "$(id -gn)"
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

  local url="http://localhost:$OT_LOCAL_PORT"
  if [[ "$OT_LOCAL_NO_DESKTOP" != 1 ]]; then
    ot_heading "installing desktop launcher"
    ot_omarchy_desktop_install "$url" "$(id -un)"
  fi

  ot_local_setup_dream "$config_file" desktop || true

  if [[ "$OT_LOCAL_TAILSCALE_OPERATOR" == 1 ]]; then
    ot_cmd_tailscale
  fi

  ot_heading "opentruffle is ready"
  ot_info "  Web app:   $url"
  if [[ "$OT_LOCAL_TAILSCALE_OPERATOR" == 0 && "$(uname -s)" == Linux ]] && ot_have tailscale; then
    ot_info "  Phone:     ./install.sh tailscale grants this user Tailscale operator access (optional, uses sudo)"
  fi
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
    ot_ok "  health:   responding on http://localhost:$OT_LOCAL_PORT"
  else
    ot_info "  health:   not listening on http://localhost:$OT_LOCAL_PORT"
  fi
  local evals_state='missing' base_state='missing' trainer_state='default'
  if [[ -f "$OT_LOCAL_DATA_DIR/evals/manifest.json" ]]; then evals_state='installed'; fi
  if ot_local_base_model_ready "$(ot_local_base_model_dir "$config_file")" 2>/dev/null; then base_state='installed'; fi
  if [[ -r "$config_file" ]]; then
    trainer_state=$(ot_toml_get dream trainer_image "$config_file" 2>/dev/null || printf 'default')
  fi
  ot_info "  dream:    evals=$evals_state, checkpoint=$base_state, trainer=$trainer_state"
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
    ot_run systemctl --user stop opentruffle-local-update.service 2>/dev/null || true
  elif ot_local_is_macos && ot_have launchctl; then
    local plist="$OT_LOCAL_LAUNCHD_DIR/$OT_LOCAL_LAUNCHD_LABEL.plist"
    if [[ -f "$plist" ]]; then
      ot_run launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
      ot_rm_file "$plist"
    fi
  fi
  ot_rm_file "$OT_LOCAL_UNIT_DIR/opentruffle-local.service"
  ot_rm_file "$OT_LOCAL_UNIT_DIR/opentruffle-local-mock.service"
  ot_rm_file "$OT_LOCAL_UNIT_DIR/opentruffle-local-update.service"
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

ot_local_effective_port() {
  local config_file=$1 port=''
  if [[ -f "$config_file" ]]; then
    port=$(ot_toml_get server port "$config_file" || true)
    if [[ -n "$port" ]] && ot_local_valid_port "$port"; then
      printf '%s' "$port"
      return 0
    fi
  fi
  printf '%s' "$OT_LOCAL_PORT"
}

ot_local_current_version() {
  local unit_file="$OT_LOCAL_UNIT_DIR/opentruffle-local.service"
  local current_ver_file="$OT_LOCAL_DATA_DIR/current/VERSION"
  local use_release=0
  if [[ -r "$current_ver_file" ]]; then
    if [[ ! -f "$unit_file" ]] || grep -q "ExecStart=.*$OT_LOCAL_DATA_DIR/current/" "$unit_file" 2>/dev/null; then
      use_release=1
    fi
  fi
  if ((use_release)); then
    tr -d '[:space:]' <"$current_ver_file"
    return 0
  fi
  if ot_have git; then
    local desc=''
    desc=$(git -C "$OT_REPO_ROOT" describe --tags --match 'v[0-9]*' 2>/dev/null || true)
    desc=${desc#v}
    if [[ "$desc" =~ ^([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?)-([0-9]+)-g([0-9a-f]+)$ ]]; then
      printf '%s+%s.g%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[4]}"
      return 0
    elif ot_valid_release_version "$desc"; then
      printf '%s' "$desc"
      return 0
    fi
  fi
  printf '0.0.0'
}

ot_local_pubkey_parse() {
  local input=$1
  if [[ -f "$input" ]]; then
    grep -v '^untrusted comment:' "$input" | grep -m1 -E '^[A-Za-z0-9+/=]{40,}$'
  elif [[ "$input" =~ ^[A-Za-z0-9+/=]{40,}$ ]]; then
    printf '%s\n' "$input"
  else
    return 1
  fi
}

ot_local_pubkey_resolve() {
  local candidate key
  for candidate in "$OT_LOCAL_PUBKEY_ARG" "${OT_MINISIGN_PUBKEY:-}" "$OT_LOCAL_CONFIG_DIR/minisign.pub" "$OT_REPO_ROOT/minisign.pub"; do
    [[ -n "$candidate" && "$candidate" != @* ]] || continue
    if key=$(ot_local_pubkey_parse "$candidate"); then
      printf '%s' "$key"
      return 0
    fi
  done
  return 1
}

ot_local_minisign_verify() {
  local file=$1 sig=$2 pubkey=$3
  if ot_is_dry_run; then
    printf '+ verify minisign signature: %s (%s)\n' "$file" "$sig"
    return 0
  fi
  [[ -f "$file" && ! -L "$file" ]] || {
    ot_err "release tarball missing: $file"
    return 1
  }
  [[ -f "$sig" && ! -L "$sig" ]] || {
    ot_err "release signature missing: $sig"
    return 1
  }
  if ot_have minisign; then
    minisign -V -q -P "$pubkey" -m "$file" -x "$sig" >/dev/null && return 0
    ot_err "signature verification FAILED for $file"
    return 1
  fi
  "$OT_NODE_BIN" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
(async () => {
  const [file, sigPath, pubLine] = process.argv.slice(1);
  const pubRaw = Buffer.from(pubLine.trim(), "base64");
  if (pubRaw.length !== 42 || pubRaw.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error("not a minisign Ed25519 public key");
  }
  const keyId = pubRaw.subarray(2, 10);
  const pubKey = crypto.createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), pubRaw.subarray(10, 42)]),
    format: "der",
    type: "spki",
  });
  const sigLines = fs.readFileSync(sigPath, "utf8").split(/\r?\n/);
  if (!sigLines[0]?.startsWith("untrusted comment:")) throw new Error("malformed signature file");
  const sigRaw = Buffer.from(sigLines[1] ?? "", "base64");
  const tcLine = sigLines[2] ?? "";
  if (!tcLine.startsWith("trusted comment: ")) throw new Error("signature missing trusted comment");
  const tc = tcLine.slice("trusted comment: ".length);
  const globalSig = Buffer.from(sigLines[3] ?? "", "base64");
  if (sigRaw.length !== 74 || globalSig.length !== 64) throw new Error("malformed signature file");
  const alg = sigRaw.subarray(0, 2).toString("latin1");
  if (alg !== "Ed" && alg !== "ED") throw new Error("unsupported minisign algorithm " + alg);
  if (!sigRaw.subarray(2, 10).equals(keyId)) throw new Error("signing key ID mismatch");
  const sig = sigRaw.subarray(10);
  let msg;
  if (alg === "ED") {
    const h = crypto.createHash("blake2b512");
    for await (const chunk of fs.createReadStream(file)) h.update(chunk);
    msg = h.digest();
  } else {
    msg = fs.readFileSync(file);
  }
  if (!crypto.verify(null, msg, pubKey, sig)) throw new Error("signature verification failed");
  if (!crypto.verify(null, Buffer.concat([sig, Buffer.from(tc, "utf8")]), pubKey, globalSig)) {
    throw new Error("trusted comment verification failed");
  }
})().catch((e) => { process.stderr.write((e && e.message ? e.message : String(e)) + "\n"); process.exit(1); });
' "$file" "$sig" "$pubkey" || {
    ot_err "signature verification FAILED for $file"
    return 1
  }
}

ot_local_update_result() {
  local ok=$1 from=$2 to=$3 error=${4:-}
  local updates_dir="$OT_LOCAL_DATA_DIR/updates"
  local out="$updates_dir/last-result.json"
  if ot_is_dry_run; then
    printf '+ write %s (ok=%s from=%s to=%s)\n' "$out" "$ok" "$from" "$to"
    return 0
  fi
  mkdir -p "$updates_dir"
  local tmp="$updates_dir/.last-result.json.tmp.$$"
  if ot_have jq; then
    jq -n --argjson ok "$ok" --arg from "$from" --arg to "$to" --arg error "$error" \
      --argjson at "$(($(date +%s) * 1000))" \
      '{ok: $ok, from: $from, to: $to, error: (if $error == "" then null else $error end),
        dream_doctor: null, finished_at: $at}' >"$tmp"
    chmod 0644 "$tmp"
  else
    "$OT_NODE_BIN" -e '
const fs = require("node:fs");
const [out, ok, from, to, err] = process.argv.slice(1);
const payload = {
  ok: ok === "true",
  from,
  to,
  error: err === "" ? null : err,
  dream_doctor: null,
  finished_at: Date.now(),
};
fs.writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", { mode: 0o644 });
' "$tmp" "$ok" "$from" "$to" "$error"
  fi
  mv -f "$tmp" "$out"
}

ot_local_backup_db() {
  local name=$1
  local db="$OT_LOCAL_DATA_DIR/db/opentruffle.sqlite"
  local backup_dir="$OT_LOCAL_DATA_DIR/backups"
  [[ -f "$db" ]] || return 0
  if ot_is_dry_run; then
    printf '+ backup %s -> %s/%s.sqlite.zst\n' "$db" "$backup_dir" "$name" >&2
    printf '%s/%s.sqlite.zst' "$backup_dir" "$name"
    return 0
  fi
  mkdir -p "$backup_dir"
  chmod 0700 "$backup_dir"
  local out="$backup_dir/$name.sqlite.zst"
  local out_tmp="$backup_dir/.$name.sqlite.zst.tmp"
  local tmp="$backup_dir/.$name.sqlite"
  rm -f -- "$tmp" "$out_tmp"
  if ot_have sqlite3 && ot_have zstd; then
    sqlite3 -cmd '.timeout 30000' "$db" "VACUUM INTO '$tmp'" >&2 || {
      rm -f -- "$tmp"
      return 1
    }
    zstd -q -T0 --rm -o "$out_tmp" "$tmp" >&2 || {
      rm -f -- "$tmp" "$out_tmp"
      return 1
    }
    mv -f -- "$out_tmp" "$out"
    printf '%s' "$out"
    return 0
  fi
  # Fallback when sqlite3 CLI is absent: raw copy compressed with zstd.
  if ! cp -f -- "$db" "$tmp" || ! zstd -q -T0 --rm -o "$out_tmp" "$tmp" >&2 || ! mv -f -- "$out_tmp" "$out"; then
    rm -f -- "$tmp" "$out_tmp"
    return 1
  fi
  printf '%s' "$out"
}

ot_local_restore_db() {
  local backup=$1
  local db="$OT_LOCAL_DATA_DIR/db/opentruffle.sqlite"
  [[ -n "$backup" && -f "$backup" ]] || return 0
  if ot_is_dry_run; then
    printf '+ restore %s -> %s\n' "$backup" "$db"
    return 0
  fi
  if zstd -q -dc "$backup" >"$db.restore" && mv -f "$db.restore" "$db"; then
    rm -f -- "$db-wal" "$db-shm"
    ot_ok "database restored from $backup"
    return 0
  fi
  rm -f -- "$db.restore"
  ot_err "could not restore database from $backup (backup kept at $backup)"
  return 1
}

ot_local_extract_release() {
  local version=$1 tarball=$2
  local releases_dir="$OT_LOCAL_DATA_DIR/releases"
  local dest="$releases_dir/$version"
  ot_valid_release_version "$version" || {
    ot_err "invalid release version '$version'"
    return 1
  }
  if [[ -f "$dest/VERSION" && -f "$dest/server/main.js" && "$(tr -d '[:space:]' <"$dest/VERSION")" == "$version" ]]; then
    ot_ok "release $version already extracted"
    return 0
  fi
  if ot_is_dry_run; then
    printf '+ extract %s -> %s\n' "$tarball" "$dest"
    return 0
  fi
  mkdir -p "$releases_dir"
  local tmp
  tmp=$(mktemp -d "$releases_dir/.extract.XXXXXX")
  if ! zstd -dc --quiet "$tarball" | tar -x --no-same-owner --no-same-permissions -C "$tmp"; then
    rm -rf "$tmp"
    ot_err "cannot extract $tarball"
    return 1
  fi
  local got
  got=$(tr -d '[:space:]' <"$tmp/VERSION" 2>/dev/null || true)
  if [[ "$got" != "$version" ]]; then
    rm -rf "$tmp"
    ot_err "release tarball contains version '$got', expected '$version'"
    return 1
  fi
  if [[ ! -f "$tmp/server/main.js" || ! -f "$tmp/cli/ot.js" ]]; then
    rm -rf "$tmp"
    ot_err "release $version is missing server/main.js or cli/ot.js"
    return 1
  fi
  chmod -R go-w "$tmp"
  chmod 0755 "$tmp"
  rm -rf "$dest"
  mv "$tmp" "$dest"
  ot_ok "release $version extracted to $dest"
}

ot_local_prune_releases() {
  local keep_a=$1 keep_b=${2:-} d name
  for d in "$OT_LOCAL_DATA_DIR"/releases/*/; do
    [[ -d "$d" ]] || continue
    name=$(basename "$d")
    [[ "$name" == "$keep_a" || "$name" == "$keep_b" ]] && continue
    ot_run rm -rf -- "$d"
  done
}

ot_local_rewrite_core_unit() {
  local unit_file=$1 config_file=$2 server_entry=$3
  if ot_is_dry_run; then
    printf '+ update ExecStart in %s -> %s --enable-source-maps %s\n' "$unit_file" "$OT_NODE_BIN" "$server_entry"
    return 0
  fi
  if [[ ! -f "$unit_file" ]]; then
    mkdir -p "$(dirname "$unit_file")"
    ot_local_render_core_unit "$config_file" 0 "$server_entry" |
      ot_write_file "$unit_file" 0644 "$(id -un)" "$(id -gn)"
    return 0
  fi
  local tmp="$unit_file.tmp.$$"
  local exec_line="ExecStart=$OT_NODE_BIN --enable-source-maps $server_entry"
  local update_env='Environment=OT_UPDATE_UNIT=user:opentruffle-local-update.service'
  local has_update_env=0
  grep -q '^Environment=OT_UPDATE_UNIT=' "$unit_file" && has_update_env=1
  awk -v exec_line="$exec_line" -v update_env="$update_env" -v has_env="$has_update_env" '
    /^ExecStart=/ {
      if (!has_env) { print update_env; has_env = 1 }
      print exec_line
      replaced = 1
      next
    }
    { print }
    END {
      if (!replaced) {
        if (!has_env) print update_env
        print exec_line
      }
    }
  ' "$unit_file" >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$unit_file"
}

ot_local_release_fetch() {
  local version=$1 config_file=$2
  local asset="opentruffle-$version-linux-x64.tar.zst"
  local out_dir="$OT_LOCAL_DATA_DIR/updates/$version"
  local tarball="$out_dir/$asset"
  local sig="$tarball.minisig"
  if [[ -f "$tarball" && -f "$sig" ]]; then
    printf '%s' "$tarball"
    return 0
  fi
  local repo base_url
  OT_CONFIG_FILE=$config_file repo=$(ot_github_repo)
  base_url="${OT_RELEASE_BASE_URL:-https://github.com/$repo/releases/download}"
  if ot_is_dry_run; then
    printf '+ fetch %s/v%s/%s -> %s\n' "$base_url" "$version" "$asset" "$tarball" >&2
    printf '+ fetch %s/v%s/%s.minisig -> %s\n' "$base_url" "$version" "$asset" "$sig" >&2
    printf '%s' "$tarball"
    return 0
  fi
  mkdir -p "$out_dir"
  if ! curl -fL --retry 3 --retry-delay 2 --proto '=https,file' -sS -o "$sig.part" "$base_url/v$version/$asset.minisig" ||
    ! mv -f "$sig.part" "$sig"; then
    rm -f "$sig.part"
    return 1
  fi
  if ! curl -fL --retry 3 --retry-delay 2 --proto '=https,file' -sS -o "$tarball.part" "$base_url/v$version/$asset" ||
    ! mv -f "$tarball.part" "$tarball"; then
    rm -f "$tarball.part"
    return 1
  fi
  printf '%s' "$tarball"
}

ot_local_latest_version() {
  local config_file=$1 repo url json tag
  OT_CONFIG_FILE=$config_file repo=$(ot_github_repo)
  url="${OT_RELEASE_LATEST_URL:-https://api.github.com/repos/$repo/releases/latest}"
  json=$(curl -fsSL --retry 3 --proto '=https,file' -H 'Accept: application/vnd.github+json' "$url") ||
    ot_die "cannot query the latest release from $url"
  if ot_have jq; then
    tag=$(jq -r '.tag_name // empty' <<<"$json")
    tag=${tag#v}
  else
    tag=$("$OT_NODE_BIN" -e 'const d = JSON.parse(process.argv[1]); process.stdout.write(String(d.tag_name || "").replace(/^v/, ""));' "$json")
  fi
  ot_valid_release_version "$tag" || ot_die "unexpected release tag '$tag'"
  printf '%s' "$tag"
}

ot_cmd_local_update() {
  local config_file="${OT_CONFIG:-$OT_LOCAL_CONFIG_DIR/opentruffle.toml}"
  if [[ -z "${OT_NODE_BIN:-}" || ! -x "${OT_NODE_BIN:-}" ]]; then
    ot_local_ensure_node
  fi
  OT_LOCAL_PORT=$(ot_local_effective_port "$config_file")

  local staged_file="$OT_LOCAL_DATA_DIR/updates/staged"
  local current current_base version tarball=''
  current=$(ot_local_current_version)
  current_base=${current%%+*}

  if [[ "$OT_LOCAL_UPDATE_APPLY_STAGED" == 1 ]]; then
    [[ -f "$staged_file" && ! -L "$staged_file" ]] || ot_die "no staged update ($staged_file)"
    version=$(head -c 64 "$staged_file" | head -n 1 | tr -d '[:space:]')
    ot_valid_release_version "$version" || ot_die "staged update names an invalid version '$version'"
    if [[ -n "$current_base" && "$current_base" != "0.0.0" && "$current_base" != "$version" ]] &&
      ! ot_version_newer "$version" "$current_base"; then
      ot_local_update_result false "$current" "$version" "refused: $version is not newer than the installed $current"
      ot_rm_file "$staged_file"
      ot_die "refusing the staged update: $version is not newer than the installed $current"
    fi
    tarball="$OT_LOCAL_DATA_DIR/updates/$version/opentruffle-$version-linux-x64.tar.zst"
  else
    version=${OT_LOCAL_UPDATE_VERSION:-$(ot_local_latest_version "$config_file")}
    ot_valid_release_version "$version" || ot_die "invalid release version '$version'"
    if [[ -n "$OT_LOCAL_UPDATE_TARBALL" ]]; then
      tarball=$OT_LOCAL_UPDATE_TARBALL
    else
      tarball=$(ot_local_release_fetch "$version" "$config_file") ||
        ot_die "failed to download release $version"
    fi
  fi

  if [[ "$current_base" == "$version" && -f "$OT_LOCAL_DATA_DIR/current/VERSION" ]] &&
    [[ "$(tr -d '[:space:]' <"$OT_LOCAL_DATA_DIR/current/VERSION")" == "$version" ]]; then
    ot_ok "already running $version"
    [[ "$OT_LOCAL_UPDATE_APPLY_STAGED" == 1 ]] && ot_rm_file "$staged_file"
    return 0
  fi

  local pubkey=''
  if ! pubkey=$(ot_local_pubkey_resolve); then
    local msg="no release signing key configured ($OT_LOCAL_CONFIG_DIR/minisign.pub missing)"
    ot_local_update_result false "$current" "$version" "$msg"
    [[ "$OT_LOCAL_UPDATE_APPLY_STAGED" == 1 ]] && ot_rm_file "$staged_file"
    ot_die "$msg"
  fi

  ot_heading "updating local desktop install ($current -> $version)"

  if ! ot_local_minisign_verify "$tarball" "$tarball.minisig" "$pubkey"; then
    ot_local_update_result false "$current" "$version" "signature verification failed for release $version"
    [[ "$OT_LOCAL_UPDATE_APPLY_STAGED" == 1 ]] && ot_rm_file "$staged_file"
    return 1
  fi
  ot_ok "verified release $version signature"

  if ! ot_local_extract_release "$version" "$tarball"; then
    ot_local_update_result false "$current" "$version" "failed to extract release $version"
    [[ "$OT_LOCAL_UPDATE_APPLY_STAGED" == 1 ]] && ot_rm_file "$staged_file"
    return 1
  fi

  local backup=''
  if [[ -f "$OT_LOCAL_DATA_DIR/db/opentruffle.sqlite" ]]; then
    if ! backup=$(ot_local_backup_db "pre-update-${current_base:-none}-to-$version-$(ot_timestamp)"); then
      ot_local_update_result false "$current" "$version" "pre-update database backup failed"
      ot_die "pre-update database backup failed; nothing was changed"
    fi
    ot_ok "database backed up to $backup"
  fi

  local unit_file="$OT_LOCAL_UNIT_DIR/opentruffle-local.service"
  local cli_file="$OT_LOCAL_BIN_DIR/ot"
  local prev_link='' prev_rel='' rollback_dir=''
  if [[ -L "$OT_LOCAL_DATA_DIR/current" ]]; then
    prev_link=$(readlink "$OT_LOCAL_DATA_DIR/current" 2>/dev/null || true)
    prev_rel=${prev_link#releases/}
  fi

  if ! ot_is_dry_run; then
    rollback_dir=$(mktemp -d "${TMPDIR:-/tmp}/opentruffle-local-update.XXXXXX")
    # shellcheck disable=SC2064
    trap "rm -rf -- $(printf '%q' "$rollback_dir")" RETURN
    [[ -f "$unit_file" ]] && cp -p "$unit_file" "$rollback_dir/opentruffle-local.service"
    [[ -f "$cli_file" ]] && cp -p "$cli_file" "$rollback_dir/ot"
    [[ -f "$config_file" ]] && cp -p "$config_file" "$rollback_dir/opentruffle.toml"
  fi

  local failure=''
  if ot_have systemctl; then
    ot_run systemctl --user stop opentruffle-local.service || true
  fi

  ot_symlink_swap "releases/$version" "$OT_LOCAL_DATA_DIR/current" || failure="activating release $version failed"
  if [[ -z "$failure" && -d "$OT_LOCAL_DATA_DIR/releases/$version/evals" ]]; then
    ot_local_install_evals_dir "$OT_LOCAL_DATA_DIR/releases/$version/evals" ||
      failure="installing the Dream eval pack for $version failed"
  fi
  if [[ -z "$failure" && -r "$OT_LOCAL_DATA_DIR/releases/$version/release-manifest.json" ]]; then
    ot_local_pin_trainer_image "$config_file" "$OT_LOCAL_DATA_DIR/releases/$version/release-manifest.json" ||
      failure="pinning the Dream trainer image for $version failed"
  fi
  if [[ -z "$failure" ]]; then
    ot_local_rewrite_core_unit "$unit_file" "$config_file" "$OT_LOCAL_DATA_DIR/current/server/main.js" ||
      failure="updating opentruffle-local.service failed"
  fi
  if [[ -z "$failure" ]]; then
    ot_local_render_cli_wrapper "$config_file" "$OT_LOCAL_DATA_DIR/current/cli/ot.js" |
      ot_write_file "$cli_file" 0755 "$(id -un)" "$(id -gn)" ||
      failure="updating $cli_file failed"
  fi
  if [[ -z "$failure" ]] && ot_have systemctl; then
    if ! ot_run systemctl --user daemon-reload || ! ot_run systemctl --user start opentruffle-local.service; then
      failure="starting opentruffle-local.service failed"
    fi
  fi

  local health_timeout=${OT_LOCAL_UPDATE_HEALTH_TIMEOUT:-120}
  if [[ -z "$failure" ]]; then
    if ! ot_local_wait_healthy "$health_timeout"; then
      failure="core did not become healthy within ${health_timeout}s"
    elif ! ot_is_dry_run && ot_have systemctl && ! systemctl --user is-active --quiet opentruffle-local.service; then
      failure="opentruffle-local.service is not active after restart"
    fi
  fi

  if [[ -z "$failure" ]]; then
    ot_local_update_result true "$current" "$version" ''
    [[ "$OT_LOCAL_UPDATE_APPLY_STAGED" == 1 ]] && ot_rm_file "$staged_file"
    ot_local_prune_releases "$version" "$prev_rel"
    ot_ok "updated local desktop install to $version"
    return 0
  fi

  ot_err "$failure; rolling back to ${current:-the previous state}"
  if ot_have systemctl; then
    ot_run systemctl --user stop opentruffle-local.service || true
  fi
  if [[ -n "$prev_link" ]]; then
    ot_symlink_swap "$prev_link" "$OT_LOCAL_DATA_DIR/current" || true
  else
    ot_rm_file "$OT_LOCAL_DATA_DIR/current"
  fi
  if [[ -n "$rollback_dir" ]]; then
    [[ -f "$rollback_dir/opentruffle-local.service" ]] && cp -f "$rollback_dir/opentruffle-local.service" "$unit_file"
    [[ -f "$rollback_dir/ot" ]] && cp -f "$rollback_dir/ot" "$cli_file"
    [[ -f "$rollback_dir/opentruffle.toml" ]] && cp -f "$rollback_dir/opentruffle.toml" "$config_file"
  fi
  if [[ -n "$prev_rel" && -d "$OT_LOCAL_DATA_DIR/releases/$prev_rel/evals" ]]; then
    ot_local_install_evals_dir "$OT_LOCAL_DATA_DIR/releases/$prev_rel/evals" || true
  fi
  [[ -n "$backup" ]] && ot_local_restore_db "$backup" || true
  if ot_have systemctl; then
    ot_run systemctl --user daemon-reload || true
    ot_run systemctl --user start opentruffle-local.service || true
  fi
  ot_local_wait_healthy "$health_timeout" || ot_warn "core did not become healthy after rollback"
  ot_local_update_result false "$current" "$version" "$failure"
  [[ "$OT_LOCAL_UPDATE_APPLY_STAGED" == 1 ]] && ot_rm_file "$staged_file"
  return 1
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
      --port | --mock-port | --engine-url | --embed-url | --data-dir | --config-dir | --bin-dir | --version | --release-tarball | --tarball | --pubkey)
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
      --no-dream) OT_LOCAL_NO_DREAM=1 ;;
      --no-dream-base) OT_LOCAL_NO_DREAM_BASE=1 ;;
      --skip-doctor) OT_LOCAL_SKIP_DOCTOR=1 ;;
      --tailscale-operator) OT_LOCAL_TAILSCALE_OPERATOR=1 ;;
      --reconfigure) OT_LOCAL_RECONFIGURE=1 ;;
      --purge) OT_LOCAL_PURGE=1 ;;
      --apply-staged) OT_LOCAL_UPDATE_APPLY_STAGED=1 ;;
      --version) OT_LOCAL_UPDATE_VERSION=$value ;;
      --release-tarball | --tarball) OT_LOCAL_UPDATE_TARBALL=$value ;;
      --pubkey) OT_LOCAL_PUBKEY_ARG=$value ;;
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
    dream | repair-dream) ot_cmd_dream ;;
    tailscale) ot_cmd_tailscale ;;
    demo) ot_cmd_demo ;;
    appliance) ot_cmd_appliance ;;
    preflight) exec bash "$OT_SRC_DEPLOY/install.sh" preflight ;;
    status) ot_cmd_status ;;
    update) ot_cmd_local_update ;;
    uninstall) ot_cmd_uninstall ;;
    help) ot_local_usage ;;
    *) ot_local_usage_error "unknown command '$OT_LOCAL_CMD'" ;;
  esac
}

ot_local_main "$@"
