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
  for d in db blobs/sha256 models adapters dream evals cache/slots apps tools skills browser-profiles vault backups engines updates; do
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

@test "package lists cover the spec §6.1 step 2 packages on both distros" {
  for pm in apt dnf; do
    run ot_packages_list "$pm"
    for p in podman passt nftables curl jq zstd minisign mesa-vulkan-drivers openssl; do
      [[ " ${lines[*]} " == *" $p "* ]]
    done
  done
  [[ " $(ot_packages_list apt | tr '\n' ' ') " == *" avahi-daemon "* ]]
  [[ " $(ot_packages_list dnf | tr '\n' ' ') " == *" avahi "* ]]
  run ot_packages_list pacman
  [ "$status" -eq 1 ]
}

@test "tailscale apt source uses the distro codename and the signed-by keyring" {
  run ot_tailscale_apt_list resolute
  [ "$output" = "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/ubuntu resolute main" ]
}
