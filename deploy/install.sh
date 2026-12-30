#!/usr/bin/env bash
# opentruffle installer and operations tool (spec §6).
#
#   curl -fsSLO https://github.com/<owner>/opentruffle/releases/latest/download/install.sh
#   sudo OT_GITHUB_REPO=<owner>/opentruffle bash install.sh            # install or resume
#   sudo OT_GITHUB_REPO=<owner>/opentruffle bash install.sh --dry-run  # show every change without making it
#
# <owner> is the GitHub account whose releases you trust (docs/install.md,
# "Install"): this file runs as root, and the key it checks the release
# against is the one stamped into it.
#
# Idempotent and resumable through /var/lib/opentruffle/.install-state. Run
# `install.sh --help` for the operations commands (update, backup, reset,
# airgap, profile, lan-cert, status). Exit code 10 means "reboot, then run
# install.sh again".
#
# Downloaded alone, this file bootstraps: it fetches the signed release,
# verifies it with the minisign key below (stamped in by the release workflow)
# and re-executes the installer shipped inside that release.

set -euo pipefail

OT_EMBEDDED_MINISIGN_PUBKEY='@OT_MINISIGN_PUBKEY@'

if ((BASH_VERSINFO[0] < 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] < 4))); then
  echo "error: bash >= 4.4 is required" >&2
  exit 1
fi

OT_SELF=''
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  OT_SELF=$(readlink -f "${BASH_SOURCE[0]}")
fi
OT_SRC_DEPLOY=${OT_SELF:+$(dirname "$OT_SELF")}

# ---------------------------------------------------------------------------
# Bootstrap (install.sh downloaded on its own, or piped into bash)
# ---------------------------------------------------------------------------

ot_bootstrap() {
  local version='' pubkey='' dry=0 tarball='' arg
  local args=("$@")
  while (($#)); do
    arg=$1
    shift
    case "$arg" in
      --version) version=${1:?--version needs a value} && shift ;;
      --version=*) version=${arg#*=} ;;
      --pubkey) pubkey=${1:?--pubkey needs a value} && shift ;;
      --pubkey=*) pubkey=${arg#*=} ;;
      --release-tarball) tarball=${1:?--release-tarball needs a value} && shift ;;
      --release-tarball=*) tarball=${arg#*=} ;;
      -n | --dry-run) dry=1 ;;
    esac
  done
  # The repository: OT_GITHUB_REPO, else [updates] repo of an existing
  # opentruffle.toml (a fork's install), else upstream.
  local repo=${OT_GITHUB_REPO:-} config=${OT_CONFIG_FILE:-/etc/opentruffle/opentruffle.toml}
  if [[ -z "$repo" && -r "$config" ]]; then
    repo=$(awk '
      /^[[:space:]]*\[/ { sec = $0; sub(/#.*/, "", sec); gsub(/[[:space:]]/, "", sec); next }
      sec == "[updates]" && /^[[:space:]]*repo[[:space:]]*=/ {
        v = $0; sub(/^[^=]*=[[:space:]]*"/, "", v); sub(/".*$/, "", v); print v; exit
      }' "$config")
  fi
  repo=${repo:-cgaspart/opentruffle}
  [[ "$repo" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ && "${repo#*/}" != . && "${repo#*/}" != .. ]] || {
    echo "error: invalid GitHub repository '$repo' (expected owner/name)" >&2
    exit 1
  }
  local opt=${OT_OPT:-/opt/opentruffle}
  local key=${pubkey:-${OT_MINISIGN_PUBKEY:-$OT_EMBEDDED_MINISIGN_PUBKEY}}
  [[ -f "$key" ]] && key=$(grep -v '^untrusted comment:' "$key" | head -n 1)

  if [[ $dry == 1 ]]; then
    echo "opentruffle bootstrap (dry-run): would install curl, minisign, zstd and jq," >&2
    echo "download opentruffle-${version:-<latest>}-linux-x64.tar.zst from github.com/$repo," >&2
    echo "verify it with minisign, extract it to $opt/releases/ and run its installer." >&2
    echo "For a full dry run, run deploy/install.sh from a release or a git checkout." >&2
    return 0
  fi
  [[ "$(id -u)" == 0 ]] || {
    echo "error: run as root (sudo bash install.sh)" >&2
    exit 1
  }
  if [[ "$key" == @* || -z "$key" ]]; then
    echo "error: this install.sh has no release signing key; download the published one or pass --pubkey" >&2
    exit 1
  fi

  local id=''
  # shellcheck source=/dev/null
  id=$(. /etc/os-release && printf '%s' "${ID:-}")
  case "$id" in
    ubuntu | debian)
      DEBIAN_FRONTEND=noninteractive apt-get update -q
      DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends curl ca-certificates minisign zstd jq
      ;;
    fedora) dnf install -y -q curl ca-certificates minisign zstd jq ;;
    omarchy | arch)
      if command -v omarchy-pkg-add >/dev/null 2>&1; then
        omarchy-pkg-add curl ca-certificates minisign zstd jq
      else
        pacman -S --noconfirm --needed -- curl ca-certificates minisign zstd jq
      fi
      ;;
    *)
      echo "error: unsupported distribution '$id' (supported: ubuntu, fedora, omarchy, arch)" >&2
      exit 1
      ;;
  esac

  if [[ -z "$version" ]]; then
    version=$(curl -fsSL --retry 3 "https://api.github.com/repos/$repo/releases/latest" | jq -r '.tag_name // empty')
    version=${version#v}
  fi
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] || {
    echo "error: invalid release version '$version'" >&2
    exit 1
  }

  local work asset="opentruffle-$version-linux-x64.tar.zst"
  work=$(mktemp -d)
  # shellcheck disable=SC2064 # expanded now on purpose: $work is a local
  trap "rm -rf -- $(printf '%q' "$work")" EXIT
  if [[ -n "$tarball" ]]; then
    cp -- "$tarball" "$work/$asset"
    cp -- "$tarball.minisig" "$work/$asset.minisig"
  else
    local base="https://github.com/$repo/releases/download/v$version"
    curl -fL --retry 3 -sS -o "$work/$asset" "$base/$asset"
    curl -fL --retry 3 -sS -o "$work/$asset.minisig" "$base/$asset.minisig"
  fi
  minisign -V -q -P "$key" -m "$work/$asset" -x "$work/$asset.minisig" >/dev/null || {
    echo "error: signature verification FAILED for $asset" >&2
    exit 1
  }
  install -d -m 0755 "$opt" "$opt/releases"
  local dest="$opt/releases/$version" tmp
  if [[ -f "$dest/VERSION" && ! -L "$dest" && "$(tr -d '[:space:]' <"$dest/VERSION")" == "$version" ]]; then
    # A resumed install: this release is already in place, and core may be
    # running from it. Replacing the directory would pull it out from under it.
    echo "release $version verified (already extracted); starting its installer" >&2
  else
    tmp=$(mktemp -d "$opt/releases/.extract.XXXXXX")
    zstd -dc --quiet "$work/$asset" | tar -x --no-same-owner -C "$tmp"
    [[ "$(tr -d '[:space:]' <"$tmp/VERSION")" == "$version" ]] || {
      rm -rf "$tmp"
      echo "error: tarball VERSION mismatch" >&2
      exit 1
    }
    chmod -R go-w "$tmp"
    chmod 0755 "$tmp"
    rm -rf "$dest"
    mv "$tmp" "$dest"
    echo "release $version verified and extracted; starting its installer" >&2
  fi
  rm -rf "$work"
  trap - EXIT
  OT_MINISIGN_PUBKEY=$key exec bash "$dest/deploy/install.sh" "${args[@]}"
}

if [[ -z "$OT_SRC_DEPLOY" || ! -f "$OT_SRC_DEPLOY/lib/common.sh" ]]; then
  ot_bootstrap "$@"
  exit 0
fi

# ---------------------------------------------------------------------------
# Full installer
# ---------------------------------------------------------------------------

_ot_lib="$OT_SRC_DEPLOY/lib"
# shellcheck source=deploy/lib/common.sh
source "$_ot_lib/common.sh"
# shellcheck source=deploy/lib/preflight.sh
source "$_ot_lib/preflight.sh"
# shellcheck source=deploy/lib/packages.sh
source "$_ot_lib/packages.sh"
# shellcheck source=deploy/lib/user.sh
source "$_ot_lib/user.sh"
# shellcheck source=deploy/lib/kernel.sh
source "$_ot_lib/kernel.sh"
# shellcheck source=deploy/lib/release.sh
source "$_ot_lib/release.sh"
# shellcheck source=deploy/lib/config.sh
source "$_ot_lib/config.sh"
# shellcheck source=deploy/lib/engines.sh
source "$_ot_lib/engines.sh"
# shellcheck source=deploy/lib/images.sh
source "$_ot_lib/images.sh"
# shellcheck source=deploy/lib/models.sh
source "$_ot_lib/models.sh"
# shellcheck source=deploy/lib/evals.sh
source "$_ot_lib/evals.sh"
# shellcheck source=deploy/lib/units.sh
source "$_ot_lib/units.sh"
# shellcheck source=deploy/lib/control.sh
source "$_ot_lib/control.sh"
# shellcheck source=deploy/lib/airgap.sh
source "$_ot_lib/airgap.sh"
# shellcheck source=deploy/lib/backup.sh
source "$_ot_lib/backup.sh"
# shellcheck source=deploy/lib/update.sh
source "$_ot_lib/update.sh"
# shellcheck source=deploy/lib/reset.sh
source "$_ot_lib/reset.sh"
# shellcheck source=deploy/lib/omarchy.sh
source "$_ot_lib/omarchy.sh"
# shellcheck source=deploy/lib/source.sh
source "$_ot_lib/source.sh"
# shellcheck source=deploy/lib/steps.sh
source "$_ot_lib/steps.sh"

ot_env_load "$OT_SRC_DEPLOY/engines/versions.env"

ot_usage() {
  cat <<'EOF'
Usage: install.sh [COMMAND] [OPTIONS]

Commands:
  install                 Install or resume the installation (default; spec §6.1)
  preflight               Run the hardware and OS checks only
  status                  Show install progress, versions and unit states
  update --check          Check GitHub Releases for a newer version
  update [--version V]    Download, verify and apply a release (with rollback)
  update --apply-staged   Apply the update core downloaded (opentruffle-update.service)
  backup                  Snapshot the database, adapters and vault (keeps 7)
  reset --mode M          Factory reset; M is keep-models or all
  airgap on|off|status|verify
                          Air-gap mode: nftables per-UID egress drop (spec §6.3);
                          a running core is told over its control socket
                          (restarted when it cannot be asked) so Settings follows
  profile NAME            Switch the engine profile: standard, lean, turbo or max
                          (like Settings → Models). Downloads what the profile
                          needs, then asks a running core to switch over its
                          control socket; with core stopped (or unreachable, or
                          --force) the installer switches the engines itself
  lan-cert                Create or renew the LAN CA and server certificate
  desktop-app [--url URL] [--remove]
                          Install or remove the Omarchy web app launcher (Super + Space)

Options:
  -n, --dry-run           Print every change instead of making it
  -y, --yes               Answer yes to prompts
      --force             Continue despite failed preflight checks (unsupported);
                          with `profile`: do not ask core, stop it for the switch
  -v, --verbose           Debug output
      --hardware PRESET   Hardware profile: strix-128 (default), strix-64 (64 GB
                          Strix Halo), or cuda (Linux NVIDIA 24-48+ GB VRAM)
      --profile NAME      Engine profile for a new install (default: standard, or
                          lean on strix-64/cuda)
      --keep-iommu        Keep the IOMMU (iommu=pt) instead of amd_iommu=off
      --no-keep-iommu     Undo a remembered --keep-iommu
      --no-dream          Skip the Dream checkpoint and smoke test
      --dream             Undo a remembered --no-dream
      --no-lan            Disable the LAN fallback (opentruffle.local:7443)
      --lan               Undo a remembered --no-lan
      --from-source       Build and install from this local git checkout instead
                          of downloading a signed GitHub release
      --no-from-source    Undo a remembered --from-source
      --source-dir DIR    Local git checkout path (implies --from-source)
      --build-images      Build container images locally with Podman (--from-source)
      --no-desktop        Skip creating the Omarchy web app launcher on install
      --desktop           Undo a remembered --no-desktop
      --public-url URL    The box's public https URL (https://host[:port]); OAuth
                          redirects use it, and when the internet can reach it,
                          sign-ins offer the OAuth client metadata document
      --oauth-client-metadata auto|on|off|URL
                          Publish the OAuth client metadata document: auto
                          (default: when --public-url looks internet-reachable),
                          on (also on a .ts.net name, for Tailscale Funnel),
                          off, or at an explicit https URL
      --version V         Install or update to release V (default: latest)
      --release-tarball F Use a local release tarball (F.minisig must exist)
      --pubkey KEY|FILE   minisign public key for release verification
      --redo STEP[,STEP]  Rerun completed steps (packages, models, evals, doctor, all)
  -h, --help              Show this help

Install options (--profile, --keep-iommu, --no-dream, --no-lan) are remembered
in /var/lib/opentruffle/.install-state, so the run after the reboot (and later
reruns) keeps them; give an option or its negation again to change it.

Exit codes: 0 success, 1 failure, 2 usage error, 10 reboot required.
EOF
}

ot_usage_error() {
  ot_err "$*"
  ot_usage >&2
  exit 2
}

OT_COMMAND=install
OT_SUBARGS=()
OT_UPDATE_MODE=apply
OT_RESET_MODE=''
OT_PUBKEY_ARG=''
OT_DESKTOP_URL=''
OT_DESKTOP_REMOVE=0

ot_parse_args() {
  local arg command='' inline value
  while (($#)); do
    arg=$1
    shift
    inline=0
    # --opt=value is --opt value (an option that takes no value rejects it below).
    if [[ "$arg" == --*=* ]]; then
      set -- "${arg#*=}" "$@"
      arg=${arg%%=*}
      inline=1
    fi
    case "$arg" in
      --hardware | --profile | --version | --release-tarball | --tarball | --pubkey | --redo | --mode | --public-url | --oauth-client-metadata | --source-dir | --url)
        if (($# == 0)) || [[ $inline == 0 && ("$1" == -* || -z "$1") ]]; then
          ot_usage_error "$arg needs a value"
        fi
        value=$1
        shift
        inline=0
        ;;
    esac
    case "$arg" in
      -n | --dry-run) OT_DRY_RUN=1 ;;
      -y | --yes) OT_ASSUME_YES=1 ;;
      --force) OT_FORCE=1 ;;
      -v | --verbose) OT_VERBOSE=1 ;;
      -h | --help)
        ot_usage
        exit 0
        ;;
      --hardware)
        OT_HARDWARE=$value
        ot_valid_hardware "$OT_HARDWARE" || ot_usage_error "invalid hardware profile '$OT_HARDWARE' (expected strix-128, strix-64 or cuda)"
        OT_HARDWARE_EXPLICIT=1
        ;;
      --profile)
        OT_PROFILE=$value
        ot_valid_profile "$OT_PROFILE" || ot_usage_error "invalid profile '$OT_PROFILE'"
        OT_PROFILE_EXPLICIT=1
        ;;
      --keep-iommu) OT_KEEP_IOMMU=1 OT_KEEP_IOMMU_SET=1 ;;
      --no-keep-iommu) OT_KEEP_IOMMU=0 OT_KEEP_IOMMU_SET=1 ;;
      --no-dream) OT_NO_DREAM=1 OT_NO_DREAM_SET=1 ;;
      --dream) OT_NO_DREAM=0 OT_NO_DREAM_SET=1 ;;
      --no-lan) OT_NO_LAN=1 OT_NO_LAN_SET=1 ;;
      --lan) OT_NO_LAN=0 OT_NO_LAN_SET=1 ;;
      --from-source) OT_FROM_SOURCE=1 OT_FROM_SOURCE_SET=1 ;;
      --no-from-source) OT_FROM_SOURCE=0 OT_FROM_SOURCE_SET=1 ;;
      --source-dir)
        OT_SOURCE_DIR=$value
        [[ -d "$OT_SOURCE_DIR" ]] || ot_usage_error "no such directory: $OT_SOURCE_DIR"
        OT_FROM_SOURCE=1 OT_FROM_SOURCE_SET=1
        ;;
      --build-images) OT_BUILD_IMAGES=1 ;;
      --no-desktop) OT_NO_DESKTOP=1 OT_NO_DESKTOP_SET=1 ;;
      --desktop) OT_NO_DESKTOP=0 OT_NO_DESKTOP_SET=1 ;;
      --url) OT_DESKTOP_URL=$value ;;
      --remove) OT_DESKTOP_REMOVE=1 ;;
      --version)
        OT_VERSION_ARG=${value#v}
        ot_valid_release_version "$OT_VERSION_ARG" || ot_usage_error "invalid version '$OT_VERSION_ARG'"
        ;;
      --release-tarball | --tarball)
        OT_RELEASE_TARBALL=$value
        [[ -f "$OT_RELEASE_TARBALL" ]] || ot_usage_error "no such file: $OT_RELEASE_TARBALL"
        ;;
      --pubkey) OT_PUBKEY_ARG=$value ;;
      --public-url)
        OT_PUBLIC_URL=$value
        ot_valid_public_url "$OT_PUBLIC_URL" || ot_usage_error "invalid public URL '$OT_PUBLIC_URL'; expected https://host[:port]"
        ;;
      --oauth-client-metadata)
        OT_OAUTH_CLIENT_METADATA=$value
        ot_valid_oauth_client_metadata "$OT_OAUTH_CLIENT_METADATA" ||
          ot_usage_error "invalid --oauth-client-metadata '$OT_OAUTH_CLIENT_METADATA'; expected auto, on, off or an https URL"
        ;;
      --redo) OT_REDO+=" ${value//,/ }" ;;
      --check) OT_UPDATE_MODE=check ;;
      --apply-staged) OT_UPDATE_MODE=staged ;;
      --mode) OT_RESET_MODE=$value ;;
      -*) ot_usage_error "unknown option '$arg'" ;;
      *)
        # The first word is the command (options may come before it).
        if [[ -z "$command" ]]; then command=$arg; else OT_SUBARGS+=("$arg"); fi
        ;;
    esac
    [[ $inline == 0 ]] || ot_usage_error "$arg does not take a value"
  done
  OT_COMMAND=${command:-install}
  export OT_DRY_RUN OT_ASSUME_YES OT_FORCE OT_VERBOSE OT_PUBKEY_ARG OT_HARDWARE OT_HARDWARE_EXPLICIT \
    OT_PROFILE OT_PROFILE_EXPLICIT \
    OT_KEEP_IOMMU OT_NO_DREAM OT_NO_LAN OT_KEEP_IOMMU_SET OT_NO_DREAM_SET OT_NO_LAN_SET OT_PUBLIC_URL \
    OT_OAUTH_CLIENT_METADATA OT_FROM_SOURCE OT_FROM_SOURCE_SET OT_SOURCE_DIR OT_BUILD_IMAGES \
    OT_NO_DESKTOP OT_NO_DESKTOP_SET
}

ot_cmd_status() {
  ot_info "release: $(ot_current_version || echo 'not installed')"
  ot_info "node:    $(ot_node_installed_version || echo 'not installed')"
  ot_info "profile: $(ot_active_profile 2>/dev/null || ot_config_profile)"
  ot_info "install state ($OT_STATE_FILE):"
  local state line
  if ! state=$(ot__state_text 2>/dev/null); then
    ot_info "  (not readable; run as root)"
  elif [[ -n "$state" ]]; then
    while IFS= read -r line; do printf '  %s\n' "$line" >&2; done <<<"$state"
  else
    ot_info "  (none)"
  fi
  if id -u "$OT_USER" >/dev/null 2>&1; then
    systemctl --user -M "${OT_USER}@" list-units --all --no-pager 'opentruffle-*' 'ot-*' >&2 || true
  fi
  systemctl list-units --all --no-pager 'opentruffle-*' >&2 || true
}

ot_cmd_update() {
  ot_require_root
  case "$OT_UPDATE_MODE" in
    check)
      ot_update_check
      ;;
    staged)
      ot_update_apply_staged
      ;;
    apply)
      local version=$OT_VERSION_ARG tarball
      # An update from a fork (OT_GITHUB_REPO=...) also points core's update check there.
      ot_config_sync_repo
      if [[ -z "$version" ]]; then
        if ot_is_dry_run; then
          version=$(ot_current_version || echo 0.0.0)
          ot_info "(dry-run: the latest version is resolved from $(ot_release_latest_url))"
        else
          version=$(ot_release_latest_version) || exit 1
          # "Latest" only moves forward: a withdrawn release or a fork that is
          # behind must not turn `update` into a downgrade. --version does that.
          local current
          current=$(ot_current_version || true)
          if [[ -n "$current" && "$current" != "$version" ]] && ! ot_version_newer "$version" "$current"; then
            ot_ok "nothing to do: $current is installed and the latest release is $version (to install it anyway: update --version $version)"
            return 0
          fi
        fi
      fi
      ot_pubkey_resolve || ot_is_dry_run || ot_die "no release signing key configured"
      tarball=$(ot_release_download "$version" "$OT_RELEASE_TARBALL")
      ot_update_apply "$version" "$tarball"
      ;;
  esac
}

ot_cmd_airgap() {
  local action=${OT_SUBARGS[0]:-status}
  case "$action" in
    on)
      ot_require_root
      ot_airgap_on
      ;;
    off)
      ot_require_root
      ot_airgap_off
      ;;
    status) ot_airgap_status_json ;;
    verify)
      ot_require_root
      ot_airgap_verify
      ;;
    *) ot_usage_error "airgap expects on, off, status or verify" ;;
  esac
}

# Switch the engine profile from the shell (the same switch as Settings →
# Models). Images and models are downloaded first, while everything keeps
# running. Then:
#   - core running: core switches, through its control socket (POST /profile).
#     Its supervisor checks the model files and the memory budget, swaps the
#     engines, persists engines/profile and rolls back on failure, and core
#     keeps running. The installer only moves the reranker, which the
#     supervisor does not manage, and records the profile in opentruffle.toml.
#   - core stopped: the installer switches the engines itself and core stays
#     stopped.
#   - core running but unreachable on the socket (a release without it), or
#     --force: core is stopped for the switch and started again.
ot_cmd_profile() {
  ot_require_root
  local profile=${OT_SUBARGS[0]:-}
  ot_valid_profile "$profile" || ot_usage_error "profile expects standard, lean, turbo or max"
  local running=0
  ot_core_running && running=1
  local dream=1
  ot_dream_enabled || dream=0
  ot_images_ensure "$OT_OPT/current/release-manifest.json"
  ot_models_pull "$profile" "$dream"
  local rerank_before rerank_after
  rerank_before=$(ot_toml_get engines rerank_url 2>/dev/null || true)
  ot_rerank_config_sync
  rerank_after=$(ot_toml_get engines rerank_url 2>/dev/null || true)

  if [[ $running == 1 && "$OT_FORCE" != 1 ]]; then
    local previous rc=0
    previous=$(ot_active_profile 2>/dev/null || ot_config_profile)
    # Free the reranker's memory first when the new profile does not use it.
    ot_rerank_wanted "$profile" || ot_rerank_follow "$profile"
    ot_info "asking core to switch to the $profile profile"
    ot_control_profile "$profile" || rc=$?
    if [[ $rc == 0 ]]; then
      ot_profile_persist "$profile"
      ot_rerank_follow "$profile"
      if [[ "$rerank_before" != "$rerank_after" ]]; then
        # [engines] rerank_url is read when core starts; the engines keep running.
        ot_info "restarting core so it picks up the reranker configuration"
        ot_user_systemctl restart opentruffle-core.service || ot_warn "could not restart core; restart it to use the reranker"
      fi
      ot_ok "profile $profile active"
      return 0
    fi
    if [[ $rc == "$OT_CONTROL_TIMED_OUT" ]]; then
      # Core may still finish the switch: leave the reranker, the toml and the
      # profile record alone (core records the profile itself when it succeeds),
      # so neither a reranker next to the new chat engine nor a record that
      # names the wrong profile can result.
      ot_die "core has not finished switching to the $profile profile; nothing else was changed. Check it with 'ot status' (or Settings → Models) and run 'install.sh profile $profile' again once the switch has ended"
    fi
    if [[ $rc != "$OT_CONTROL_UNREACHABLE" ]]; then
      # Core rolled back to the previous profile's engines; the reranker follows it.
      ot_rerank_follow "$previous"
      ot_die "profile unchanged ($previous)"
    fi
    ot_warn "core is running but does not answer on $OT_CONTROL_SOCKET; stopping it for the switch"
  fi

  if [[ $running == 1 ]]; then
    ot_info "stopping core for the profile switch"
    ot_user_systemctl stop opentruffle-core.service
  fi
  ot_profile_apply "$profile"
  # The old profile's engines are stopped (and waited for) before the new
  # chat engine starts: never two chat engines in memory at once.
  ot_engines_switch "$profile"
  if [[ $running == 1 ]]; then
    ot_user_systemctl start opentruffle-core.service
  fi
  ot_ok "profile $profile active"
}

ot_main() {
  ot_parse_args "$@"
  # install records the options it is given; every other command only reads
  # the remembered ones (for example --no-dream for `profile`).
  [[ "$OT_COMMAND" == install ]] || ot_options_resolve 0
  case "$OT_COMMAND" in
    install) ot_install_main ;;
    preflight) ot_preflight ;;
    status) ot_cmd_status ;;
    update) ot_cmd_update ;;
    backup)
      ot_require_root
      ot_backup_run
      ;;
    reset)
      ot_require_root
      [[ -n "$OT_RESET_MODE" ]] || ot_usage_error "reset needs --mode keep-models|all"
      ot_factory_reset "$OT_RESET_MODE"
      ;;
    airgap) ot_cmd_airgap ;;
    profile) ot_cmd_profile ;;
    lan-cert)
      ot_require_root
      ot_lan_cert_ensure
      if ! ot_is_dry_run && declare -F ot_control_request >/dev/null; then
        ot_control_request POST /tls/reload '' 10 >/dev/null 2>&1 || true
      fi
      ;;
    tailscale-setup)
      ot_require_root
      ot_detect_os
      ot_tailscale_repo_setup
      if [[ "$OT_PKG" == apt ]]; then
        ot_run env DEBIAN_FRONTEND=noninteractive apt-get update -q
      fi
      ot_tailscale_install
      ot_run systemctl enable --now tailscaled.service
      if id -u "$OT_USER" >/dev/null 2>&1; then
        ot_run tailscale set --operator="$OT_USER" || true
      fi
      ot_ok "tailscale installed and tailscaled enabled"
      ;;
    desktop-app)
      if [[ "$OT_DESKTOP_REMOVE" == 1 ]]; then
        ot_omarchy_desktop_remove "${OT_SUBARGS[0]:-}"
      else
        ot_omarchy_desktop_install "${OT_DESKTOP_URL:-http://127.0.0.1:$OT_PORT_CORE}" "${OT_SUBARGS[0]:-}"
      fi
      ;;
    # Internal: run by the update flow (see deploy/lib/update.sh).
    __update-install)
      ot_require_root
      ot_update_install_phase "${OT_SUBARGS[@]}"
      ;;
    __units-install)
      ot_require_root
      ot_units_reinstall "${OT_SUBARGS[0]:?profile}"
      ;;
    help) ot_usage ;;
    *) ot_usage_error "unknown command '$OT_COMMAND'" ;;
  esac
}

ot_main "$@"
