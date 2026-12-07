# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: the install steps of spec §6.1, in order, with resume
# through the state file. Every step is idempotent; steps that are expensive
# and already done (packages, models, doctor) are skipped unless --redo names
# them.

OT_STEPS=(preflight packages user kernel power runtime config images models units start doctor finish)
OT_SKIP_WHEN_DONE=" packages models doctor "

# Options (set by install.sh).
: "${OT_PROFILE:=}"
: "${OT_PROFILE_EXPLICIT:=0}"
: "${OT_KEEP_IOMMU:=0}"
: "${OT_NO_DREAM:=0}"
: "${OT_NO_LAN:=0}"
: "${OT_VERSION_ARG:=}"
: "${OT_RELEASE_TARBALL:=}"
: "${OT_REDO:=}"

# The release this install runs from or installs.
OT_INSTALL_VERSION=''

ot_lan_enabled() { if [[ "$OT_NO_LAN" == 1 ]]; then echo false; else echo true; fi; }
ot_dream_enabled() { [[ "$OT_NO_DREAM" != 1 ]]; }

ot_effective_profile() {
  if [[ -n "$OT_PROFILE" ]]; then
    printf '%s' "$OT_PROFILE"
  else
    ot_config_profile
  fi
}

# Deploy directory the units come from: the active release, or (dry-run from a
# checkout) the directory install.sh lives in.
ot_units_source() {
  if [[ -d "$OT_OPT/current/deploy/quadlets" ]]; then
    printf '%s' "$OT_OPT/current/deploy"
  else
    printf '%s' "$OT_SRC_DEPLOY"
  fi
}

ot_release_manifest() {
  if [[ -n "$OT_INSTALL_VERSION" && -r "$(ot_release_dir "$OT_INSTALL_VERSION")/release-manifest.json" ]]; then
    printf '%s' "$(ot_release_dir "$OT_INSTALL_VERSION")/release-manifest.json"
  else
    printf '%s' "$OT_OPT/current/release-manifest.json"
  fi
}

# --- steps -----------------------------------------------------------------

ot_step_preflight() {
  ot_preflight
}

ot_step_packages() {
  [[ -n "$OT_PKG" ]] || ot_die "no supported package manager for '$OT_OS_ID'"
  ot_packages_install
}

ot_step_user() {
  ot_user_ensure
}

ot_step_kernel() {
  local rc=0
  ot_kernel_configure "$OT_KEEP_IOMMU" || rc=$?
  if [[ $rc == 0 ]]; then
    local gtt
    gtt=$(ot_gtt_total_bytes)
    if [[ -n "$gtt" ]]; then
      ot_info "GTT available to the GPU: $((gtt / 1024 / 1024 / 1024)) GiB"
    fi
    return 0
  fi
  [[ $rc == "$OT_EXIT_REBOOT" ]] || return "$rc"
  ot_state_set kernel reboot-pending
  ot_heading "reboot required"
  ot_info "Kernel parameters were written: $(ot_kernel_params "$OT_KEEP_IOMMU")"
  ot_info "Reboot, then run this installer again; it resumes where it stopped."
  if ot_is_dry_run; then
    ot_info "(dry-run: continuing as if the reboot had happened)"
    return 0
  fi
  exit "$OT_EXIT_REBOOT"
}

ot_step_power() {
  ot_power_configure
}

ot_step_runtime() {
  local version tarball=''
  version=$OT_VERSION_ARG
  # Running from an extracted, verified release (bootstrap or update): use it.
  local own_version=''
  if [[ -r "$OT_SRC_DEPLOY/../VERSION" ]]; then
    own_version=$(tr -d '[:space:]' <"$OT_SRC_DEPLOY/../VERSION")
  fi
  local own_dir
  own_dir=$(cd "$OT_SRC_DEPLOY/.." && pwd -P)
  if [[ -n "$own_version" && -z "$version" && "$own_dir" == "$(ot_release_dir "$own_version")" ]]; then
    version=$own_version
    ot_ok "using release $version from $own_dir"
  else
    if [[ -z "$version" ]]; then
      if ot_is_dry_run; then
        version=latest
        printf '+ resolve the latest release from %s\n' "$OT_RELEASE_LATEST_URL"
      else
        version=$(ot_release_latest_version)
      fi
    fi
    ot_pubkey_resolve || ot_is_dry_run || ot_die "no release signing key: use the published install.sh or pass --pubkey"
    if ot_is_dry_run && [[ "$version" == latest ]]; then
      ot_fetch "$OT_RELEASE_BASE_URL/v<latest>/opentruffle-<latest>-linux-x64.tar.zst" "$OT_DOWNLOAD_DIR/<latest>/"
      printf '+ minisign -V (release key) && extract -> %s/releases/<latest>\n' "$OT_OPT"
      OT_INSTALL_VERSION=''
      ot_node_install "${OT_NODE_VERSION:?}"
      return 0
    fi
    tarball=$(ot_release_download "$version" "$OT_RELEASE_TARBALL")
    ot_release_extract "$version" "$tarball"
  fi
  OT_INSTALL_VERSION=$version
  local manifest node
  manifest="$(ot_release_dir "$version")/release-manifest.json"
  node=$(ot_manifest_query "$manifest" '.node.version' 2>/dev/null || printf '%s' "${OT_NODE_VERSION:?}")
  ot_node_install "$node" "$manifest"
  ot_release_activate "$version" >/dev/null
  ot_pubkey_resolve && ot_pubkey_install
  ot_ok "release $version active ($OT_OPT/current)"
}

ot_step_config() {
  local profile dream='' trainer=''
  profile=$(ot_effective_profile)
  ot_valid_profile "$profile" || ot_die "unknown profile '$profile'"
  ot_dream_enabled || dream=false
  trainer=$(ot_manifest_image_ref "$(ot_release_manifest)" dream-trainer 2>/dev/null || true)
  ot_config_write "$profile" "$(ot_lan_enabled)" "$dream" "$OT_PROFILE_EXPLICIT" "$trainer"
  ot_vault_key_ensure
  ot_vapid_ensure
  if [[ "$(ot_lan_enabled)" == true ]]; then
    ot_lan_cert_ensure
  fi
}

ot_step_images() {
  ot_podman_check
  ot_images_ensure "$(ot_release_manifest)" "$(ot_effective_profile)"
}

ot_step_models() {
  local dream=1
  ot_dream_enabled || dream=0
  ot_models_pull "$(ot_effective_profile)" "$dream"
  ot_models_apply_manifest
}

ot_step_units() {
  ot_units_install "$(ot_units_source)"
  ot_profile_apply "$(ot_effective_profile)"
}

ot_step_start() {
  ot_units_start "$(ot_effective_profile)" "$(ot_lan_enabled)"
  ot_wait_core_healthy 180 || ot_die "core did not answer on 127.0.0.1:$OT_PORT_CORE; check: journalctl --user -M $OT_USER@ -u opentruffle-core"
}

ot_step_doctor() {
  ot_cli doctor || ot_die "ot doctor reported problems; fix them and rerun install.sh (it resumes here)"
  local profile
  profile=$(ot_effective_profile)
  if ot_dream_enabled && [[ "$profile" == standard || "$profile" == lean ]]; then
    # On failure the doctor itself switches Dream to insights-only mode (§4.7.3).
    ot_cli dream doctor || ot_warn "Dream smoke test failed; Dream runs in insights-only mode (see Settings → Dream)"
  fi
}

ot_step_finish() {
  local lan_url="https://$OT_LAN_HOSTNAME:$OT_PORT_LAN"
  local local_url="http://127.0.0.1:$OT_PORT_CORE"
  ot_heading "opentruffle is installed"
  ot_info "Open the onboarding page:"
  ot_info "  on this machine: $local_url"
  [[ "$(ot_lan_enabled)" == true ]] && ot_info "  on your network: $lan_url  (trust $OT_TLS_DIR/ca.crt first; the PWA offers it for download)"
  ot_info "Remote access through Tailscale is set up from the onboarding flow."
  if [[ "$(ot_lan_enabled)" == true ]] && ot_have qrencode && ! ot_is_dry_run; then
    qrencode -t ANSIUTF8 "$lan_url" >&2 || true
  fi
}

# --- driver ----------------------------------------------------------------

ot_step_wanted_redo() { [[ " $OT_REDO " == *" $1 "* || " $OT_REDO " == *" all "* ]]; }

ot_install_main() {
  ot_require_root
  ot_parse_os_release || ot_warn "cannot read /etc/os-release"
  local mode=''
  ot_is_dry_run && mode=' (dry-run: nothing is changed)'
  ot_info "opentruffle installer on ${OT_OS_PRETTY:-an unknown OS}$mode"

  local i=0 n=${#OT_STEPS[@]} step status
  for step in "${OT_STEPS[@]}"; do
    i=$((i + 1))
    status=$(ot_state_get "$step")
    if [[ "$status" == "done" && "$OT_SKIP_WHEN_DONE" == *" $step "* ]] && ! ot_step_wanted_redo "$step"; then
      ot_ok "[$i/$n] $step: already done (use --redo $step to run it again)"
      continue
    fi
    ot_heading "[$i/$n] $step"
    "ot_step_$step"
    ot_state_set "$step" "done"
  done
}
