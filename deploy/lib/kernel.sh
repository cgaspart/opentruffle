# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: kernel parameters and power profile (spec §6.1 steps 4-5).
#
# GTT limit: 112 GiB in 4 KiB pages = 112 * 1024^3 / 4096 = 29360128 (§2.6).
# The deprecated amdgpu.gttsize is never set (and is removed on Fedora).

OT_TTM_PAGES_LIMIT=29360128
OT_TTM_PAGES_LIMIT_64=14680064

ot_ttm_pages_limit_for_hardware() {
  case "${1:-strix-128}" in
    strix-64) printf '%s' "$OT_TTM_PAGES_LIMIT_64" ;;
    *) printf '%s' "$OT_TTM_PAGES_LIMIT" ;;
  esac
}

# ot_kernel_params KEEP_IOMMU(0|1) [HARDWARE]
ot_kernel_params() {
  local pages
  pages=$(ot_ttm_pages_limit_for_hardware "${2:-${OT_HARDWARE:-strix-128}}")
  if [[ "${1:-0}" == 1 ]]; then
    printf 'iommu=pt ttm.pages_limit=%s' "$pages"
  else
    printf 'amd_iommu=off ttm.pages_limit=%s' "$pages"
  fi
}

# The parameter that conflicts with the chosen IOMMU mode.
ot_kernel_conflicting_param() {
  if [[ "${1:-0}" == 1 ]]; then printf 'amd_iommu=off'; else printf 'iommu=pt'; fi
}

# ot_cmdline_satisfied CMDLINE PARAMS CONFLICT: every wanted token present, the
# conflicting one absent. For `ttm.pages_limit=N`, the last occurrence on the
# command line (what the kernel uses) satisfies any value >= N so higher limits
# already configured by Omarchy (`amd-gpu-memory.conf`) pass without a reboot.
ot_cmdline_satisfied() {
  local cmdline=" $1 " params=$2 conflict=${3:-} p word last_ttm=''
  for p in $params; do
    if [[ "$p" =~ ^ttm\.pages_limit=([0-9]+)$ ]]; then
      local want=${BASH_REMATCH[1]}
      last_ttm=''
      for word in $1; do
        if [[ "$word" =~ ^ttm\.pages_limit=([0-9]+)$ ]]; then
          last_ttm=${BASH_REMATCH[1]}
        fi
      done
      [[ -n "$last_ttm" ]] && ((10#$last_ttm >= 10#$want)) || return 1
    else
      [[ "$cmdline" == *" $p "* ]] || return 1
    fi
  done
  [[ -z "$conflict" || "$cmdline" != *" $conflict "* ]]
}

ot_limine_dropin_render() {
  local params=$1
  cat <<EOF
# Managed by opentruffle install.sh (spec §6.1 step 4). Do not edit; rerun
# install.sh (with or without --keep-iommu) to change it.
# ttm.pages_limit=$OT_TTM_PAGES_LIMIT raises the GPU (GTT) memory limit to 112 GiB.
KERNEL_CMDLINE[default]+=" $params"
EOF
}

ot_cmdline_dropin_render() {
  local params=$1
  cat <<EOF
# Managed by opentruffle install.sh (spec §6.1 step 4). Do not edit; rerun
# install.sh (with or without --keep-iommu) to change it.
$params
EOF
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

: "${OT_GRUB_DEFAULT:=/etc/default/grub}"

ot_proc_cmdline() {
  cat "$OT_SYSROOT/proc/cmdline" 2>/dev/null || true
}

# Identifier of the running boot (changes with every reboot).
ot_boot_id() {
  tr -d '[:space:]' <"$OT_SYSROOT/proc/sys/kernel/random/boot_id" 2>/dev/null || true
}

# GRUB configuration files (other than ours) that set a kernel command line
# containing the whole token TOKEN (iommu=pt never matches amd_iommu=pt).
ot_grub_files_with_token() {
  local token=$1 f line word
  for f in "$OT_GRUB_DEFAULT" "$(dirname "$OT_GRUB_DROPIN")"/*.cfg; do
    [[ -r "$f" && "$f" != "$OT_GRUB_DROPIN" ]] || continue
    while IFS= read -r line; do
      [[ "$line" =~ ^[[:space:]]*GRUB_CMDLINE_LINUX(_DEFAULT)?=(.*)$ ]] || continue
      line=${BASH_REMATCH[2]}
      line=${line//\"/ }
      line=${line//\'/ }
      for word in $line; do
        if [[ "$word" == "$token" || "$word" == "$token="* ]]; then
          printf '%s\n' "$f"
          break 2
        fi
      done
    done <"$f"
  done
}

# Limine configuration files (other than ours) that set a kernel command line
# containing the whole token TOKEN.
ot_limine_files_with_token() {
  local token=$1 f line word own="$OT_LIMINE_DROPIN_DIR/opentruffle.conf"
  for f in "$OT_LIMINE_DEFAULT" "$OT_LIMINE_DROPIN_DIR"/*.conf; do
    [[ -r "$f" && "$f" != "$own" ]] || continue
    while IFS= read -r line; do
      [[ "$line" =~ ^[[:space:]]*KERNEL_CMDLINE(\[[^]]*\])?\+?=(.*)$ ]] || continue
      line=${BASH_REMATCH[2]}
      line=${line//\"/ }
      line=${line//\'/ }
      for word in $line; do
        if [[ "$word" == "$token" || "$word" == "$token="* ]]; then
          printf '%s\n' "$f"
          break 2
        fi
      done
    done <"$f"
  done
}

# systemd-boot / mkinitcpio cmdline files (other than ours) containing TOKEN.
ot_cmdline_files_with_token() {
  local token=$1 f line word own="$OT_CMDLINE_DROPIN_DIR/opentruffle.conf"
  for f in "$OT_KERNEL_CMDLINE_FILE" "$OT_CMDLINE_DROPIN_DIR"/*.conf; do
    [[ -r "$f" && "$f" != "$own" ]] || continue
    while IFS= read -r line; do
      [[ "$line" =~ ^[[:space:]]*# ]] && continue
      for word in $line; do
        if [[ "$word" == "$token" || "$word" == "$token="* ]]; then
          printf '%s\n' "$f"
          break 2
        fi
      done
    done <"$f"
  done
}

ot__check_boot_conflicts() {
  local fn=$1 params=$2 conflict=$3 bad f
  for bad in "$conflict" amdgpu.gttsize; do
    f=$("$fn" "$bad")
    [[ -z "$f" ]] || ot_die "$(echo "$f" | tr '\n' ' ')sets '$bad' on the kernel command line; remove it there (it conflicts with '$params'), then rerun install.sh"
  done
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

  if { ot_have omarchy-boot-cmdline && ot_have omarchy-boot-rebuild; } || { ot_is_omarchy && ot_is_dry_run; }; then
    # Omarchy manages both Limine (/etc/limine-entry-tool.d/) and systemd-boot
    # (/etc/cmdline.d/) through omarchy-boot-cmdline + omarchy-boot-rebuild.
    ot__check_boot_conflicts ot_limine_files_with_token "$params" "$conflict"
    ot__check_boot_conflicts ot_cmdline_files_with_token "$params" "$conflict"
    # shellcheck disable=SC2086 # omarchy-boot-cmdline takes each kernel parameter as an argument
    ot_run omarchy-boot-cmdline set opentruffle $params
    ot_run omarchy-boot-rebuild
  elif [[ "$OT_PKG" == pacman ]] && { ot_have limine-update || ot_have limine-mkinitcpio; }; then
    ot__check_boot_conflicts ot_limine_files_with_token "$params" "$conflict"
    ot_mkdir "$OT_LIMINE_DROPIN_DIR" 0755 root root
    ot_limine_dropin_render "$params" | ot_write_file "$OT_LIMINE_DROPIN_DIR/opentruffle.conf" 0644
    if ot_have limine-update; then
      ot_run limine-update
    else
      ot_run limine-mkinitcpio
    fi
  elif [[ "$OT_PKG" == pacman && -d "$OT_CMDLINE_DROPIN_DIR" ]] && ot_have mkinitcpio; then
    ot__check_boot_conflicts ot_cmdline_files_with_token "$params" "$conflict"
    ot_cmdline_dropin_render "$params" | ot_write_file "$OT_CMDLINE_DROPIN_DIR/opentruffle.conf" 0644
    ot_run mkinitcpio -P
  elif [[ "$OT_PKG" == dnf ]]; then
    # Fedora boots BLS entries; grubby edits every entry (and the default for
    # new kernels). Its grub2-mkconfig does not read /etc/default/grub.d/, so a
    # drop-in would silently do nothing there.
    ot_have grubby || ot_is_dry_run || ot_die "grubby is not installed (dnf install grubby), so the kernel parameters cannot be set; add '$params' to the kernel command line manually and rerun"
    ot_run grubby --update-kernel=ALL --remove-args="$conflict amdgpu.gttsize"
    ot_run grubby --update-kernel=ALL --args="$params"
  elif [[ "$OT_PKG" == apt ]] || ot_have update-grub; then
    # A conflicting token elsewhere in the GRUB config would stay on the
    # command line next to ours, and the check above would never pass.
    ot__check_boot_conflicts ot_grub_files_with_token "$params" "$conflict"
    ot_mkdir "$(dirname "$OT_GRUB_DROPIN")" 0755 root root
    ot_grub_dropin_render "$params" | ot_write_file "$OT_GRUB_DROPIN" 0644
    ot_run update-grub
  elif [[ "$OT_PKG" == pacman ]] && ot_is_dry_run; then
    ot_info "(dry-run: would configure boot loader with '$params' via omarchy-boot-cmdline, limine-update, /etc/cmdline.d, or your Arch boot loader)"
  else
    ot_die "no supported boot loader tool (omarchy-boot-cmdline/limine-update on Omarchy/Arch, grubby on Fedora, update-grub on Ubuntu); add '$params' to the kernel command line manually and rerun"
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
