# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: the dedicated service user, subordinate ids, linger
# and the directory layout (spec §2.3, §6.1 step 3).

OT_SUBID_COUNT=65536
OT_SUBID_MIN=100000

# Data directory layout (§2.3; DATA_SUBDIRS in packages/shared/src/config.ts),
# plus engines/ (engine launch environment, boot chat engine and active profile)
# and updates/.
OT_DATA_SUBDIRS=(db blobs blobs/sha256 models models/custom adapters dream evals cache cache/slots cache/gufo
  apps tools skills workspace browser-profiles server-task-backups vault backups engines updates)

# Print "START COUNT" for a free subordinate id range in FILE (/etc/subuid format).
ot_next_subid_range() {
  local file=$1 count=${2:-$OT_SUBID_COUNT}
  local next=$OT_SUBID_MIN
  if [[ -r "$file" ]]; then
    local end
    end=$(awk -F: 'NF>=3 && $2 ~ /^[0-9]+$/ && $3 ~ /^[0-9]+$/ { e = $2 + $3; if (e > m) m = e } END { print m + 0 }' "$file")
    ((end > next)) && next=$end
  fi
  # Align to the range size, like useradd does for regular users.
  next=$(((next + count - 1) / count * count))
  printf '%s %s\n' "$next" "$count"
}

ot_has_subids() {
  local file=$1
  [[ -r "$file" ]] && grep -q "^${OT_USER}:" "$file"
}

ot_user_ensure() {
  if ! id -u "$OT_USER" >/dev/null 2>&1; then
    local nologin=/usr/sbin/nologin
    [[ -x "$nologin" ]] || nologin=/sbin/nologin
    ot_run useradd --system --user-group --create-home --home-dir "$OT_HOME" \
      --shell "$nologin" --comment "opentruffle appliance" "$OT_USER"
  else
    ot_ok "user $OT_USER exists"
  fi

  local group
  for group in render video; do
    if getent group "$group" >/dev/null 2>&1; then
      if ! id -nG "$OT_USER" 2>/dev/null | tr ' ' '\n' | grep -x "$group" >/dev/null; then
        ot_run usermod -aG "$group" "$OT_USER"
      fi
    else
      ot_warn "group '$group' does not exist; GPU access may need it after the amdgpu driver loads"
    fi
  done

  # Rootless Podman needs subordinate uid/gid ranges; system users get none by default.
  local start count
  if ! ot_has_subids /etc/subuid; then
    read -r start count < <(ot_next_subid_range /etc/subuid)
    ot_run usermod --add-subuids "$start-$((start + count - 1))" "$OT_USER"
  fi
  if ! ot_has_subids /etc/subgid; then
    read -r start count < <(ot_next_subid_range /etc/subgid)
    ot_run usermod --add-subgids "$start-$((start + count - 1))" "$OT_USER"
  fi

  # Keep the user manager (and its Quadlets) running without a login session.
  if [[ ! -e "/var/lib/systemd/linger/$OT_USER" ]]; then
    ot_run loginctl enable-linger "$OT_USER"
  fi

  ot_dirs_ensure
}

ot_dirs_ensure() {
  local d
  # Before $OT_DATA changes hands: the state root wrote until now goes with it.
  ot_state_handover
  ot_mkdir "$OT_DATA" 0700 "$OT_USER" "$OT_USER"
  for d in "${OT_DATA_SUBDIRS[@]}"; do
    ot_mkdir "$OT_DATA/$d" 0700 "$OT_USER" "$OT_USER"
  done
  ot_mkdir "$OT_ETC" 0750 root "$OT_USER"
  ot_mkdir "$OT_TLS_DIR" 0750 root "$OT_USER"
  ot_mkdir "$OT_OPT" 0755 root root
  ot_mkdir "$OT_OPT/releases" 0755 root root
  ot_mkdir "$OT_HOME" 0700 "$OT_USER" "$OT_USER"
  ot_mkdir "$OT_HOME/.config" 0700 "$OT_USER" "$OT_USER"
  ot_mkdir "$OT_HOME/.config/containers" 0755 "$OT_USER" "$OT_USER"
  ot_mkdir "$OT_HOME/.config/containers/systemd" 0755 "$OT_USER" "$OT_USER"
  ot_mkdir "$OT_HOME/.config/systemd" 0755 "$OT_USER" "$OT_USER"
  ot_mkdir "$OT_HOME/.config/systemd/user" 0755 "$OT_USER" "$OT_USER"
  ot_mkdir "$OT_HOME/.config/opentruffle" 0755 "$OT_USER" "$OT_USER"
  ot_mkdir "$OT_HOME/.config/opentruffle/engines" 0755 "$OT_USER" "$OT_USER"
}

# Let the service user drive `tailscale serve` (§6.2) without root.
ot_tailscale_operator() {
  ot_run systemctl enable --now tailscaled.service
  ot_run tailscale set --operator="$OT_USER"
}
