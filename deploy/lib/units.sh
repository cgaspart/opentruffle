# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: Quadlets, systemd units, polkit and Avahi files, and
# starting everything (spec §6.1 steps 10-11).

ot_quadlet_dir() { printf '%s/.config/containers/systemd' "$OT_HOME"; }
ot_user_unit_dir() { printf '%s/.config/systemd/user' "$OT_HOME"; }
ot_engine_env_dir() { printf '%s/.config/opentruffle/engines' "$OT_HOME"; }
# Root-owned record of what the installer installed (root removes stale
# entries, so the list must not be writable by the service user).
ot_installed_list() { printf '%s/installed-files' "$OT_ETC"; }
ot_legacy_installed_list() { printf '%s/.config/opentruffle/installed-files' "$OT_HOME"; }

# User units shipped in deploy/systemd; every other unit there is a root unit.
OT_USER_UNITS=(opentruffle-core.service opentruffle-engines.service)

# Root units (and timers/targets) in a release's deploy/systemd directory.
ot_root_units() {
  local src=$1 f name u user
  for f in "$src"/systemd/*.service "$src"/systemd/*.timer "$src"/systemd/*.target "$src"/systemd/*.socket; do
    [[ -f "$f" ]] || continue
    name=$(basename "$f")
    user=0
    for u in "${OT_USER_UNITS[@]}"; do [[ "$u" == "$name" ]] && user=1; done
    [[ $user == 1 ]] || printf '%s\n' "$name"
  done
}

ot_podman_check() {
  local v
  if ! ot_have podman; then
    ot_is_dry_run && return 0
    ot_die "podman is not installed"
  fi
  v=$(podman --version 2>/dev/null | awk '{print $NF}')
  ot_version_ge "$v" 5.0 || ot_die "podman $v is too old; Quadlet Notify=healthy needs podman >= 5.0"
}

ot_quadlet_binary() {
  local q
  for q in /usr/libexec/podman/quadlet /usr/lib/podman/quadlet; do
    [[ -x "$q" ]] && {
      printf '%s' "$q"
      return 0
    }
  done
  return 1
}

# Run the Quadlet generator in dry-run mode over the installed files.
ot_quadlet_validate() {
  local q
  q=$(ot_quadlet_binary) || {
    ot_warn "quadlet generator not found; skipping validation"
    return 0
  }
  id -u "$OT_USER" >/dev/null 2>&1 || return 0
  if ! ot_probe_as_user env QUADLET_UNIT_DIRS="$(ot_quadlet_dir)" "$q" -dryrun -user >/dev/null; then
    ot_die "Quadlet validation failed; run: sudo -u $OT_USER QUADLET_UNIT_DIRS=$(ot_quadlet_dir) $q -dryrun -user"
  fi
  ot_ok "Quadlets validated"
}

# Install all units from SRC (a release's deploy/ directory).
ot_units_install() {
  local src=$1 f name installed=()
  [[ -d "$src/quadlets" ]] || ot_die "no quadlets in $src"

  for f in "$src"/quadlets/*; do
    [[ -f "$f" ]] || continue
    case "$f" in *.container | *.network | *.volume | *.pod | *.image | *.kube) ;; *) continue ;; esac
    name=$(basename "$f")
    ot_install_file "$f" "$(ot_quadlet_dir)/$name" 0644 "$OT_USER" "$OT_USER"
    installed+=("$(ot_quadlet_dir)/$name")
  done
  for f in "$src"/engines/*.env; do
    name=$(basename "$f")
    [[ "$name" == versions.env ]] && continue
    ot_install_file "$f" "$(ot_engine_env_dir)/$name" 0644 "$OT_USER" "$OT_USER"
    installed+=("$(ot_engine_env_dir)/$name")
  done
  for name in "${OT_USER_UNITS[@]}"; do
    ot_install_file "$src/systemd/$name" "$(ot_user_unit_dir)/$name" 0644 "$OT_USER" "$OT_USER"
    installed+=("$(ot_user_unit_dir)/$name")
  done
  while read -r name; do
    ot_install_file "$src/systemd/$name" "$OT_SYSTEMD_SYSTEM_DIR/$name" 0644
    installed+=("$OT_SYSTEMD_SYSTEM_DIR/$name")
  done < <(ot_root_units "$src")
  ot_mkdir "$OT_POLKIT_DIR" 0755 root root
  ot_install_file "$src/polkit/50-opentruffle.rules" "$OT_POLKIT_DIR/50-opentruffle.rules" 0644
  installed+=("$OT_POLKIT_DIR/50-opentruffle.rules")
  ot_mkdir "$OT_AVAHI_SERVICES_DIR" 0755 root root
  ot_install_file "$src/systemd/opentruffle.avahi-service" "$OT_AVAHI_SERVICES_DIR/opentruffle.service" 0644
  installed+=("$OT_AVAHI_SERVICES_DIR/opentruffle.service")
  ot_cli_wrapper_install
  installed+=("$OT_BIN_DIR/ot")

  ot_units_remove_stale "${installed[@]}"
  ot_mkdir "$(dirname "$(ot_installed_list)")" 0750 root "$OT_USER"
  printf '%s\n' "${installed[@]}" | ot_write_file "$(ot_installed_list)" 0644 root root
  # Lists from before it moved to $OT_ETC lived in the user's home, where the
  # user could have edited them: never act on it, just drop it.
  ot_rm_file "$(ot_legacy_installed_list)"
  ot_quadlet_validate
  ot_run systemctl daemon-reload
  # Regenerate the Quadlet units so the next (re)start runs the new definitions,
  # and enable the user units (also those a release adds, on update).
  if id -u "$OT_USER" >/dev/null 2>&1 || ot_is_dry_run; then
    ot_user_systemctl daemon-reload || ot_warn "the $OT_USER user manager did not reload (is linger enabled?)"
    ot_user_systemctl enable "${OT_USER_UNITS[@]}" || ot_warn "could not enable ${OT_USER_UNITS[*]} for $OT_USER"
  fi
  ot_ok "units installed from $src"
}

# Remove files a previous release installed that the new one no longer ships.
ot_units_remove_stale() {
  local list old keep f ok prefix
  list=$(ot_installed_list)
  [[ -r "$list" && ! -L "$list" ]] || return 0
  local allowed=(
    "$(ot_quadlet_dir)/"
    "$(ot_engine_env_dir)/"
    "$(ot_user_unit_dir)/"
    "$OT_SYSTEMD_SYSTEM_DIR/"
    "$OT_POLKIT_DIR/"
    "$OT_AVAHI_SERVICES_DIR/"
    "$OT_BIN_DIR/"
  )
  while IFS= read -r old; do
    [[ "$old" == /* && "$old" != *..* ]] || continue
    ok=0
    for prefix in "${allowed[@]}"; do
      [[ "$old" == "$prefix"* ]] && ok=1 && break
    done
    [[ $ok == 1 && ! -L "$old" ]] || continue
    keep=0
    for f in "$@"; do
      [[ "$f" == "$old" ]] && keep=1 && break
    done
    if [[ $keep == 0 ]]; then
      ot_rm_file "$old"
    fi
  done <"$list"
}

# Make PROFILE the active profile (§2.4): its chat engine is the one
# opentruffle-engines.service starts at boot, every engine's launch
# environment follows the profile and the model manifest, and the profile is
# recorded (engines/profile, opentruffle.toml). Only for a profile chosen here
# (install, `install.sh profile`, reset); updates rewrite the launch
# environment alone (ot_units_reinstall) and leave the boot record to the
# engines. Markers from older releases (Condition*= files the supervisor never
# maintained) are removed.
ot_profile_apply() {
  local profile=$1
  ot_valid_profile "$profile" || ot_die "unknown profile '$profile' (standard|lean|turbo|max)"
  ot_profile_markers_remove
  ot_chat_engine_set "$(ot_profile_chat_unit "$profile")"
  ot_engines_write_launch_env "$profile"
  ot_profile_persist "$profile"
}

ot_profile_markers_remove() {
  local marker
  for marker in ot-llm-core.disabled ot-gufo.enabled ot-llm-embed.disabled; do
    ot_rm_file "$(ot_engines_dir)/$marker"
  done
}

# Every engine unit the installer starts or stops, chat engines first.
OT_ENGINE_UNITS=(ot-gufo ot-llm-core ot-llm-rerank ot-llm-embed)

# Bring the engines to PROFILE without ever running two chat engines at once
# (§2.6 memory budget): first stop (and wait for) every engine PROFILE does
# not run, then start its units. A unit whose launch environment changed
# (OT_LAUNCH_ENV_CHANGED, from ot_engines_write_launch_env) is restarted; one
# that already runs with an unchanged environment is left alone.
ot_engines_switch() {
  local profile=$1 u k keep
  local wanted=()
  mapfile -t wanted < <(ot_profile_units "$profile")
  for u in "${OT_ENGINE_UNITS[@]}"; do
    keep=0
    for k in "${wanted[@]}"; do [[ "$k" == "$u" ]] && keep=1; done
    [[ $keep == 1 ]] && continue
    ot_unit_has_quadlet "$u" || continue
    ot_user_systemctl stop "$u.service" || ot_warn "could not stop $u"
  done
  for u in "${OT_ENGINE_UNITS[@]}"; do
    keep=0
    for k in "${wanted[@]}"; do [[ "$k" == "$u" ]] && keep=1; done
    [[ $keep == 1 ]] || continue
    if ! ot_unit_has_quadlet "$u"; then
      ot_warn "$u.container is not installed; skipping"
      continue
    fi
    if [[ "${OT_LAUNCH_ENV_CHANGED[$u]:-0}" == 1 ]]; then
      ot_user_systemctl restart --no-block "$u.service"
    else
      ot_user_systemctl start --no-block "$u.service"
    fi
  done
}

# Whether the reranker runs in PROFILE on this install (the profile uses it
# and its model is downloaded).
ot_rerank_wanted() { ot_profile_wants_rerank "$1" && ot_rerank_model_present; }

# Start or stop ot-llm-rerank to match PROFILE. Core's supervisor does not
# manage the reranker, so a switch made by core is followed up here.
ot_rerank_follow() {
  local profile=$1
  ot_unit_has_quadlet ot-llm-rerank || return 0
  if ot_rerank_wanted "$profile"; then
    ot_user_systemctl start --no-block ot-llm-rerank.service || ot_warn "could not start ot-llm-rerank"
  else
    ot_user_systemctl stop ot-llm-rerank.service || ot_warn "could not stop ot-llm-rerank"
  fi
}

# Whether core runs right now (a real probe, also in dry-run mode).
ot_core_running() {
  id -u "$OT_USER" >/dev/null 2>&1 || return 1
  systemctl --user -M "${OT_USER}@" is-active --quiet opentruffle-core.service 2>/dev/null
}

# Quadlet-backed units that exist for this install (other chunks ship
# ot-searxng and ot-browser).
ot_unit_has_quadlet() { [[ -f "$(ot_quadlet_dir)/$1.container" ]] || ot_is_dry_run; }

# Configure UFW (enabled by default on Omarchy) so LAN clients on RFC 1918
# private networks can reach the LAN TLS listener (:7443). No-op when UFW is
# absent or disabled.
ot_ufw_enabled() {
  ot_have ufw || return 1
  [[ -r "$OT_UFW_CONF" ]] && grep -Eq '^[[:space:]]*ENABLED=yes([[:space:]]|$)' "$OT_UFW_CONF"
}

ot_firewall_sync() {
  local lan=$1 subnet
  ot_ufw_enabled || return 0
  local subnets=(10.0.0.0/8 172.16.0.0/12 192.168.0.0/16)
  if [[ "$lan" == true ]]; then
    for subnet in "${subnets[@]}"; do
      if ot_is_dry_run; then
        ot_run ufw allow in proto tcp from "$subnet" to any port "$OT_PORT_LAN" comment 'opentruffle-lan'
      else
        ot_run ufw allow in proto tcp from "$subnet" to any port "$OT_PORT_LAN" comment 'opentruffle-lan' >/dev/null ||
          ot_warn "could not add UFW LAN rule for $subnet:$OT_PORT_LAN"
      fi
    done
  else
    for subnet in "${subnets[@]}"; do
      if ot_is_dry_run; then
        ot_run ufw --force delete allow in proto tcp from "$subnet" to any port "$OT_PORT_LAN"
      else
        ot_run ufw --force delete allow in proto tcp from "$subnet" to any port "$OT_PORT_LAN" >/dev/null 2>&1 || true
      fi
    done
  fi
}

ot_units_start() {
  local profile=$1 lan=$2 u
  # Root side.
  ot_run systemctl daemon-reload
  ot_run systemctl enable opentruffle-airgap.service
  if [[ -e "$OT_DATA/airgap.on" ]]; then
    ot_run systemctl restart opentruffle-airgap.service
  fi
  if [[ "$lan" == true ]]; then
    ot_run systemctl enable --now avahi-daemon.service
    ot_run systemctl enable opentruffle-lan-mdns.service
    ot_run systemctl restart opentruffle-lan-mdns.service
  else
    ot_run systemctl disable --now opentruffle-lan-mdns.service || true
  fi
  ot_firewall_sync "$lan"
  ot_tailscale_operator

  # User side (§6.1 step 11). Quadlet units are generated, so they are started,
  # not enabled: ot-llm-embed (and the tool containers) start at boot through
  # their [Install] section; the chat engine and the reranker through
  # opentruffle-engines.service.
  ot_user_systemctl daemon-reload
  ot_user_systemctl enable --now podman.socket
  ot_engines_switch "$profile"
  for u in ot-searxng ot-browser; do
    if ot_unit_has_quadlet "$u"; then
      ot_user_systemctl start --no-block "$u.service"
    else
      ot_warn "$u.container is not installed; skipping"
    fi
  done
  ot_user_systemctl restart opentruffle-core.service
}

# Wait until core answers on loopback (GET /api/auth/status needs no auth).
ot_wait_core_healthy() {
  local timeout=${1:-180} deadline
  if ot_is_dry_run; then
    printf '+ wait for http://127.0.0.1:%s/api/auth/status (up to %ss)\n' "$OT_PORT_CORE" "$timeout"
    return 0
  fi
  deadline=$(($(ot_now) + timeout))
  while (($(ot_now) < deadline)); do
    if curl -fsS -o /dev/null --max-time 5 "http://127.0.0.1:$OT_PORT_CORE/api/auth/status"; then
      return 0
    fi
    sleep 3
  done
  return 1
}
