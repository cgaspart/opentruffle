# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: kernel parameters and power profile (spec §6.1 steps 4-5).
#
# GTT limit: 112 GiB in 4 KiB pages = 112 * 1024^3 / 4096 = 29360128 (§2.6).
# The deprecated amdgpu.gttsize is never set (and is removed on Fedora).

OT_TTM_PAGES_LIMIT=29360128

# ot_kernel_params KEEP_IOMMU(0|1)
ot_kernel_params() {
  if [[ "${1:-0}" == 1 ]]; then
    printf 'iommu=pt ttm.pages_limit=%s' "$OT_TTM_PAGES_LIMIT"
  else
    printf 'amd_iommu=off ttm.pages_limit=%s' "$OT_TTM_PAGES_LIMIT"
  fi
}

# The parameter that conflicts with the chosen IOMMU mode.
ot_kernel_conflicting_param() {
  if [[ "${1:-0}" == 1 ]]; then printf 'amd_iommu=off'; else printf 'iommu=pt'; fi
}

# ot_cmdline_satisfied CMDLINE PARAMS CONFLICT: every wanted token present, the
# conflicting one absent.
ot_cmdline_satisfied() {
  local cmdline=" $1 " params=$2 conflict=${3:-} p
  for p in $params; do
    [[ "$cmdline" == *" $p "* ]] || return 1
  done
  [[ -z "$conflict" || "$cmdline" != *" $conflict "* ]]
}

ot_grub_dropin_render() {
  local params=$1
  cat <<EOF
# Managed by opentruffle install.sh (spec §6.1 step 4). Do not edit; rerun
# install.sh (with or without --keep-iommu) to change it.
# ttm.pages_limit=$OT_TTM_PAGES_LIMIT raises the GPU (GTT) memory limit to 112 GiB.
GRUB_CMDLINE_LINUX_DEFAULT="\${GRUB_CMDLINE_LINUX_DEFAULT} $params"
EOF
}

ot_proc_cmdline() {
  cat "$OT_SYSROOT/proc/cmdline" 2>/dev/null || true
}

# Configure the boot loader. Returns 0 when the running kernel already has the
# parameters, OT_EXIT_REBOOT when a reboot is needed.
ot_kernel_configure() {
  local keep_iommu=${1:-0} params conflict cmdline
  params=$(ot_kernel_params "$keep_iommu")
  conflict=$(ot_kernel_conflicting_param "$keep_iommu")
  cmdline=$(ot_proc_cmdline)

  if [[ " $cmdline " == *" amdgpu.gttsize="* ]]; then
    ot_warn "amdgpu.gttsize is set on the kernel command line; it is deprecated, ttm.pages_limit replaces it"
  fi
  if ot_cmdline_satisfied "$cmdline" "$params" "$conflict"; then
    ot_ok "kernel parameters active: $params"
    return 0
  fi

  if [[ "$OT_PKG" == dnf ]] && { ot_have grubby || ot_is_dry_run; }; then
    ot_run grubby --update-kernel=ALL --remove-args="$conflict amdgpu.gttsize"
    ot_run grubby --update-kernel=ALL --args="$params"
  elif [[ "$OT_PKG" == apt ]] || ot_have update-grub; then
    ot_mkdir "$(dirname "$OT_GRUB_DROPIN")" 0755 root root
    ot_grub_dropin_render "$params" | ot_write_file "$OT_GRUB_DROPIN" 0644
    if [[ -n "$(grep -s "$conflict" /etc/default/grub || true)" ]]; then
      ot_warn "/etc/default/grub contains '$conflict'; remove it so the IOMMU mode is unambiguous"
    fi
    ot_run update-grub
  elif ot_have grub2-mkconfig; then
    ot_mkdir "$(dirname "$OT_GRUB_DROPIN")" 0755 root root
    ot_grub_dropin_render "$params" | ot_write_file "$OT_GRUB_DROPIN" 0644
    ot_run grub2-mkconfig -o /boot/grub2/grub.cfg
  else
    ot_die "no supported boot loader tool (grubby, update-grub, grub2-mkconfig); add '$params' to the kernel command line manually and rerun"
  fi
  return "$OT_EXIT_REBOOT"
}

# GTT size actually granted by the kernel, in bytes (after the reboot).
ot_gtt_total_bytes() {
  local f max=''
  for f in "$OT_SYSROOT"/sys/class/drm/card*/device/mem_info_gtt_total; do
    [[ -r "$f" ]] || continue
    local v
    v=$(<"$f")
    [[ "$v" =~ ^[0-9]+$ ]] || continue
    if [[ -z "$max" ]] || ((v > max)); then max=$v; fi
  done
  printf '%s' "$max"
}

ot_power_configure() {
  if ot_have powerprofilesctl; then
    ot_run powerprofilesctl set performance
    ot_info "power profile: performance (85 W sustained package power is the reference for published numbers)"
  else
    ot_warn "powerprofilesctl not found; set the platform power profile to performance (85 W sustained is the reference)"
  fi
}
