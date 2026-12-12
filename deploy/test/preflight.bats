#!/usr/bin/env bats
# Preflight parsing (spec §6.1 step 1): distro, kernel, kernel config,
# firmware, CPU, RAM, BIOS UMA carve-out, disk and systemd.

load helpers

setup() {
  ot_test_root
  ot_load common preflight
}

# --- distro ---------------------------------------------------------------

@test "os-release: Ubuntu 26.04 is parsed and supported" {
  ot_parse_os_release "$FIXTURES/os-release/ubuntu-26.04"
  [ "$OT_OS_ID" = ubuntu ]
  [ "$OT_OS_VERSION_ID" = 26.04 ]
  [ "$OT_OS_CODENAME" = resolute ]
  [ "$OT_PKG" = apt ]
  ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  [[ "$OT_CHECK_MSG" == *"primary target"* ]]
}

@test "os-release: Fedora 44 and 43 are supported, 42 is not" {
  ot_parse_os_release "$FIXTURES/os-release/fedora-44"
  [ "$OT_PKG" = dnf ]
  ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  ot_parse_os_release "$FIXTURES/os-release/fedora-43"
  ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  ot_parse_os_release "$FIXTURES/os-release/fedora-42"
  run ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  [ "$status" -eq 1 ]
}

@test "os-release: Ubuntu 24.04 is rejected (systemd 255, Podman 4.9) with the upgrade path" {
  ot_parse_os_release "$FIXTURES/os-release/ubuntu-24.04"
  run ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  [ "$status" -eq 1 ]
  ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID" || true
  [[ "$OT_CHECK_MSG" == *"systemd 255"* ]]
  [[ "$OT_CHECK_MSG" == *"systemd >= $OT_MIN_SYSTEMD"* ]]
  [[ "$OT_CHECK_MSG" == *"Ubuntu 26.04"* ]]
}

@test "os-release: Omarchy and Arch Linux are parsed and supported" {
  ot_parse_os_release "$FIXTURES/os-release/omarchy-4.6.1"
  [ "$OT_OS_ID" = omarchy ]
  [ "$OT_OS_ID_LIKE" = arch ]
  [ "$OT_OS_VERSION_ID" = 4.6.1 ]
  [ "$OT_PKG" = pacman ]
  ot_is_omarchy
  ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  [[ "$OT_CHECK_MSG" == *"Omarchy 4.6.1"* ]]

  ot_parse_os_release "$FIXTURES/os-release/arch"
  [ "$OT_OS_ID" = arch ]
  [ "$OT_PKG" = pacman ]
  run ! ot_is_omarchy
  ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  [[ "$OT_CHECK_MSG" == *"Arch Linux"* ]]
}

@test "os-release: single-quoted values parse and Debian is rejected" {
  ot_parse_os_release "$FIXTURES/os-release/debian-13"
  [ "$OT_OS_ID" = debian ]
  [ "$OT_OS_VERSION_ID" = 13 ]
  [ "$OT_OS_PRETTY" = "Debian GNU/Linux 13 (trixie)" ]
  run ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  [ "$status" -eq 1 ]
  [[ "$output" == "" ]]
}

@test "architecture: only x86_64" {
  ot_check_arch x86_64
  run ot_check_arch aarch64
  [ "$status" -eq 1 ]
}

# --- kernel ----------------------------------------------------------------

@test "kernel base version parsing" {
  [ "$(ot_kernel_base_version 6.18.4-200.fc44.x86_64)" = 6.18.4 ]
  [ "$(ot_kernel_base_version 7.0.0-15-generic)" = 7.0.0 ]
  [ "$(ot_kernel_base_version 6.19)" = 6.19.0 ]
  [ "$(ot_kernel_base_version 6.17.0-19-generic)" = 6.17.0 ]
  run ot_kernel_base_version garbage
  [ "$status" -eq 1 ]
}

@test "kernel >= 6.18.4 passes on any distro" {
  ot_check_kernel 6.18.4-200.fc44.x86_64
  ot_check_kernel 6.18.10-200.fc43.x86_64
  ot_check_kernel 7.0.0-15-generic
  ot_check_kernel 7.4.1-arch1-1
}

@test "kernel < 6.18.4 fails" {
  run ot_check_kernel 6.18.3-200.fc43.x86_64
  [ "$status" -eq 1 ]
  run ot_check_kernel 6.12.76-linuxkit
  [ "$status" -eq 1 ]
  run ot_check_kernel 5.15.0-100-generic
  [ "$status" -eq 1 ]
  run ot_check_kernel not-a-kernel
  [ "$status" -eq 1 ]
}

@test "Ubuntu HWE 6.17.0-19.19 or later passes using /proc/version_signature" {
  ot_check_kernel 6.17.0-19-generic "Ubuntu 6.17.0-19.19~24.04.2-generic 6.17.9"
  [[ "$OT_CHECK_MSG" == *HWE* ]]
  ot_check_kernel 6.17.0-19-generic "Ubuntu 6.17.0-19.20~24.04.1-generic 6.17.9"
  ot_check_kernel 6.17.0-22-generic "Ubuntu 6.17.0-22.22~24.04.1-generic 6.17.12"
}

@test "Ubuntu HWE before 6.17.0-19.19 fails" {
  run ot_check_kernel 6.17.0-19-generic "Ubuntu 6.17.0-19.18~24.04.1-generic 6.17.9"
  [ "$status" -eq 1 ]
  run ot_check_kernel 6.17.0-18-generic "Ubuntu 6.17.0-18.18~24.04.1-generic 6.17.8"
  [ "$status" -eq 1 ]
  # Without a signature the upload number is unknown, so 6.17.0-19 alone is not enough.
  run ot_check_kernel 6.17.0-19-generic
  [ "$status" -eq 1 ]
  ot_check_kernel 6.17.0-20-generic
}

@test "Ubuntu OEM 6.14.0-1018 or later passes, generic 6.14 does not" {
  ot_check_kernel 6.14.0-1018-oem
  [[ "$OT_CHECK_MSG" == *OEM* ]]
  ot_check_kernel 6.14.0-1021-oem
  run ot_check_kernel 6.14.0-1017-oem
  [ "$status" -eq 1 ]
  run ot_check_kernel 6.14.0-1018-generic
  [ "$status" -eq 1 ]
}

@test "kernel config: CONFIG_HSA_AMD_SVM=y passes" {
  ot_check_kernel_config "$FIXTURES/kernel-config-svm"
  [ "$OT_CHECK_MSG" = "CONFIG_HSA_AMD_SVM=y" ]
}

@test "kernel config: SVM not set fails (similar option names do not match)" {
  run ot_check_kernel_config "$FIXTURES/kernel-config-no-svm"
  [ "$status" -eq 1 ]
}

@test "kernel config: gzip-compressed /proc/config.gz is read even when large under pipefail" {
  {
    echo "CONFIG_HSA_AMD_SVM=y"
    # Pad well past pipe buffer (64 KiB) so grep -q would SIGPIPE gzip -dc under pipefail.
    awk 'BEGIN { for (i = 0; i < 6000; i++) printf "CONFIG_DUMMY_OPTION_%05d=y\n", i }'
  } | gzip -c >"$BATS_TEST_TMPDIR/config.gz"
  run bash -c 'set -euo pipefail; source "$1/lib/common.sh"; source "$1/lib/preflight.sh"; ot_check_kernel_config "$2"' \
    _ "$DEPLOY_DIR" "$BATS_TEST_TMPDIR/config.gz"
  [ "$status" -eq 0 ]
}

@test "kernel config: missing file is a warning, not a failure" {
  run ot_check_kernel_config ""
  [ "$status" -eq 2 ]
  run ot_check_kernel_config "$BATS_TEST_TMPDIR/nope"
  [ "$status" -eq 2 ]
}

@test "kernel config path lookup prefers /boot, then /lib/modules" {
  OT_SYSROOT="$TEST_ROOT/sys1"
  mkdir -p "$OT_SYSROOT/boot" "$OT_SYSROOT/lib/modules/7.0.0-1/"
  touch "$OT_SYSROOT/lib/modules/7.0.0-1/config"
  [ "$(ot_kernel_config_path 7.0.0-1)" = "$OT_SYSROOT/lib/modules/7.0.0-1/config" ]
  touch "$OT_SYSROOT/boot/config-7.0.0-1"
  [ "$(ot_kernel_config_path 7.0.0-1)" = "$OT_SYSROOT/boot/config-7.0.0-1" ]
  run ot_kernel_config_path 9.9.9
  [ "$status" -eq 1 ]
}

# --- firmware --------------------------------------------------------------

@test "firmware date parsing across Ubuntu and Fedora version strings" {
  [ "$(ot_firmware_date 20251125.git3b128b60-0ubuntu1)" = 20251125 ]
  [ "$(ot_firmware_date 1:20251111-1.fc44)" = 20251111 ]
  [ "$(ot_firmware_date 20260212)" = 20260212 ]
  run ot_firmware_date 1.2.3
  [ "$status" -eq 1 ]
}

@test "firmware 20251125 is refused" {
  run ot_check_firmware 20251125.git3b128b60-0ubuntu1
  [ "$status" -eq 1 ]
  [[ "$output" == "" ]]
  ot_check_firmware 20251125 || true
  [[ "$OT_CHECK_MSG" == *"20251125"*"breaks"* ]]
}

@test "firmware with an epoch and the bad date is refused" {
  run ot_check_firmware 1:20251125-1.fc44
  [ "$status" -eq 1 ]
}

@test "firmware before or after the bad build passes" {
  ot_check_firmware 20251111.git1-0ubuntu1
  ot_check_firmware 20260108
  [ "$OT_CHECK_MSG" = "linux-firmware 20260108" ]
}

@test "firmware: one bad package among several fails" {
  run ot_check_firmware 20260108 20251125
  [ "$status" -eq 1 ]
}

@test "firmware: queried from the package manager (including Arch linux-firmware-amdgpu), unknown is a warning" {
  ot_pkg_version() {
    case "$1" in
      linux-firmware) echo 20261124-1 ;;
      linux-firmware-amdgpu) echo 20261124-1 ;;
    esac
  }
  ot_check_firmware
  [ "$OT_CHECK_MSG" = "linux-firmware 20261124" ]

  ot_pkg_version() {
    case "$1" in
      linux-firmware) echo 20260108.git9-0ubuntu1 ;;
      amd-gpu-firmware) echo 20251125 ;;
    esac
  }
  run ot_check_firmware
  [ "$status" -eq 1 ]
  ot_pkg_version() { :; }
  run ot_check_firmware
  [ "$status" -eq 2 ]
}

# --- hardware --------------------------------------------------------------

@test "cpu: Ryzen AI MAX matches case-insensitively, others warn" {
  model=$(ot_cpu_model "$FIXTURES/cpuinfo-strix-halo")
  [ "$model" = "AMD RYZEN AI MAX+ 395 w/ Radeon 8060S" ]
  ot_check_cpu "$model"
  run ot_check_cpu "$(ot_cpu_model "$FIXTURES/cpuinfo-intel")"
  [ "$status" -eq 2 ]
  run ot_check_cpu ""
  [ "$status" -eq 2 ]
}

@test "ram: 128 GB passes, 64 GB fails, garbage fails" {
  ot_check_ram "$(ot_mem_total_kib "$FIXTURES/meminfo-128g")"
  [ "$OT_CHECK_MSG" = "RAM 125 GiB" ]
  run ot_check_ram "$(ot_mem_total_kib "$FIXTURES/meminfo-64g")"
  [ "$status" -eq 1 ]
  run ot_check_ram ""
  [ "$status" -eq 1 ]
}

@test "bios: UMA carve-out at 512 MiB passes, above 1 GiB warns" {
  OT_SYSROOT="$TEST_ROOT/sys"
  mkdir -p "$OT_SYSROOT/sys/class/drm/card0/device" "$OT_SYSROOT/sys/class/drm/card1/device"
  echo 536870912 >"$OT_SYSROOT/sys/class/drm/card1/device/mem_info_vram_total"
  [ "$(ot_vram_carveout_bytes)" = 536870912 ]
  ot_check_uma "$(ot_vram_carveout_bytes)"
  [ "$OT_CHECK_MSG" = "BIOS UMA carve-out 512 MiB" ]
  echo 68719476736 >"$OT_SYSROOT/sys/class/drm/card0/device/mem_info_vram_total"
  [ "$(ot_vram_carveout_bytes)" = 68719476736 ]
  run ot_check_uma "$(ot_vram_carveout_bytes)"
  [ "$status" -eq 2 ]
}

@test "bios: no amdgpu device is a warning" {
  OT_SYSROOT="$TEST_ROOT/empty"
  [ -z "$(ot_vram_carveout_bytes)" ]
  run ot_check_uma ""
  [ "$status" -eq 2 ]
}

@test "disk: 300 GB threshold" {
  ot_check_disk 400000000000 "$OT_MIN_DISK_BYTES" /var/lib/opentruffle
  run ot_check_disk 299999999999 "$OT_MIN_DISK_BYTES" /var/lib/opentruffle
  [ "$status" -eq 1 ]
  run ot_check_disk "" "$OT_MIN_DISK_BYTES" x
  [ "$status" -eq 2 ]
}

@test "disk: free space of a directory that does not exist yet comes from its parent" {
  bytes=$(ot_avail_bytes "$TEST_ROOT/does/not/exist")
  [[ "$bytes" =~ ^[0-9]+$ ]]
  [ "$bytes" -gt 0 ]
}

@test "systemd: version parsing and the 256 minimum" {
  [ "$(ot_systemd_version 'systemd 258 (258.2-1.fc44)')" = 258 ]
  ot_check_systemd 258
  run ot_check_systemd 255
  [ "$status" -eq 1 ]
  run ot_check_systemd ""
  [ "$status" -eq 1 ]
}

# --- aggregate -------------------------------------------------------------

strix_sysroot() {
  OT_SYSROOT="$TEST_ROOT/strix"
  mkdir -p "$OT_SYSROOT/etc" "$OT_SYSROOT/proc" "$OT_SYSROOT/boot" "$OT_SYSROOT/sys/class/drm/card1/device"
  cp "$FIXTURES/os-release/ubuntu-26.04" "$OT_SYSROOT/etc/os-release"
  cp "$FIXTURES/cpuinfo-strix-halo" "$OT_SYSROOT/proc/cpuinfo"
  cp "$FIXTURES/meminfo-128g" "$OT_SYSROOT/proc/meminfo"
  cp "$FIXTURES/kernel-config-svm" "$OT_SYSROOT/boot/config-7.0.0-15-generic"
  echo 536870912 >"$OT_SYSROOT/sys/class/drm/card1/device/mem_info_vram_total"
  export OT_TEST_UNAME_R=7.0.0-15-generic OT_TEST_UNAME_M=x86_64
  ot_pkg_version() { [ "$1" = linux-firmware ] && echo 20260108.git1-0ubuntu1; return 0; }
  ot_avail_bytes() { echo 1000000000000; }
  ot_systemd_version() { echo "${OT_TEST_SYSTEMD:-259}"; }
}

@test "preflight passes on a Strix Halo box" {
  strix_sysroot
  run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"preflight passed (0 warning(s))"* ]]
  [[ "$output" != *error:* ]]
}

@test "preflight fails on too little RAM and reports every failure" {
  strix_sysroot
  cp "$FIXTURES/meminfo-64g" "$OT_SYSROOT/proc/meminfo"
  cp "$FIXTURES/kernel-config-no-svm" "$OT_SYSROOT/boot/config-7.0.0-15-generic"
  run ot_preflight
  [ "$status" -eq 1 ]
  [[ "$output" == *"memory: RAM 62 GiB is below"* ]]
  [[ "$output" == *"kernel config: CONFIG_HSA_AMD_SVM is not enabled"* ]]
  [[ "$output" == *"2 check(s) failed"* ]]
}

@test "preflight failures become warnings with --force or --dry-run" {
  strix_sysroot
  cp "$FIXTURES/meminfo-64g" "$OT_SYSROOT/proc/meminfo"
  OT_FORCE=1 run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"continuing because of --force"* ]]
  OT_DRY_RUN=1 run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"would fail a real install"* ]]
}

@test "preflight refuses the broken firmware even on good hardware" {
  strix_sysroot
  ot_pkg_version() { [ "$1" = linux-firmware ] && echo 20251125.git3b128b60-0ubuntu1; return 0; }
  run ot_preflight
  [ "$status" -eq 1 ]
  [[ "$output" == *"firmware: linux-firmware 20251125"* ]]
}

@test "preflight passes on an Omarchy Strix Halo box with /proc/config.gz" {
  strix_sysroot
  cp "$FIXTURES/os-release/omarchy-4.6.1" "$OT_SYSROOT/etc/os-release"
  rm -f "$OT_SYSROOT/boot/config-7.0.0-15-generic"
  gzip -c "$FIXTURES/kernel-config-svm" >"$OT_SYSROOT/proc/config.gz"
  export OT_TEST_UNAME_R=7.3.6-17-omarchy OT_TEST_SYSTEMD=262
  ot_pkg_version() { [ "$1" = linux-firmware-amdgpu ] && echo 20261124-1; return 0; }
  run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"Omarchy 4.6.1"* ]]
  [[ "$output" == *"CONFIG_HSA_AMD_SVM=y"* ]]
  [[ "$output" == *"linux-firmware 20261124"* ]]
  [[ "$output" == *"preflight passed (0 warning(s))"* ]]
}

@test "preflight uses /proc/version_signature for Ubuntu HWE kernels" {
  strix_sysroot
  export OT_TEST_UNAME_R=6.17.0-19-generic
  cp "$FIXTURES/kernel-config-svm" "$OT_SYSROOT/boot/config-6.17.0-19-generic"
  echo "Ubuntu 6.17.0-19.19~24.04.2-generic 6.17.9" >"$OT_SYSROOT/proc/version_signature"
  run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"Ubuntu HWE"* ]]
}

@test "preflight: strix-64 hardware profile accepts 64 GB Strix Halo" {
  strix_sysroot
  cp "$FIXTURES/meminfo-64g" "$OT_SYSROOT/proc/meminfo"
  OT_HARDWARE=strix-64 run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"RAM 62 GiB"* ]]
  [[ "$output" == *"preflight passed (0 warning(s))"* ]]
}

@test "preflight: cuda hardware profile checks NVIDIA VRAM and skips AMD-only checks" {
  strix_sysroot
  cp "$FIXTURES/meminfo-64g" "$OT_SYSROOT/proc/meminfo"
  rm -f "$OT_SYSROOT/boot/config-7.0.0-15-generic"
  OT_HARDWARE=cuda OT_TEST_NVIDIA_VRAM_MIB=49152 run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"gpu (cuda): NVIDIA VRAM 48 GiB"* ]]
  [[ "$output" != *"CONFIG_HSA_AMD_SVM"* ]]

  OT_HARDWARE=cuda OT_TEST_NVIDIA_VRAM_MIB=24576 run ot_preflight
  [ "$status" -eq 0 ]
  [[ "$output" == *"partial offload"* ]]

  OT_HARDWARE=cuda OT_TEST_NVIDIA_VRAM_MIB=12288 run ot_preflight
  [ "$status" -eq 1 ]
  [[ "$output" == *"below the 24 GiB minimum"* ]]
}
