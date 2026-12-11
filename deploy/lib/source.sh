# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: building and installing directly from a local git
# checkout (--from-source), for early adopters and Omarchy/Strix Halo users
# before an official signed GitHub release is published.

: "${OT_FROM_SOURCE:=0}"
: "${OT_FROM_SOURCE_SET:=0}"
: "${OT_SOURCE_DIR:=}"
: "${OT_BUILD_IMAGES:=0}"

# Resolve the source checkout directory (explicit --from-source=DIR, else the
# repo containing deploy/install.sh).
ot_source_dir_resolve() {
  local dir=${OT_SOURCE_DIR:-}
  if [[ -z "$dir" && -n "${OT_SRC_DEPLOY:-}" ]]; then
    dir=$(cd "$OT_SRC_DEPLOY/.." && pwd -P)
  fi
  [[ -n "$dir" && -f "$dir/package.json" && -f "$dir/scripts/assemble-release.sh" ]] ||
    ot_die "cannot find an opentruffle source checkout at '${dir:-<unset>}' (expected package.json and scripts/assemble-release.sh)"
  printf '%s' "$dir"
}

# Version string for a local checkout: 0.0.0-local.<short-sha> (valid semver).
ot_source_version() {
  local repo=$1 short=''
  if ot_have git && git -C "$repo" rev-parse --short=12 HEAD >/dev/null 2>&1; then
    short=$(git -C "$repo" rev-parse --short=12 HEAD)
    printf '0.0.0-local.%s' "$short"
  else
    printf '0.0.0-local'
  fi
}

# Build and install a release tree directly from REPO into $OT_OPT/releases/VERSION.
# When invoked under sudo on a user-owned checkout, runs the build as the owner
# so node_modules/ and dist/ are never created as root.
ot_source_install() {
  local repo version dest owner='' owner_home=''
  repo=$(ot_source_dir_resolve)
  version=${OT_VERSION_ARG:-$(ot_source_version "$repo")}
  ot_valid_release_version "$version" || ot_die "invalid release version '$version'"
  dest=$(ot_release_dir "$version")

  if ot_is_dry_run; then
    printf '+ bash %s/scripts/assemble-release.sh --repo %s --out %s --version %s\n' "$repo" "$repo" "$dest" "$version"
    OT_INSTALL_VERSION=$version
    return 0
  fi

  local tmp
  tmp=$(mktemp -d /tmp/opentruffle-src-stage.XXXXXX)
  trap 'rm -rf "$tmp"' RETURN

  if [[ "$(id -u)" == 0 ]]; then
    owner=$(stat -c %U "$repo" 2>/dev/null || true)
    if [[ -n "$owner" && "$owner" != root ]] && id -u "$owner" >/dev/null 2>&1; then
      owner_home=$(ot_user_home "$owner" 2>/dev/null || true)
    else
      owner=''
    fi
  fi

  local build_out="$tmp/release"
  if [[ -n "$owner" && -n "$owner_home" ]]; then
    chown "$owner:$owner" "$tmp"
    # Include the repo owner's mise/local tool shims on PATH so Omarchy's mise Node works under sudo.
    local user_path="$owner_home/.local/share/mise/shims:$owner_home/.local/bin:$PATH"
    runuser -u "$owner" -- env HOME="$owner_home" PATH="$user_path" \
      bash "$repo/scripts/assemble-release.sh" --repo "$repo" --out "$build_out" --version "$version" >/dev/null ||
      ot_die "building release from source ($repo) failed"
  else
    bash "$repo/scripts/assemble-release.sh" --repo "$repo" --out "$build_out" --version "$version" >/dev/null ||
      ot_die "building release from source ($repo) failed"
  fi

  local final_tmp
  ot_mkdir "$OT_OPT/releases" 0755 root root
  final_tmp=$(mktemp -d "$OT_OPT/releases/.source.XXXXXX")
  cp -a "$build_out/." "$final_tmp/"
  if [[ "$(id -u)" == 0 ]]; then
    chown -R root:root "$final_tmp"
  fi
  chmod -R go-w "$final_tmp"
  chmod 0755 "$final_tmp"
  rm -rf "$dest"
  mv "$final_tmp" "$dest"

  OT_INSTALL_VERSION=$version
  ot_ok "source release $version assembled in $dest"
}

# Build local container images into the service user's rootless Podman storage
# (used with --from-source --build-images when no release-manifest.json exists).
ot_source_build_images() {
  local repo=$1
  if ot_is_dry_run; then
    printf '+ podman build (as %s) browser, sandbox, llama-vulkan -> localhost/opentruffle/<name>:current\n' "$OT_USER"
    printf '+ podman pull (as %s) docker.io/searxng/searxng:latest -> localhost/opentruffle/searxng:current\n' "$OT_USER"
    return 0
  fi
  local name cfile
  for name in browser sandbox; do
    cfile="$repo/deploy/containers/$name.Containerfile"
    [[ -f "$cfile" ]] || continue
    ot_info "building local image localhost/opentruffle/$name:current"
    ot_as_user podman build -f "$cfile" -t "$(ot_local_image "$name")" "$repo" ||
      ot_warn "building $name failed; its unit will not start until built"
  done
  ot_info "pulling upstream SearXNG image"
  if ot_as_user podman pull --quiet docker.io/searxng/searxng:latest >/dev/null; then
    ot_as_user podman tag docker.io/searxng/searxng:latest "$(ot_local_image searxng)"
  else
    ot_warn "could not pull docker.io/searxng/searxng:latest"
  fi
  if [[ -f "$repo/deploy/containers/llama-vulkan.Containerfile" ]]; then
    ot_info "building local image localhost/opentruffle/llama-vulkan:current (tag ${OT_LLAMA_CPP_TAG:?})"
    ot_as_user podman build -f "$repo/deploy/containers/llama-vulkan.Containerfile" \
      --build-arg "BASE_IMAGE=${OT_ENGINE_BASE_IMAGE:?}" \
      --build-arg "LLAMA_CPP_TAG=${OT_LLAMA_CPP_TAG:?}" \
      --build-arg "MESA_MIN=${OT_MESA_MIN:?}" \
      -t "$(ot_local_image llama-vulkan)" "$repo" ||
      ot_warn "building llama-vulkan failed (see docs/status.md for upstream engine pin notes)"
  fi
}
