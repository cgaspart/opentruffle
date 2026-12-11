#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle Omarchy desktop integration: installs or removes the opentruffle
# app icon and Omarchy web app launcher (visible in Super + Space and the dock).
#
# Can be sourced by deploy/install.sh (or the root ./install.sh) or invoked
# directly:
#   deploy/lib/omarchy.sh install [URL] [USER]
#   deploy/lib/omarchy.sh remove [USER]

: "${OT_DESKTOP_APP_NAME:=opentruffle}"

# Locate the SVG icon shipped in a checkout or an installed release.
ot_omarchy_icon_source() {
  local candidate
  for candidate in \
    "${OT_ICON_SOURCE:-}" \
    "${OT_SRC_DEPLOY:+$OT_SRC_DEPLOY/../assets/icon.svg}" \
    "$OT_OPT/current/assets/icon.svg"; do
    [[ -n "$candidate" && -r "$candidate" ]] || continue
    printf '%s' "$candidate"
    return 0
  done
  return 1
}

# Resolve the target desktop user (SUDO_USER when run under sudo, else current user).
ot_desktop_target_user() {
  local explicit=${1:-}
  if [[ -n "$explicit" ]]; then
    printf '%s' "$explicit"
    return 0
  fi
  if [[ "$(id -u)" == 0 ]]; then
    if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != root ]]; then
      printf '%s' "$SUDO_USER"
      return 0
    fi
    return 1
  fi
  id -un
}

# Home directory of USER (from passwd, or $HOME when matching current user).
ot_user_home() {
  local user=$1 home=''
  if [[ "$user" == "$(id -un 2>/dev/null || true)" && -n "${HOME:-}" ]]; then
    printf '%s' "$HOME"
    return 0
  fi
  if ot_have getent; then
    home=$(getent passwd "$user" 2>/dev/null | cut -d: -f6)
  fi
  [[ -n "$home" ]] || return 1
  printf '%s' "$home"
}

# Run COMMAND as TARGET_USER (without touching root-owned files in their home).
ot__as_desktop_user() {
  local user=$1 home=$2
  shift 2
  if [[ "$(id -un 2>/dev/null || true)" == "$user" ]]; then
    ot_run "$@"
  else
    ot_run runuser -u "$user" -- env HOME="$home" PATH="$PATH" "$@"
  fi
}

# Install the opentruffle icon and Omarchy web app launcher (or standard XDG
# .desktop entry when omarchy-webapp-install is not present).
ot_omarchy_desktop_install() {
  local url=${1:-http://127.0.0.1:$OT_PORT_CORE}
  local user home icon_src='' icon_ref='opentruffle'
  if ! user=$(ot_desktop_target_user "${2:-}"); then
    ot_debug "no desktop user (running as root without SUDO_USER); skipping desktop launcher"
    return 0
  fi
  if ! home=$(ot_user_home "$user"); then
    ot_warn "cannot resolve home directory for '$user'; skipping desktop launcher"
    return 0
  fi
  icon_src=$(ot_omarchy_icon_source || true)

  local svg_dir="$home/.local/share/icons/hicolor/scalable/apps"
  local png_dir="$home/.local/share/icons/hicolor/256x256/apps"
  local svg_dst="$svg_dir/opentruffle.svg"
  local png_dst="$png_dir/opentruffle.png"

  if [[ -n "$icon_src" ]]; then
    if ot_is_dry_run; then
      printf '+ install icon %s -> %s (user %s)\n' "$icon_src" "$svg_dst" "$user"
      if ot_have rsvg-convert; then
        printf '+ rsvg-convert -w 256 -h 256 %s -o %s (user %s)\n' "$icon_src" "$png_dst" "$user"
      fi
    else
      ot__as_desktop_user "$user" "$home" mkdir -p "$svg_dir" "$png_dir"
      ot__as_desktop_user "$user" "$home" cp -- "$icon_src" "$svg_dst"
      if ot_have rsvg-convert; then
        ot__as_desktop_user "$user" "$home" rsvg-convert -w 256 -h 256 "$icon_src" -o "$png_dst" || true
      fi
      if ot_have gtk-update-icon-cache; then
        ot__as_desktop_user "$user" "$home" gtk-update-icon-cache -f "$home/.local/share/icons/hicolor" >/dev/null 2>&1 || true
      fi
    fi
  fi

  # Pass the hicolor icon theme name ("opentruffle") rather than $png_dst so
  # omarchy-webapp-install does not try to copy $png_dst onto itself.
  if ot_have omarchy-webapp-install; then
    ot__as_desktop_user "$user" "$home" omarchy-webapp-install "$OT_DESKTOP_APP_NAME" "$url" "$icon_ref"
    ot_ok "Omarchy web app '$OT_DESKTOP_APP_NAME' installed for $user ($url)"
    return 0
  fi

  # Fallback for non-Omarchy Linux desktops: write a clean XDG .desktop entry.
  local desktop_dir="$home/.local/share/applications"
  local desktop_file="$desktop_dir/$OT_DESKTOP_APP_NAME.desktop"
  if ot_is_dry_run; then
    printf '+ write %s (user %s, URL %s)\n' "$desktop_file" "$user" "$url"
    return 0
  fi
  ot__as_desktop_user "$user" "$home" mkdir -p "$desktop_dir"
  local entry
  entry=$(
    cat <<EOF
[Desktop Entry]
Version=1.0
Name=$OT_DESKTOP_APP_NAME
Comment=Private, always-on personal AI appliance
Exec=xdg-open "$url"
Terminal=false
Type=Application
Icon=opentruffle
Categories=Utility;Network;
StartupNotify=true
EOF
  )
  # shellcheck disable=SC2016 # expanded by the inner shell
  printf '%s\n' "$entry" | ot__as_desktop_user "$user" "$home" sh -c 'cat >"$1" && chmod 0755 "$1"' sh "$desktop_file"
  ot_ok "desktop launcher '$desktop_file' installed for $user ($url)"
}

# Remove the opentruffle web app launcher and installed icon for USER.
ot_omarchy_desktop_remove() {
  local user home
  if ! user=$(ot_desktop_target_user "${1:-}"); then
    ot_die "cannot determine desktop user to remove launcher for"
  fi
  home=$(ot_user_home "$user") || ot_die "cannot resolve home directory for '$user'"

  if ot_have omarchy-webapp-remove; then
    if ot_is_dry_run; then
      printf '+ OMARCHY_REMOVE_NOTIFY=false omarchy-webapp-remove %s (user %s)\n' "$OT_DESKTOP_APP_NAME" "$user"
    else
      ot__as_desktop_user "$user" "$home" env OMARCHY_REMOVE_NOTIFY=false omarchy-webapp-remove "$OT_DESKTOP_APP_NAME" >/dev/null 2>&1 || true
    fi
  else
    ot__as_desktop_user "$user" "$home" rm -f "$home/.local/share/applications/$OT_DESKTOP_APP_NAME.desktop"
  fi
  ot__as_desktop_user "$user" "$home" rm -f \
    "$home/.local/share/icons/hicolor/scalable/apps/opentruffle.svg" \
    "$home/.local/share/icons/hicolor/256x256/apps/opentruffle.png"
  ot_ok "desktop launcher '$OT_DESKTOP_APP_NAME' removed for $user"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  _ot_lib=$(dirname "$(readlink -f "$0")")
  OT_SRC_DEPLOY=$(dirname "$_ot_lib")
  # shellcheck source=deploy/lib/common.sh
  source "$_ot_lib/common.sh"
  case "${1:-}" in
    install) ot_omarchy_desktop_install "${2:-}" "${3:-}" ;;
    remove) ot_omarchy_desktop_remove "${2:-}" ;;
    *) ot_die "usage: omarchy.sh install [URL] [USER] | remove [USER]" ;;
  esac
fi
