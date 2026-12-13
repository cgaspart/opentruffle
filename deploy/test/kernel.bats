#!/usr/bin/env bats
# Kernel parameters (spec §6.1 step 4): GTT limit via ttm.pages_limit, IOMMU
# off by default, --keep-iommu, GRUB drop-in on Ubuntu, grubby on Fedora.

load helpers

setup() {
  ot_test_root
  ot_load common preflight kernel
  OT_SYSROOT="$TEST_ROOT/sys"
  OT_GRUB_DEFAULT="$TEST_ROOT/etc/default/grub"
  mkdir -p "$OT_SYSROOT/proc"
  ot_stub update-grub grubby grub2-mkconfig
}

@test "112 GiB in 4 KiB pages is 29360128" {
  [ "$OT_TTM_PAGES_LIMIT" -eq $((112 * 1024 * 1024 * 1024 / 4096)) ]
}

@test "default parameters turn the IOMMU off; --keep-iommu keeps iommu=pt" {
  [ "$(ot_kernel_params 0)" = "amd_iommu=off ttm.pages_limit=29360128" ]
  [ "$(ot_kernel_params 1)" = "iommu=pt ttm.pages_limit=29360128" ]
  [ "$(ot_kernel_conflicting_param 0)" = iommu=pt ]
  [ "$(ot_kernel_conflicting_param 1)" = amd_iommu=off ]
}

@test "cmdline check needs every token, allows higher ttm.pages_limit (Omarchy), and rejects conflicts" {
  ot_cmdline_satisfied "BOOT_IMAGE=/vmlinuz ro quiet amd_iommu=off ttm.pages_limit=29360128" \
    "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
  # Omarchy's amd-gpu-memory.conf raises ttm.pages_limit to RAM - 8 GiB (30524308 on 128 GB).
  ot_cmdline_satisfied "ro quiet amd_iommu=off ttm.pages_limit=30524308" \
    "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
  run ! ot_cmdline_satisfied "ro quiet ttm.pages_limit=29360128" "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
  run ! ot_cmdline_satisfied "ro ttm.pages_limit=2936012 amd_iommu=off" "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
  # Kernel uses the last ttm.pages_limit occurrence on the command line.
  run ! ot_cmdline_satisfied "ro amd_iommu=off ttm.pages_limit=30524308 ttm.pages_limit=1000" \
    "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
  run ! ot_cmdline_satisfied "ro amd_iommu=off iommu=pt ttm.pages_limit=29360128" "iommu=pt ttm.pages_limit=29360128" amd_iommu=off
}

@test "GRUB drop-in appends to GRUB_CMDLINE_LINUX_DEFAULT and never sets gttsize" {
  run ot_grub_dropin_render "amd_iommu=off ttm.pages_limit=29360128"
  [[ "$output" == *'GRUB_CMDLINE_LINUX_DEFAULT="${GRUB_CMDLINE_LINUX_DEFAULT} amd_iommu=off ttm.pages_limit=29360128"'* ]]
  [[ "$output" != *"amdgpu.gttsize="* ]]
}

@test "Ubuntu: writes the drop-in, runs update-grub and asks for a reboot" {
  OT_PKG=apt
  echo "BOOT_IMAGE=/vmlinuz-7.0.0 ro quiet splash" >"$OT_SYSROOT/proc/cmdline"
  run ot_kernel_configure 0
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  grep -q 'amd_iommu=off ttm.pages_limit=29360128' "$OT_GRUB_DROPIN"
  [ "$(stub_calls)" = "update-grub " ]
}

@test "Ubuntu: rerunning after the reboot changes nothing" {
  OT_PKG=apt
  echo "BOOT_IMAGE=/vmlinuz ro quiet amd_iommu=off ttm.pages_limit=29360128" >"$OT_SYSROOT/proc/cmdline"
  run ot_kernel_configure 0
  [ "$status" -eq 0 ]
  [ ! -e "$OT_GRUB_DROPIN" ]
  [ -z "$(stub_calls)" ]
}

@test "Fedora: grubby removes the conflicting IOMMU arg and gttsize, then adds ours" {
  OT_PKG=dnf
  echo "BOOT_IMAGE=(hd0,gpt2)/vmlinuz ro rhgb quiet amd_iommu=off amdgpu.gttsize=65536" >"$OT_SYSROOT/proc/cmdline"
  run ot_kernel_configure 1
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  [[ "$output" == *"amdgpu.gttsize is set"* ]]
  run stub_calls
  [ "${lines[0]}" = "grubby --update-kernel=ALL --remove-args=amd_iommu=off amdgpu.gttsize" ]
  [ "${lines[1]}" = "grubby --update-kernel=ALL --args=iommu=pt ttm.pages_limit=29360128" ]
}

@test "switching to --keep-iommu after a default install reconfigures" {
  OT_PKG=apt
  echo "ro amd_iommu=off ttm.pages_limit=29360128" >"$OT_SYSROOT/proc/cmdline"
  run ot_kernel_configure 1
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  grep -q 'iommu=pt ttm.pages_limit=29360128' "$OT_GRUB_DROPIN"
}

@test "Ubuntu: a conflicting token in /etc/default/grub stops instead of looping on reboots" {
  OT_PKG=apt
  echo "ro quiet" >"$OT_SYSROOT/proc/cmdline"
  mkdir -p "$(dirname "$OT_GRUB_DEFAULT")"
  printf 'GRUB_DEFAULT=0\nGRUB_CMDLINE_LINUX_DEFAULT="quiet splash iommu=pt"\n' >"$OT_GRUB_DEFAULT"
  run ot_kernel_configure 0
  [ "$status" -eq 1 ]
  [[ "$output" == *"$OT_GRUB_DEFAULT"*"sets 'iommu=pt'"* ]]
  [ ! -e "$OT_GRUB_DROPIN" ]
  [ -z "$(stub_calls)" ]
  # amd_iommu=pt is a different parameter and does not count.
  printf 'GRUB_CMDLINE_LINUX_DEFAULT="quiet amd_iommu=pt"\n' >"$OT_GRUB_DEFAULT"
  run ot_kernel_configure 0
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  # A deprecated gttsize elsewhere is refused too.
  printf 'GRUB_CMDLINE_LINUX="amdgpu.gttsize=65536"\n' >"$OT_GRUB_DEFAULT"
  run ot_kernel_configure 0
  [ "$status" -eq 1 ]
  [[ "$output" == *"amdgpu.gttsize"* ]]
}

@test "Fedora: without grubby the installer stops (grub2-mkconfig ignores drop-ins)" {
  OT_PKG=dnf
  echo "ro rhgb quiet" >"$OT_SYSROOT/proc/cmdline"
  ot_have() { [[ "$1" != grubby ]] && command -v "$1" >/dev/null; }
  run ot_kernel_configure 0
  [ "$status" -eq 1 ]
  [[ "$output" == *"grubby is not installed"* ]]
  [ -z "$(stub_calls)" ]
  [ ! -e "$OT_GRUB_DROPIN" ]
}

@test "Omarchy: uses omarchy-boot-cmdline and omarchy-boot-rebuild, catching conflicts" {
  OT_OS_ID=omarchy OT_PKG=pacman
  ot_stub omarchy-boot-cmdline omarchy-boot-rebuild
  echo "ro quiet ttm.pages_limit=30524308" >"$OT_SYSROOT/proc/cmdline"
  run ot_kernel_configure 0
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  run stub_calls
  [ "${lines[0]}" = "omarchy-boot-cmdline set opentruffle amd_iommu=off ttm.pages_limit=29360128" ]
  [ "${lines[1]}" = "omarchy-boot-rebuild " ]

  # A conflicting IOMMU arg in another Limine drop-in stops instead of looping.
  mkdir -p "$OT_LIMINE_DROPIN_DIR"
  echo 'KERNEL_CMDLINE[default]+=" iommu=pt"' >"$OT_LIMINE_DROPIN_DIR/custom.conf"
  : >"$STUB_LOG"
  run ot_kernel_configure 0
  [ "$status" -eq 1 ]
  [[ "$output" == *"custom.conf"*"sets 'iommu=pt'"* ]]
  [ -z "$(stub_calls)" ]
}

@test "Arch Limine: writes drop-in and runs limine-update" {
  OT_OS_ID=arch OT_PKG=pacman
  ot_stub limine-update
  ot_have() { [[ "$1" != omarchy-boot-cmdline && "$1" != omarchy-boot-rebuild ]] && command -v "$1" >/dev/null 2>&1; }
  echo "ro quiet" >"$OT_SYSROOT/proc/cmdline"
  run ot_kernel_configure 0
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  grep -q 'KERNEL_CMDLINE\[default\]+=" amd_iommu=off ttm.pages_limit=29360128"' "$OT_LIMINE_DROPIN_DIR/opentruffle.conf"
  [ "$(stub_calls)" = "limine-update " ]
}

@test "Arch systemd-boot: writes /etc/cmdline.d drop-in and runs mkinitcpio -P" {
  OT_OS_ID=arch OT_PKG=pacman
  ot_stub mkinitcpio
  ot_have() {
    case "$1" in
      omarchy-boot-cmdline | omarchy-boot-rebuild | limine-update | limine-mkinitcpio) return 1 ;;
      *) command -v "$1" >/dev/null 2>&1 ;;
    esac
  }
  mkdir -p "$OT_CMDLINE_DROPIN_DIR"
  echo "ro quiet" >"$OT_SYSROOT/proc/cmdline"
  run ot_kernel_configure 1
  [ "$status" -eq "$OT_EXIT_REBOOT" ]
  grep -qx 'iommu=pt ttm.pages_limit=29360128' "$OT_CMDLINE_DROPIN_DIR/opentruffle.conf"
  [ "$(stub_calls)" = "mkinitcpio -P" ]
}

@test "GTT size is read from the amdgpu sysfs files" {
  mkdir -p "$OT_SYSROOT/sys/class/drm/card1/device"
  echo 120259084288 >"$OT_SYSROOT/sys/class/drm/card1/device/mem_info_gtt_total"
  [ "$(ot_gtt_total_bytes)" = 120259084288 ]
}

@test "strix-64 hardware profile sets 56 GiB ttm.pages_limit" {
  [ "$(ot_kernel_params 0 strix-64)" = "amd_iommu=off ttm.pages_limit=14680064" ]
  [ "$(ot_kernel_params 1 strix-64)" = "iommu=pt ttm.pages_limit=14680064" ]
}
