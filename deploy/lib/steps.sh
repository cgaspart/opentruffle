# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: the install steps of spec §6.1, in order, with resume
# through the state file. Every step is idempotent; steps that are expensive
# and already done (packages, models, doctor) are skipped unless --redo names
# them.

OT_STEPS=(preflight packages user kernel power runtime config images models evals units start doctor finish)
OT_SKIP_WHEN_DONE=" packages models doctor "

# Options (set by install.sh).
: "${OT_HARDWARE:=strix-128}"
: "${OT_HARDWARE_EXPLICIT:=0}"
: "${OT_PROFILE:=}"
: "${OT_PROFILE_EXPLICIT:=0}"
: "${OT_KEEP_IOMMU:=0}"
: "${OT_NO_DREAM:=0}"
: "${OT_NO_LAN:=0}"
: "${OT_NO_DESKTOP:=0}"
# Set to 1 when the option (or its negation) was given on this command line.
: "${OT_KEEP_IOMMU_SET:=0}"
: "${OT_NO_DREAM_SET:=0}"
: "${OT_NO_LAN_SET:=0}"
: "${OT_NO_DESKTOP_SET:=0}"
: "${OT_VERSION_ARG:=}"
: "${OT_RELEASE_TARBALL:=}"
: "${OT_REDO:=}"

# The release this install runs from or installs.
OT_INSTALL_VERSION=''

ot_lan_enabled() { if [[ "$OT_NO_LAN" == 1 ]]; then echo false; else echo true; fi; }
ot_dream_enabled() { [[ "$OT_NO_DREAM" != 1 ]]; }

# Install options are remembered in the state file: the first run usually
# stops for the reboot (exit 10), and the run after it must not silently drop
# --keep-iommu, --no-dream, --no-lan or --profile. An option given again (or
# its negation: --no-keep-iommu, --dream, --lan) replaces the remembered one.
# With SAVE=1 (install) the options given now are recorded.
ot_options_resolve() {
  local save=${1:-0} v name var
  for name in keep_iommu no_dream no_lan from_source no_desktop; do
    var="OT_${name^^}"
    local set_var="${var}_SET"
    if [[ "${!set_var}" == 1 ]]; then
      [[ "$save" == 1 ]] && ot_state_set "opt_$name" "${!var}"
    else
      v=$(ot_state_get "opt_$name")
      [[ "$v" == 0 || "$v" == 1 ]] && printf -v "$var" '%s' "$v"
    fi
  done
  if [[ "$OT_FROM_SOURCE" == 1 && -n "${OT_SOURCE_DIR:-}" ]]; then
    [[ "$save" == 1 ]] && ot_state_set opt_source_dir "$OT_SOURCE_DIR"
  elif [[ "$OT_FROM_SOURCE" == 1 && -z "${OT_SOURCE_DIR:-}" ]]; then
    v=$(ot_state_get opt_source_dir)
    [[ -n "$v" && -d "$v" ]] && OT_SOURCE_DIR=$v
  fi
  if [[ "$OT_HARDWARE_EXPLICIT" == 1 ]]; then
    [[ "$save" == 1 ]] && ot_state_set opt_hardware "$OT_HARDWARE"
  else
    v=$(ot_state_get opt_hardware)
    if ot_valid_hardware "$v"; then OT_HARDWARE=$v; fi
  fi
  # Hardware-specific defaults when the user did not explicitly set --profile or --dream/--no-dream.
  if [[ "$OT_HARDWARE" == strix-64 && "$OT_NO_DREAM_SET" != 1 && -z "$(ot_state_get opt_no_dream)" ]]; then
    OT_NO_DREAM=1
  fi
  # The remembered profile only matters until opentruffle.toml exists; after
  # that the active profile (what the engines run; see ot_active_profile) is.
  if [[ "$OT_PROFILE_EXPLICIT" == 1 ]]; then
    [[ "$save" == 1 ]] && ot_state_set opt_profile "$OT_PROFILE"
  elif [[ ! -f "$OT_CONFIG_FILE" ]]; then
    v=$(ot_state_get opt_profile)
    if ot_valid_profile "$v"; then
      OT_PROFILE=$v
    elif [[ "$OT_HARDWARE" == strix-64 || "$OT_HARDWARE" == cuda ]]; then
      OT_PROFILE=lean
    fi
  fi
  return 0
}

# --profile (given or remembered for a new install), else the profile the
# engines run now: a rerun after a switch in Settings → Models keeps it.
ot_effective_profile() {
  if [[ -n "$OT_PROFILE" ]]; then
    printf '%s' "$OT_PROFILE"
  else
    ot_active_profile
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
  if [[ "${OT_HARDWARE:-strix-128}" == cuda ]]; then
    ot_ok "kernel: NVIDIA CUDA hardware profile needs no AMD IOMMU/TTM parameters"
    return 0
  fi
  local rc=0 boot pending
  boot=$(ot_boot_id)
  pending=$(ot_state_get kernel_reboot_boot_id)
  ot_kernel_configure "$OT_KEEP_IOMMU" || rc=$?
  if [[ $rc == 0 ]]; then
    ot_state_clear kernel_reboot_boot_id
    local gtt
    gtt=$(ot_gtt_total_bytes)
    if [[ -n "$gtt" ]]; then
      ot_info "GTT available to the GPU: $((gtt / 1024 / 1024 / 1024)) GiB"
    fi
    return 0
  fi
  [[ $rc == "$OT_EXIT_REBOOT" ]] || return "$rc"
  if [[ -n "$pending" && -n "$boot" && "$pending" != "$boot" ]] && ! ot_is_dry_run; then
    # The parameters were written, the machine rebooted, and they are still
    # not on the command line: asking for another reboot would loop forever.
    ot_state_clear kernel_reboot_boot_id
    ot_err "the kernel parameters '$(ot_kernel_params "$OT_KEEP_IOMMU")' are still not active after the reboot"
    ot_info "  running kernel command line: $(ot_proc_cmdline)"
    ot_info "  Another boot loader setting overrides them, or the machine booted an entry this installer did not update."
    ot_info "  Check $OT_GRUB_DEFAULT and /etc/default/grub.d/ (Ubuntu), 'grubby --info=DEFAULT' (Fedora), or 'omarchy-boot-cmdline get opentruffle' / $OT_LIMINE_DROPIN_DIR / $OT_CMDLINE_DROPIN_DIR (Omarchy/Arch), then rerun install.sh."
    exit 1
  fi
  ot_state_set kernel reboot-pending
  [[ -z "$boot" ]] || ot_state_set kernel_reboot_boot_id "$boot"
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
  if [[ "${OT_FROM_SOURCE:-0}" == 1 ]]; then
    ot_source_install
    local manifest node
    manifest="$(ot_release_dir "$OT_INSTALL_VERSION")/release-manifest.json"
    node=$(ot_manifest_query "$manifest" '.node.version' 2>/dev/null || printf '%s' "${OT_NODE_VERSION:?}")
    ot_node_install "$node" "$manifest"
    ot_release_activate "$OT_INSTALL_VERSION" >/dev/null
    ot_ok "source release $OT_INSTALL_VERSION active ($OT_OPT/current)"
    return 0
  fi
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
        printf '+ resolve the latest release from %s\n' "$(ot_release_latest_url)"
      else
        version=$(ot_release_latest_version)
      fi
    fi
    ot_pubkey_resolve || ot_is_dry_run || ot_die "no release signing key: use the published install.sh or pass --pubkey"
    if ot_is_dry_run && [[ "$version" == latest ]]; then
      ot_fetch "$(ot_release_base_url)/v<latest>/opentruffle-<latest>-linux-x64.tar.zst" "$OT_DOWNLOAD_DIR/<latest>/"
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
  local manifest
  manifest=$(ot_release_manifest)
  if [[ "${OT_FROM_SOURCE:-0}" == 1 && ! -r "$manifest" ]]; then
    if [[ "${OT_BUILD_IMAGES:-0}" == 1 ]]; then
      ot_source_build_images "$(ot_source_dir_resolve)" "$OT_OPT/current"
    else
      ot_info "source install has no release-manifest.json. Preparing missing engine images (use --build-images to rebuild all images)"
      # The service user can read the assembled release even when it cannot
      # traverse the desktop user's checkout. Both engines only need deploy/.
      ot_ensure_engine_images "$OT_OPT/current"
    fi
    return 0
  fi
  ot_images_ensure "$manifest"
}

ot_step_models() {
  local dream=1
  ot_dream_enabled || dream=0
  ot_models_pull "$(ot_effective_profile)" "$dream"
}

# The Dream likelihood eval pack the release ships (§4.7.5): cheap to check,
# so it runs every time. A new pack means the smoke test runs again (the
# doctor step fails it while the pack is missing).
ot_step_evals() {
  ot_evals_install
  if [[ "$OT_EVALS_CHANGED" == 1 && "$(ot_state_get doctor)" == "done" ]]; then
    ot_state_clear doctor
  fi
}

ot_step_units() {
  ot_units_install "$(ot_units_source)"
  # Boot chat engine, launch environment (model paths from the manifest) and
  # the recorded profile; the reranker URL when its model is there.
  ot_profile_apply "$(ot_effective_profile)"
  ot_rerank_config_sync
}

ot_step_start() {
  ot_units_start "$(ot_effective_profile)" "$(ot_lan_enabled)"
  ot_wait_core_healthy 180 || ot_die "core did not answer on 127.0.0.1:$OT_PORT_CORE; check: journalctl --user -M $OT_USER@ -u opentruffle-core"
}

ot_step_doctor() {
  ot_cli doctor || ot_die "ot doctor reported problems; fix them and rerun install.sh (it resumes here)"
  local profile
  profile=$(ot_effective_profile)
  ot_benchmark_apply "$profile"
  if ot_dream_enabled && [[ "$profile" == standard || "$profile" == lean || "$profile" == turbo ]]; then
    # On failure the doctor itself switches Dream to insights-only mode (§4.7.3).
    ot_cli dream doctor || ot_warn "Dream smoke test failed; Dream runs in insights-only mode (see Settings → Dream)"
  fi
}

# §2.4 / §6.1 step 12: when the install benchmark measured more KV + compute
# memory than CORE_ENGINE_DEFAULTS.kvBudgetBytes, lower the core context to
# ctxTotalReduced. `ot doctor` (running as the service user) cannot edit the
# root-owned opentruffle.toml, so it reports its measurement in
# /var/lib/opentruffle/engines/benchmark.json ({"kv_compute_bytes": N}) and
# the installer sets [engines] ctx_total, which the supervisor and the launch
# environment use for -c. That file and its schema are not in packages/shared
# yet (a contract gap, see docs/install.md), so a missing or unreadable result
# is reported, not silently skipped.
ot_benchmark_apply() {
  local profile=$1 json kv ctx file
  file="$(ot_engines_dir)/benchmark.json"
  if ot_is_dry_run; then
    printf '+ read %s and lower [engines] ctx_total to %s above %s bytes of KV + compute\n' \
      "$file" "$OT_CORE_CTX_TOTAL_REDUCED" "$OT_CORE_KV_BUDGET_BYTES"
    return 0
  fi
  json=$(ot_user_read_small "$file") || {
    ot_warn "ot doctor left no KV + compute measurement in $file; the core context stays at $(ot__engines_int ctx_total "$OT_CORE_CTX_TOTAL") (check: ot doctor)"
    return 0
  }
  kv=$(jq -r '.kv_compute_bytes // empty | floor' <<<"$json" 2>/dev/null || true)
  [[ "$kv" =~ ^[0-9]+$ ]] || {
    ot_warn "$file has no valid kv_compute_bytes; the core context is unchanged"
    return 0
  }
  ctx=$(ot__engines_int ctx_total "$OT_CORE_CTX_TOTAL")
  if ((kv <= OT_CORE_KV_BUDGET_BYTES)); then
    ot_ok "core KV + compute: $((kv / 1024 / 1024)) MiB (within the $((OT_CORE_KV_BUDGET_BYTES / 1024 / 1024 / 1024)) GiB budget)"
    return 0
  fi
  if ((ctx <= OT_CORE_CTX_TOTAL_REDUCED)); then
    ot_ok "core context already reduced to $ctx"
    return 0
  fi
  ot_warn "core KV + compute is $((kv / 1024 / 1024)) MiB, above the $((OT_CORE_KV_BUDGET_BYTES / 1024 / 1024 / 1024)) GiB budget: lowering the context to $OT_CORE_CTX_TOTAL_REDUCED"
  ot_config_update engines ctx_total "$OT_CORE_CTX_TOTAL_REDUCED"
  ot_engines_write_launch_env "$profile"
  if [[ "$(ot_profile_chat_unit "$profile")" == ot-llm-core ]]; then
    ot_user_systemctl try-restart --no-block ot-llm-core.service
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
  if [[ "${OT_NO_DESKTOP:-0}" != 1 ]] && { ot_is_omarchy || ot_have omarchy-webapp-install; }; then
    ot_omarchy_desktop_install "$local_url"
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
  ot_options_resolve 1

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
