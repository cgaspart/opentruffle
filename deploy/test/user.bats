#!/usr/bin/env bats
# Service user: subordinate id ranges, directory layout, package lists.

load helpers

setup() {
  ot_test_root
  ot_load common user packages
}

@test "subid range: empty file starts at the first aligned block above 100000" {
  : >"$TEST_ROOT/subuid"
  [ "$(ot_next_subid_range "$TEST_ROOT/subuid")" = "131072 65536" ]
  [ "$(ot_next_subid_range "$TEST_ROOT/missing")" = "131072 65536" ]
}

@test "subid range: allocated after the highest existing range" {
  printf 'ubuntu:100000:65536\nalice:165536:65536\n' >"$TEST_ROOT/subuid"
  [ "$(ot_next_subid_range "$TEST_ROOT/subuid")" = "262144 65536" ]
  printf 'bob:524288:65536\nmalformed line\ncarol:100000:65536\n' >"$TEST_ROOT/subuid"
  [ "$(ot_next_subid_range "$TEST_ROOT/subuid")" = "589824 65536" ]
}

@test "subid presence check matches the user name exactly" {
  OT_USER=opentruffle
  printf 'opentruffle2:100000:65536\n' >"$TEST_ROOT/subuid"
  run ! ot_has_subids "$TEST_ROOT/subuid"
  printf 'opentruffle:200000:65536\n' >>"$TEST_ROOT/subuid"
  ot_has_subids "$TEST_ROOT/subuid"
}

@test "ot_dirs_ensure creates the §2.3 layout with private permissions" {
  ot_dirs_ensure
  for d in db blobs/sha256 models models/custom adapters dream evals cache/slots apps tools skills workspace browser-profiles server-task-backups vault backups engines updates; do
    [ -d "$OT_DATA/$d" ]
  done
  [ "$(stat -c %a "$OT_DATA")" = 700 ]
  [ "$(stat -c %a "$OT_ETC")" = 750 ]
  [ -d "$OT_HOME/.config/containers/systemd" ]
  [ -d "$OT_HOME/.config/systemd/user" ]
  [ -d "$OT_HOME/.config/opentruffle/engines" ]
}

@test "ot_dirs_ensure is idempotent" {
  ot_dirs_ensure
  run ot_dirs_ensure
  [ "$status" -eq 0 ]
}

@test "package lists cover the spec §6.1 step 2 packages on all supported distros" {
  for pm in apt dnf pacman; do
    run ot_packages_list "$pm"
    [ "$status" -eq 0 ]
    for p in podman passt nftables curl jq zstd minisign openssl; do
      [[ " ${lines[*]} " == *" $p "* ]]
    done
  done
  [[ " $(ot_packages_list apt | tr '\n' ' ') " == *" avahi-daemon "* ]]
  [[ " $(ot_packages_list dnf | tr '\n' ' ') " == *" avahi "* ]]
  [[ " $(ot_packages_list pacman | tr '\n' ' ') " == *" vulkan-radeon "* ]]
  [[ " $(ot_packages_list pacman | tr '\n' ' ') " == *" nss-mdns "* ]]
  run ot_packages_list apk
  [ "$status" -eq 1 ]
}

@test "pacman install uses omarchy-pkg-add on Omarchy and never runs pacman -Syu" {
  OT_PKG=pacman
  OT_TAILSCALE_VERSION=1.106.4
  ot_stub omarchy-pkg-add pacman
  ot_tailscale_installed_version() { return 1; }
  ot_packages_install
  grep -q '^omarchy-pkg-add podman passt ' "$STUB_LOG"
  grep -qx 'omarchy-pkg-add tailscale' "$STUB_LOG"
  run ! grep -q '^pacman ' "$STUB_LOG"

  # Without omarchy-pkg-add (plain Arch), falls back to pacman -S --noconfirm --needed.
  rm -f "$STUB_DIR/omarchy-pkg-add"
  ot_have() { [[ "$1" != omarchy-pkg-add ]] && command -v "$1" >/dev/null 2>&1; }
  : >"$STUB_LOG"
  ot_packages_install
  grep -q '^pacman -S --noconfirm --needed -- podman passt ' "$STUB_LOG"
  grep -qx 'pacman -S --noconfirm --needed -- tailscale' "$STUB_LOG"
  run ! grep -q -- '-Syu' "$STUB_LOG"
}

@test "tailscale apt source uses the distro codename and the signed-by keyring" {
  run ot_tailscale_apt_list resolute
  [ "$output" = "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu resolute main" ]
}

@test "the install state written before the user step survives it (real service user)" {
  ot_test_service_user
  # Before the user step $OT_DATA is root's, and so is the state file.
  ot_state_set opt_keep_iommu 1
  ot_state_set preflight "done"
  ot_state_set packages "done"
  [ "$(stat -c '%U %a' "$OT_STATE_FILE")" = "root 600" ]
  ot_dirs_ensure
  [ "$(stat -c '%U %a' "$OT_DATA")" = "ottest 700" ]
  [ "$(stat -c '%U %a' "$OT_STATE_FILE")" = "ottest 600" ]
  # Read and written as the user from now on; nothing recorded is lost.
  [ "$(ot_state_get opt_keep_iommu)" = 1 ]
  ot_state_set user "done"
  [ "$(sort "$OT_STATE_FILE" | tr '\n' ' ')" = "opt_keep_iommu=1 packages=done preflight=done user=done " ]
  # The run after the reboot still knows --keep-iommu.
  ot_load steps
  OT_KEEP_IOMMU=0 OT_KEEP_IOMMU_SET=0
  ot_options_resolve 1
  [ "$OT_KEEP_IOMMU" = 1 ]
}

@test "a root-owned state file in an already handed-over data dir is handed over too" {
  ot_test_service_user
  ot_dirs_ensure
  printf 'preflight=done\nmodels=done\n' >"$OT_STATE_FILE"
  chown root:root "$OT_STATE_FILE"
  chmod 0600 "$OT_STATE_FILE"
  ot_dirs_ensure
  [ "$(stat -c %U "$OT_STATE_FILE")" = ottest ]
  [ "$(ot_state_get models)" = "done" ]
}

@test "an unreadable state file fails loudly and is never rewritten from nothing" {
  ot_test_service_user
  ot_dirs_ensure
  printf 'preflight=done\nmodels=done\n' >"$OT_STATE_FILE"
  chown root:root "$OT_STATE_FILE"
  chmod 0600 "$OT_STATE_FILE"
  run ot_state_set user "done"
  [ "$status" -eq 1 ]
  [[ "$output" == *"cannot read the install state"* ]]
  run ot_state_get models
  [ "$status" -eq 1 ]
  [ "$(cat "$OT_STATE_FILE")" = "$(printf 'preflight=done\nmodels=done')" ]
}

@test "a state file with other hard links is not handed over" {
  ot_test_service_user
  ot_state_set preflight "done"
  ln "$OT_STATE_FILE" "$BATS_TEST_TMPDIR/other-link"
  run ot_dirs_ensure
  [ "$status" -eq 1 ]
  [[ "$output" == *"other hard links"* ]]
  [ "$(stat -c %U "$OT_STATE_FILE")" = root ]
}
