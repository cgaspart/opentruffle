# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: preflight checks (spec §6.1 step 1).
#
# Each ot_check_* function is pure over its inputs (strings or files under
# $OT_SYSROOT) so deploy/test/preflight.bats can exercise it with fixtures.
# A check returns 0 (pass), 1 (fail) or 2 (warn) and sets OT_CHECK_MSG.

# Minimums from the spec (strix-128 default; overridden per OT_HARDWARE below).
OT_MIN_RAM_GIB=120
OT_MIN_DISK_BYTES=$((300 * 1000 * 1000 * 1000))
OT_MIN_HOME_DISK_BYTES=$((40 * 1000 * 1000 * 1000))
OT_MAX_UMA_BYTES=$((1024 * 1024 * 1024))
OT_MIN_KERNEL=6.18.4
OT_MIN_SYSTEMD=256
OT_BAD_FIRMWARE=20251125
OT_MIN_CUDA_VRAM_MIB=23000
OT_RECOMMENDED_CUDA_VRAM_MIB=46000

ot_hardware_min_ram_gib() {
  case "${1:-strix-128}" in
    strix-64) printf '58' ;;
    cuda) printf '28' ;;
    *) printf '%s' "$OT_MIN_RAM_GIB" ;;
  esac
}

ot_hardware_min_disk_bytes() {
  case "${1:-strix-128}" in
    strix-64 | cuda) printf '%s' $((150 * 1000 * 1000 * 1000)) ;;
    *) printf '%s' "$OT_MIN_DISK_BYTES" ;;
  esac
}

OT_CHECK_MSG=''

# ---------------------------------------------------------------------------
# Distro
# ---------------------------------------------------------------------------

# ot_check_distro ID VERSION_ID
ot_check_distro() {
  local id=$1 ver=$2
  case "$id:$ver" in
    ubuntu:26.04)
      OT_CHECK_MSG="Ubuntu $ver (primary target)"
      return 0
      ;;
    ubuntu:24.04)
      # Spec §6.1 lists 24.04 HWE, but its userland cannot run the appliance:
      # systemd 255 has no user-scoped credentials (systemd-creds --uid, needed
      # for the vault key core decrypts as its own user) and Podman 4.9 has no
      # Quadlet Notify=healthy. The HWE kernel alone does not change that.
      OT_CHECK_MSG="Ubuntu 24.04 is not supported: its systemd 255 cannot seal the vault key for the opentruffle user (needs systemd >= $OT_MIN_SYSTEMD) and its Podman 4.9 lacks Quadlet health notifications (needs Podman 5); upgrade to Ubuntu 26.04 (sudo do-release-upgrade)"
      return 1
      ;;
    fedora:43 | fedora:44)
      OT_CHECK_MSG="Fedora $ver"
      return 0
      ;;
    omarchy:*)
      OT_CHECK_MSG="Omarchy${ver:+ $ver} (Arch-based)"
      return 0
      ;;
    arch:*)
      OT_CHECK_MSG="Arch Linux${ver:+ $ver}"
      return 0
      ;;
    *)
      OT_CHECK_MSG="unsupported distribution '${id:-unknown}${ver:+ $ver}'; supported: Ubuntu 26.04, Fedora 43/44, Omarchy, Arch Linux"
      return 1
      ;;
  esac
}

ot_check_arch() {
  local arch=$1
  if [[ "$arch" == x86_64 ]]; then
    OT_CHECK_MSG="architecture $arch"
    return 0
  fi
  OT_CHECK_MSG="unsupported architecture '$arch' (Strix Halo is x86_64)"
  return 1
}

# ---------------------------------------------------------------------------
# Kernel (AMD Strix Halo requirements; docs/research/strix-engines.md)
# ---------------------------------------------------------------------------

# "6.18.4-200.fc44.x86_64" -> "6.18.4"; "7.0.0-15-generic" -> "7.0.0"; "6.19" -> "6.19.0"
ot_kernel_base_version() {
  local rel=$1
  if [[ "$rel" =~ ^([0-9]+)\.([0-9]+)(\.([0-9]+))? ]]; then
    printf '%s.%s.%s' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[4]:-0}"
    return 0
  fi
  return 1
}

# Ubuntu ABI.upload from /proc/version_signature ("Ubuntu 6.17.0-19.19~24.04.2-generic 6.17.9")
# or from `uname -r` ("6.14.0-1018-oem" -> 1018.0). Prints "ABI UPLOAD".
ot_ubuntu_kernel_abi() {
  local rel=$1 sig=${2:-}
  if [[ "$sig" =~ ^Ubuntu[[:space:]][0-9]+\.[0-9]+\.[0-9]+-([0-9]+)\.([0-9]+) ]]; then
    printf '%s %s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    return 0
  fi
  if [[ "$rel" =~ ^[0-9]+\.[0-9]+\.[0-9]+-([0-9]+)- ]]; then
    printf '%s 0\n' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

# ot_check_kernel RELEASE [VERSION_SIGNATURE]
# Accepts >= 6.18.4 anywhere, Ubuntu HWE 6.17.0-19.19+ and Ubuntu OEM 6.14.0-1018+.
ot_check_kernel() {
  local rel=$1 sig=${2:-} base abi upload
  base=$(ot_kernel_base_version "$rel") || {
    OT_CHECK_MSG="cannot parse kernel release '$rel'"
    return 1
  }
  if ot_version_ge "$base" "$OT_MIN_KERNEL"; then
    OT_CHECK_MSG="kernel $rel"
    return 0
  fi
  if read -r abi upload < <(ot_ubuntu_kernel_abi "$rel" "$sig"); then
    if [[ "$base" == 6.17.0 ]] && ((abi > 19 || (abi == 19 && upload >= 19))); then
      OT_CHECK_MSG="kernel $rel (Ubuntu HWE with the KFD fixes)"
      return 0
    fi
    if [[ "$base" == 6.14.0 && "$rel" == *-oem ]] && ((abi >= 1018)); then
      OT_CHECK_MSG="kernel $rel (Ubuntu OEM with the KFD fixes)"
      return 0
    fi
  fi
  OT_CHECK_MSG="kernel $rel is too old: need >= $OT_MIN_KERNEL (or Ubuntu HWE 6.17.0-19.19+ / OEM 6.14.0-1018+)"
  return 1
}

# Find the kernel config for RELEASE under $OT_SYSROOT.
ot_kernel_config_path() {
  local rel=$1 p
  for p in "$OT_SYSROOT/boot/config-$rel" "$OT_SYSROOT/lib/modules/$rel/config" \
    "$OT_SYSROOT/usr/lib/modules/$rel/config" "$OT_SYSROOT/proc/config.gz"; do
    if [[ -r "$p" ]]; then
      printf '%s' "$p"
      return 0
    fi
  done
  return 1
}

# ot_check_kernel_config CONFIG_FILE (plain or .gz)
ot_check_kernel_config() {
  local file=$1 reader=(cat)
  if [[ -z "$file" || ! -r "$file" ]]; then
    OT_CHECK_MSG="kernel config not found; cannot verify CONFIG_HSA_AMD_SVM=y"
    return 2
  fi
  [[ "$file" == *.gz ]] && reader=(gzip -dc)
  # Avoid `grep -q` with `set -o pipefail`: closing the pipe early sends SIGPIPE
  # to `gzip -dc` on full-sized /proc/config.gz files and fails the pipeline.
  if "${reader[@]}" "$file" | grep -x 'CONFIG_HSA_AMD_SVM=y' >/dev/null; then
    OT_CHECK_MSG="CONFIG_HSA_AMD_SVM=y"
    return 0
  fi
  OT_CHECK_MSG="CONFIG_HSA_AMD_SVM is not enabled in $file (the GPU runtime needs shared virtual memory)"
  return 1
}

# ---------------------------------------------------------------------------
# Firmware (linux-firmware 20251125 broke ROCm/KFD on Strix Halo)
# ---------------------------------------------------------------------------

# Extract the YYYYMMDD upstream date from a package version
# ("20251125.git3b128b60-0ubuntu1", "1:20251111-1.fc44", "20260212").
ot_firmware_date() {
  local v=$1
  v=${v#*:}
  if [[ "$v" =~ ^([0-9]{8}) ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

# Installed version of a package, or nothing. Overridable in tests.
ot_pkg_version() {
  local name=$1
  if ot_have dpkg-query; then
    dpkg-query -W -f='${db:Status-Status} ${Version}\n' "$name" 2>/dev/null | awk '$1=="installed"{print $2}'
  elif ot_have rpm; then
    rpm -q --qf '%{VERSION}\n' "$name" 2>/dev/null | grep -v 'not installed' || true
  elif ot_have pacman; then
    pacman -Q "$name" 2>/dev/null | awk '{print $2}'
  fi
}

# Firmware packages that carry amdgpu blobs on our distros.
OT_FIRMWARE_PACKAGES=(linux-firmware linux-firmware-amdgpu linux-firmware-amd-graphics amd-gpu-firmware)

# ot_check_firmware [VERSION...]; with no args, queries the package manager.
ot_check_firmware() {
  local versions=("$@") name v d seen=()
  local -A seen_map=()
  if ((${#versions[@]} == 0)); then
    for name in "${OT_FIRMWARE_PACKAGES[@]}"; do
      v=$(ot_pkg_version "$name")
      [[ -n "$v" ]] && versions+=("$v")
    done
  fi
  if ((${#versions[@]} == 0)); then
    OT_CHECK_MSG="linux-firmware version unknown (no package found)"
    return 2
  fi
  for v in "${versions[@]}"; do
    d=$(ot_firmware_date "$v") || continue
    if [[ -z "${seen_map[$d]:-}" ]]; then
      seen_map[$d]=1
      seen+=("$d")
    fi
    if [[ "$d" == "$OT_BAD_FIRMWARE" ]]; then
      OT_CHECK_MSG="linux-firmware $v is the $OT_BAD_FIRMWARE build that breaks the GPU runtime on Strix Halo; install 20251111 or a later fixed build"
      return 1
    fi
  done
  if ((${#seen[@]} == 0)); then
    OT_CHECK_MSG="cannot parse linux-firmware version(s): ${versions[*]}"
    return 2
  fi
  OT_CHECK_MSG="linux-firmware ${seen[*]}"
  return 0
}

# ---------------------------------------------------------------------------
# Hardware
# ---------------------------------------------------------------------------

ot_cpu_model() {
  local file=${1:-$OT_SYSROOT/proc/cpuinfo}
  sed -n 's/^model name[[:space:]]*:[[:space:]]*//p' "$file" 2>/dev/null | head -n 1
}

ot_check_cpu() {
  local model=$1
  shopt -s nocasematch
  if [[ "$model" == *"Ryzen AI MAX"* ]]; then
    shopt -u nocasematch
    OT_CHECK_MSG="CPU $model"
    return 0
  fi
  shopt -u nocasematch
  OT_CHECK_MSG="CPU '${model:-unknown}' is not a Ryzen AI MAX (Strix Halo); performance and memory budgets assume one"
  return 2
}

ot_mem_total_kib() {
  local file=${1:-$OT_SYSROOT/proc/meminfo}
  awk '/^MemTotal:/ {print $2; exit}' "$file" 2>/dev/null
}

ot_check_ram() {
  local kib=$1 min_gib=${2:-$(ot_hardware_min_ram_gib "${OT_HARDWARE:-strix-128}")}
  local min_kib=$((min_gib * 1024 * 1024))
  if [[ ! "$kib" =~ ^[0-9]+$ ]]; then
    OT_CHECK_MSG="cannot read MemTotal"
    return 1
  fi
  local gib=$((kib / 1024 / 1024))
  if ((kib >= min_kib)); then
    OT_CHECK_MSG="RAM ${gib} GiB"
    return 0
  fi
  local label="128 GB Strix Halo expected"
  case "${OT_HARDWARE:-strix-128}" in
    strix-64) label="64 GB Strix Halo expected" ;;
    cuda) label=">= 32 GB system RAM recommended for Linux CUDA" ;;
  esac
  OT_CHECK_MSG="RAM ${gib} GiB is below the ${min_gib} GiB minimum ($label)"
  return 1
}

# Total NVIDIA VRAM across detected GPUs (MiB), or nothing. Overridable in tests.
ot_nvidia_vram_mib() {
  if [[ -n "${OT_TEST_NVIDIA_VRAM_MIB+x}" ]]; then
    printf '%s' "$OT_TEST_NVIDIA_VRAM_MIB"
    return 0
  fi
  if ot_have nvidia-smi; then
    nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null |
      awk '{ sum += int($1) } END { if (sum > 0) print sum }'
  fi
}

ot_check_nvidia_gpu() {
  local vram_mib=${1:-$(ot_nvidia_vram_mib)}
  if [[ ! "$vram_mib" =~ ^[0-9]+$ || "$vram_mib" -eq 0 ]]; then
    if [[ -e "$OT_SYSROOT/dev/nvidia0" ]]; then
      OT_CHECK_MSG="NVIDIA device present (/dev/nvidia0) but nvidia-smi did not report VRAM"
      return 2
    fi
    OT_CHECK_MSG="no NVIDIA GPU detected (nvidia-smi / /dev/nvidia0 missing); install the NVIDIA driver and nvidia-container-toolkit"
    return 1
  fi
  local gib=$((vram_mib / 1024))
  if ((vram_mib < OT_MIN_CUDA_VRAM_MIB)); then
    OT_CHECK_MSG="NVIDIA VRAM ${gib} GiB is below the 24 GiB minimum for the CUDA profile"
    return 1
  fi
  if ((vram_mib < OT_RECOMMENDED_CUDA_VRAM_MIB)); then
    OT_CHECK_MSG="NVIDIA VRAM ${gib} GiB (inference works with partial offload; >= 48 GiB recommended for full GPU offload and Dream)"
    return 2
  fi
  OT_CHECK_MSG="NVIDIA VRAM ${gib} GiB"
  return 0
}

# Largest amdgpu VRAM carve-out (BIOS UMA) in bytes across DRM cards, or nothing.
ot_vram_carveout_bytes() {
  local f max='' v
  for f in "$OT_SYSROOT"/sys/class/drm/card*/device/mem_info_vram_total; do
    [[ -r "$f" ]] || continue
    v=$(<"$f")
    [[ "$v" =~ ^[0-9]+$ ]] || continue
    if [[ -z "$max" ]] || ((v > max)); then max=$v; fi
  done
  printf '%s' "$max"
}

ot_check_uma() {
  local bytes=$1
  if [[ -z "$bytes" ]]; then
    OT_CHECK_MSG="no amdgpu device found (mem_info_vram_total missing); cannot check the BIOS UMA carve-out"
    return 2
  fi
  local mib=$((bytes / 1024 / 1024))
  if ((bytes > OT_MAX_UMA_BYTES)); then
    OT_CHECK_MSG="BIOS UMA carve-out is ${mib} MiB; set 'UMA frame buffer size' to the minimum (512 MB) so the GPU uses GTT"
    return 2
  fi
  OT_CHECK_MSG="BIOS UMA carve-out ${mib} MiB"
  return 0
}

# Available bytes on the filesystem holding PATH (or its nearest existing parent).
ot_avail_bytes() {
  local path
  path=$(ot_existing_ancestor "$1")
  df -Pk "$path" 2>/dev/null | awk 'NR==2 {printf "%.0f", $4 * 1024}'
}

# ot_check_disk AVAIL_BYTES MIN_BYTES LABEL
ot_check_disk() {
  local avail=$1 min=$2 label=$3
  if [[ ! "$avail" =~ ^[0-9]+$ ]]; then
    OT_CHECK_MSG="cannot determine free space for $label"
    return 2
  fi
  local gb=$((avail / 1000 / 1000 / 1000)) min_gb=$((min / 1000 / 1000 / 1000))
  if ((avail >= min)); then
    OT_CHECK_MSG="$label: ${gb} GB free"
    return 0
  fi
  OT_CHECK_MSG="$label: only ${gb} GB free, need ${min_gb} GB (models, Dream checkpoint, adapters, images)"
  return 1
}

# "systemd 258 (258.2-1.fc44)" -> 258
ot_systemd_version() {
  local line=${1:-}
  [[ -n "$line" ]] || line=$(systemctl --version 2>/dev/null | head -n 1)
  if [[ "$line" =~ ^systemd[[:space:]]+([0-9]+) ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
    return 0
  fi
  return 1
}

ot_check_systemd() {
  local v=$1
  if [[ ! "$v" =~ ^[0-9]+$ ]]; then
    OT_CHECK_MSG="systemd not found"
    return 1
  fi
  if ((v >= OT_MIN_SYSTEMD)); then
    OT_CHECK_MSG="systemd $v"
    return 0
  fi
  OT_CHECK_MSG="systemd $v is too old: need >= $OT_MIN_SYSTEMD (user-scoped systemd-creds for the vault)"
  return 1
}

# ---------------------------------------------------------------------------
# Aggregate
# ---------------------------------------------------------------------------

OT_PREFLIGHT_FAILS=0
OT_PREFLIGHT_WARNS=0

# Run a check and report it. Usage: ot__report "label" ot_check_x args...
ot__report() {
  local label=$1 rc=0
  shift
  OT_CHECK_MSG=''
  "$@" || rc=$?
  case $rc in
    0) ot_ok "$label: $OT_CHECK_MSG" ;;
    2)
      ot_warn "$label: $OT_CHECK_MSG"
      OT_PREFLIGHT_WARNS=$((OT_PREFLIGHT_WARNS + 1))
      ;;
    *)
      ot_err "$label: $OT_CHECK_MSG"
      OT_PREFLIGHT_FAILS=$((OT_PREFLIGHT_FAILS + 1))
      ;;
  esac
  return 0
}

ot_uname_r() { if [[ -n "${OT_TEST_UNAME_R:-}" ]]; then printf '%s' "$OT_TEST_UNAME_R"; else uname -r; fi; }
ot_uname_m() { if [[ -n "${OT_TEST_UNAME_M:-}" ]]; then printf '%s' "$OT_TEST_UNAME_M"; else uname -m; fi; }

# Run every preflight check. Returns 1 when a check failed (unless --force or
# --dry-run, which report failures as "would fail").
ot_preflight() {
  OT_PREFLIGHT_FAILS=0
  OT_PREFLIGHT_WARNS=0
  local rel sig='' hw=${OT_HARDWARE:-strix-128} min_disk
  rel=$(ot_uname_r)
  [[ -r "$OT_SYSROOT/proc/version_signature" ]] && sig=$(<"$OT_SYSROOT/proc/version_signature")
  min_disk=$(ot_hardware_min_disk_bytes "$hw")

  ot_parse_os_release || true
  ot__report "distribution" ot_check_distro "$OT_OS_ID" "$OT_OS_VERSION_ID"
  ot__report "architecture" ot_check_arch "$(ot_uname_m)"
  if [[ "$hw" == cuda ]]; then
    ot__report "gpu (cuda)" ot_check_nvidia_gpu
    ot__report "memory" ot_check_ram "$(ot_mem_total_kib)"
  else
    ot__report "cpu" ot_check_cpu "$(ot_cpu_model)"
    ot__report "memory" ot_check_ram "$(ot_mem_total_kib)"
    ot__report "kernel" ot_check_kernel "$rel" "$sig"
    ot__report "kernel config" ot_check_kernel_config "$(ot_kernel_config_path "$rel" || true)"
    ot__report "firmware" ot_check_firmware
    ot__report "bios" ot_check_uma "$(ot_vram_carveout_bytes)"
  fi
  ot__report "disk" ot_check_disk "$(ot_avail_bytes "$OT_DATA")" "$min_disk" "$OT_DATA"
  ot__report "disk" ot_check_disk "$(ot_avail_bytes "$OT_HOME")" "$OT_MIN_HOME_DISK_BYTES" "$OT_HOME (container images)"
  ot__report "systemd" ot_check_systemd "$(ot_systemd_version || true)"

  if ((OT_PREFLIGHT_FAILS > 0)); then
    if ot_is_dry_run; then
      ot_warn "preflight: $OT_PREFLIGHT_FAILS check(s) would fail a real install (continuing because of --dry-run)"
      return 0
    fi
    if [[ "${OT_FORCE:-0}" == 1 ]]; then
      ot_warn "preflight: $OT_PREFLIGHT_FAILS check(s) failed; continuing because of --force (unsupported)"
      return 0
    fi
    ot_err "preflight: $OT_PREFLIGHT_FAILS check(s) failed; fix them or rerun with --force (unsupported)"
    return 1
  fi
  ot_ok "preflight passed ($OT_PREFLIGHT_WARNS warning(s))"
  return 0
}
