#!/usr/bin/env bash
# Deploy test runner (spec §8.2 chunk 15).
#
#   deploy/test/run.sh lint            shellcheck every installer script
#   deploy/test/run.sh bats [DISTRO]   bats suite inside ubuntu:26.04, fedora:44 and/or archlinux containers
#   deploy/test/run.sh dry-run [DISTRO] full `install.sh --dry-run` on stock distro images
#   deploy/test/run.sh flags           engine flags / toml vs. packages/shared (vitest)
#   deploy/test/run.sh all             everything above
#
# DISTRO is ubuntu, fedora, arch or all (default). The dry-run uses --platform
# linux/amd64 because Strix Halo is x86_64 and preflight looks at the CPU. The
# bats suite is architecture independent and runs on the host's native
# platform: user-mode x86 emulation (qemu, Rosetta) lacks openat2, which GNU
# tar 1.35 needs to extract. Override with OT_TEST_BATS_PLATFORM. Set
# OT_TEST_NATIVE=1 to run bats on the host instead (Linux with bats, GNU
# coreutils, minisign, jq, openssl).

set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
if [[ -n "${CONTAINER_ENGINE:-}" ]]; then
  engine=$CONTAINER_ENGINE
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  engine=docker
elif command -v podman >/dev/null 2>&1; then
  engine=podman
else
  engine=docker
fi
platform=${OT_TEST_PLATFORM:-linux/amd64}
bats_platform=()
if [[ -n "${OT_TEST_BATS_PLATFORM:-}" ]]; then
  bats_platform=(--platform "$OT_TEST_BATS_PLATFORM")
fi

image_for() {
  case "$1" in
    ubuntu) echo docker.io/library/ubuntu:26.04 ;;
    fedora) echo docker.io/library/fedora:44 ;;
    arch) echo docker.io/library/archlinux:latest ;;
    *)
      echo "unknown distro '$1'" >&2
      exit 2
      ;;
  esac
}

distros() {
  case "${1:-all}" in
    all) echo ubuntu fedora arch ;;
    *) echo "$1" ;;
  esac
}

scripts() {
  printf '%s\n' "$repo/install.sh" "$repo/scripts/assemble-release.sh" \
    "$repo/deploy/install.sh" "$repo"/deploy/lib/*.sh "$repo/deploy/test/run.sh" "$repo/deploy/test/hw.sh" \
    "$repo/deploy/test/dry-run.sh"
}

cmd_lint() {
  local files=() sh_files=()
  mapfile -t files < <(scripts)
  # POSIX sh scripts that run inside the engine images.
  sh_files=("$repo"/deploy/engines/*.sh)
  if command -v shellcheck >/dev/null; then
    (cd "$repo" && shellcheck -x -P SCRIPTDIR -s bash "${files[@]/#$repo\//}")
    (cd "$repo" && shellcheck -s sh "${sh_files[@]/#$repo\//}")
    (cd "$repo/deploy/test" && shellcheck -s bash -e SC2030,SC2031,SC2034,SC2154,SC2317,SC1091,SC2016,SC2089,SC2090,SC2329 ./*.bats helpers.bash)
  else
    "$engine" run --rm -v "$repo:/src:ro" -w /src docker.io/koalaman/shellcheck:v0.11.0 \
      -x -P SCRIPTDIR -s bash "${files[@]/#$repo\//}"
    "$engine" run --rm -v "$repo:/src:ro" -w /src docker.io/koalaman/shellcheck:v0.11.0 \
      -s sh "${sh_files[@]/#$repo\//}"
    local bats_files=("$repo"/deploy/test/*.bats "$repo/deploy/test/helpers.bash")
    "$engine" run --rm -v "$repo:/src:ro" -w /src/deploy/test docker.io/koalaman/shellcheck:v0.11.0 \
      -s bash -e SC2030,SC2031,SC2034,SC2154,SC2317,SC1091,SC2016,SC2089,SC2090,SC2329 "${bats_files[@]/#$repo\/deploy\/test\//}"
  fi
  echo "shellcheck: clean"
}

test_image() {
  local distro=$1 tag="localhost/opentruffle-deploy-test:$1"
  "$engine" build -q ${bats_platform[@]+"${bats_platform[@]}"} --build-arg "BASE=$(image_for "$distro")" \
    -t "$tag" -f "$here/Containerfile.test" "$here" >/dev/null
  echo "$tag"
}

cmd_bats() {
  if [[ "${OT_TEST_NATIVE:-0}" == 1 ]]; then
    bats "$here"
    return
  fi
  local d tag
  for d in $(distros "${1:-all}"); do
    echo "== bats on $d"
    tag=$(test_image "$d")
    "$engine" run --rm ${bats_platform[@]+"${bats_platform[@]}"} --cap-add NET_ADMIN -e OT_TEST_SYSTEM=1 \
      -v "$repo:/src:ro" "$tag" bats --print-output-on-failure /src/deploy/test
  done
}

cmd_dry_run() {
  local d
  for d in $(distros "${1:-all}"); do
    echo "== install.sh --dry-run on stock $d"
    "$engine" run --rm --platform "$platform" -v "$repo:/src:ro" "$(image_for "$d")" \
      bash /src/deploy/test/dry-run.sh "$d"
  done
}

cmd_flags() {
  local pnpm_bin=pnpm
  if ! command -v pnpm >/dev/null 2>&1 || ! pnpm --version >/dev/null 2>&1; then
    if command -v mise >/dev/null 2>&1; then
      pnpm_bin=$(mise x pnpm@10.34.9 -- which pnpm 2>/dev/null || echo pnpm)
    fi
  fi
  (cd "$repo" && PATH="$(dirname "$pnpm_bin"):$PATH" "$pnpm_bin" exec vitest run --config deploy/test/vitest.config.ts)
}

case "${1:-all}" in
  lint) cmd_lint ;;
  bats) cmd_bats "${2:-all}" ;;
  dry-run) cmd_dry_run "${2:-all}" ;;
  flags) cmd_flags ;;
  all)
    cmd_lint
    cmd_flags
    cmd_bats all
    cmd_dry_run all
    ;;
  *)
    echo "usage: $0 lint|bats [distro]|dry-run [distro]|flags|all" >&2
    exit 2
    ;;
esac
