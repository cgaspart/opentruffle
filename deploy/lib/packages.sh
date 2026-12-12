# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: distribution packages and the Tailscale repository
# (spec §6.1 step 2).

: "${OT_TAILSCALE_REPO_BASE:=https://pkgs.tailscale.com/stable}"

# Packages per package manager. passt provides pasta (rootless Podman 5 networking).
# ffmpeg (ffmpeg-free on stock Fedora) enables video captioning and iOS Safari MP4 dictation.
ot_packages_list() {
  case "$1" in
    apt)
      printf '%s\n' podman passt slirp4netns uidmap dbus-user-session systemd-container polkitd \
        avahi-daemon avahi-utils nftables curl jq zstd xz-utils bzip2 tar minisign mesa-vulkan-drivers \
        openssl sqlite3 ca-certificates qrencode iproute2 gzip ffmpeg
      ;;
    dnf)
      printf '%s\n' podman passt shadow-utils systemd-container polkit \
        avahi avahi-tools nftables curl jq zstd xz bzip2 tar minisign mesa-vulkan-drivers \
        openssl sqlite ca-certificates qrencode iproute gzip grubby util-linux ffmpeg-free
      ;;
    pacman)
      printf '%s\n' podman passt slirp4netns shadow dbus systemd polkit \
        avahi nss-mdns nftables curl jq zstd xz bzip2 tar minisign vulkan-radeon \
        openssl sqlite ca-certificates qrencode iproute2 gzip util-linux ffmpeg
      ;;
    *) return 1 ;;
  esac
}

ot_tailscale_apt_list() {
  local codename=$1
  printf 'deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] %s/ubuntu %s main\n' \
    "$OT_TAILSCALE_REPO_BASE" "$codename"
}

ot_tailscale_repo_setup() {
  case "$OT_PKG" in
    apt)
      [[ -n "$OT_OS_CODENAME" ]] || ot_die "cannot determine the Ubuntu codename for the Tailscale repository"
      if [[ ! -s /usr/share/keyrings/tailscale-archive-keyring.gpg ]]; then
        ot_run curl -fsSL --retry 3 -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
          "$OT_TAILSCALE_REPO_BASE/ubuntu/$OT_OS_CODENAME.noarmor.gpg"
      fi
      ot_tailscale_apt_list "$OT_OS_CODENAME" | ot_write_file /etc/apt/sources.list.d/tailscale.list 0644
      ;;
    dnf)
      if [[ ! -s /etc/yum.repos.d/tailscale.repo ]]; then
        ot_run curl -fsSL --retry 3 -o /etc/yum.repos.d/tailscale.repo "$OT_TAILSCALE_REPO_BASE/fedora/tailscale.repo"
      fi
      ;;
    pacman)
      # Arch and Omarchy ship tailscale directly in the extra repository.
      return 0
      ;;
  esac
}

ot_pacman_install() {
  if ot_have omarchy-pkg-add; then
    ot_run omarchy-pkg-add "$@"
  else
    # Never pass -Syu: Omarchy guards direct system upgrades (use `omarchy update`),
    # and Arch advises against partial upgrades (-Sy <pkg>).
    ot_run pacman -S --noconfirm --needed -- "$@"
  fi
}

ot_tailscale_installed_version() {
  ot_have tailscale || return 1
  tailscale version 2>/dev/null | head -n 1
}

ot_packages_install() {
  local pkgs
  mapfile -t pkgs < <(ot_packages_list "$OT_PKG") || ot_die "unsupported package manager '$OT_PKG'"
  case "$OT_PKG" in
    apt)
      ot_run env DEBIAN_FRONTEND=noninteractive apt-get update -q
      ot_run env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends "${pkgs[@]}"
      ot_tailscale_repo_setup
      ot_run env DEBIAN_FRONTEND=noninteractive apt-get update -q
      ;;
    dnf)
      ot_run dnf install -y -q "${pkgs[@]}"
      ot_tailscale_repo_setup
      ;;
    pacman)
      ot_pacman_install "${pkgs[@]}"
      ;;
  esac
  ot_tailscale_install
}

# Tailscale pinned to OT_TAILSCALE_VERSION (§0); a newer installed version is kept.
ot_tailscale_install() {
  local want=${OT_TAILSCALE_VERSION:?} have
  have=$(ot_tailscale_installed_version || true)
  if [[ -n "$have" ]] && ot_version_ge "$have" "$want"; then
    ot_ok "tailscale $have already installed"
    return 0
  fi
  if [[ "$OT_PKG" == pacman ]]; then
    if [[ -n "$have" ]]; then
      ot_warn "tailscale $have is installed from Arch/Omarchy repos (pinned reference is $want; keeping repo version)"
      return 0
    fi
    ot_pacman_install tailscale
    return 0
  fi
  local pinned
  case "$OT_PKG" in
    apt) pinned=(env DEBIAN_FRONTEND=noninteractive apt-get install -y -q "tailscale=$want") ;;
    dnf) pinned=(dnf install -y -q "tailscale-$want") ;;
  esac
  if ! ot_run "${pinned[@]}"; then
    ot_warn "tailscale $want is not available from the repository; installing the repository's current version"
    case "$OT_PKG" in
      apt) ot_run env DEBIAN_FRONTEND=noninteractive apt-get install -y -q tailscale ;;
      dnf) ot_run dnf install -y -q tailscale ;;
    esac
  fi
}
