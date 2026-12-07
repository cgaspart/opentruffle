#!/usr/bin/env bats
# Kernel parameters (spec §6.1 step 4): GTT limit via ttm.pages_limit, IOMMU
# off by default, --keep-iommu, GRUB drop-in on Ubuntu, grubby on Fedora.

load helpers

setup() {
  ot_test_root
  ot_load common preflight kernel
  OT_SYSROOT="$TEST_ROOT/sys"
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

@test "cmdline check needs every token and rejects the conflicting IOMMU mode" {
  ot_cmdline_satisfied "BOOT_IMAGE=/vmlinuz ro quiet amd_iommu=off ttm.pages_limit=29360128" \
    "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
  run ! ot_cmdline_satisfied "ro quiet ttm.pages_limit=29360128" "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
  run ! ot_cmdline_satisfied "ro ttm.pages_limit=2936012 amd_iommu=off" "amd_iommu=off ttm.pages_limit=29360128" iommu=pt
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

@test "GTT size is read from the amdgpu sysfs files" {
  mkdir -p "$OT_SYSROOT/sys/class/drm/card1/device"
  echo 120259084288 >"$OT_SYSROOT/sys/class/drm/card1/device/mem_info_gtt_total"
  [ "$(ot_gtt_total_bytes)" = 120259084288 ]
}
