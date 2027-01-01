# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: container images pinned by digest (spec §6.1 step 8).
#
# release-manifest.json lists every image as
#   "images": { "<name>": { "ref": "<registry>/<repo>:<tag>", "digest": "sha256:..." } }
# Each image is pulled as <repo>@<digest> into the service user's rootless
# storage and tagged both localhost/opentruffle/<name>:current (what our
# Quadlets use, with Pull=never) and <repo>:<tag> (so a Quadlet that names the
# upstream reference resolves to the pinned digest without pulling).

OT_LOCAL_IMAGE_PREFIX=localhost/opentruffle

# Images pulled (and snapshotted for rollback) at install and on every update,
# whatever the profile: a switch in Settings → Models must find the Gufo
# image (ot-gufo uses localhost/opentruffle/gufo:current with Pull=never, and
# core never pulls engine images), and a release's images are pinned and
# tested together (§6.4). dream-trainer is pulled lazily by core on the first
# Dream night (the toml carries its pinned reference).
ot_release_images() {
  printf '%s\n' llama-vulkan gufo searxng browser sandbox
}

# Print "name ref digest" for every image in MANIFEST.
ot_manifest_images() {
  local manifest=$1
  jq -r '.images // {} | to_entries[] | "\(.key) \(.value.ref) \(.value.digest)"' "$manifest"
}

# <registry>/<repo>:<tag> -> <registry>/<repo> (registry ports are kept).
ot_image_repo() {
  local ref=${1%@*}
  local last=${ref##*/}
  if [[ "$last" == *:* ]]; then
    printf '%s' "${ref%:*}"
  else
    printf '%s' "$ref"
  fi
}

ot_image_pinned_ref() {
  local ref=$1 digest=$2
  printf '%s@%s' "$(ot_image_repo "$ref")" "$digest"
}

ot_local_image() { printf '%s/%s:%s' "$OT_LOCAL_IMAGE_PREFIX" "$1" "${2:-current}"; }

# Both source installers use the same release pins and the same tags as the Quadlets.
ot_build_engine_image() {
  local repo=$1 name=$2 args=()
  case "$name" in
    llama-vulkan)
      args=(--build-arg "BASE_IMAGE=${OT_ENGINE_BASE_IMAGE:?}"
        --build-arg "LLAMA_CPP_TAG=${OT_LLAMA_CPP_TAG:?}" --build-arg "MESA_MIN=${OT_MESA_MIN:?}")
      ;;
    gufo)
      args=(--build-arg "GUFO_VERSION=${OT_GUFO_VERSION:?}" --build-arg "GUFO_DIGEST=${OT_GUFO_DIGEST:?}")
      ;;
    *) ot_die "unknown engine image: $name" ;;
  esac
  ot_info "building $(ot_local_image "$name")"
  ot_as_user podman build -f "$repo/deploy/containers/$name.Containerfile" "${args[@]}" \
    -t "$(ot_local_image "$name")" "$repo"
}

# A versioned local build may already exist without the :current tag required
# by Pull=never. Reuse it before building anything, including during repairs.
ot_ensure_engine_images() {
  local repo=$1 name version current pinned
  for name in llama-vulkan gufo; do
    version=$OT_LLAMA_CPP_TAG
    if [[ "$name" == gufo ]]; then version=$OT_GUFO_VERSION; fi
    current=$(ot_local_image "$name")
    pinned=$(ot_local_image "$name" "$version")
    if ! ot_is_dry_run && ot_probe_as_user podman image exists "$current"; then continue; fi
    if ! ot_is_dry_run && ot_probe_as_user podman image exists "$pinned"; then
      ot_as_user podman tag "$pinned" "$current" || ot_die "could not tag $pinned as $current"
    else
      [[ ! -e "$OT_DATA/airgap.on" ]] || ot_die "air-gap mode is on and $current is missing"
      ot_build_engine_image "$repo" "$name" || ot_die "could not build $current"
    fi
  done
}

# Digest of the locally tagged image, if present.
ot_local_image_digest() {
  local name=$1 tag=${2:-current}
  ot_probe_as_user podman image inspect --format '{{.Digest}}' "$(ot_local_image "$name" "$tag")" 2>/dev/null
}

ot_image_pull_and_tag() {
  local name=$1 ref=$2 digest=$3 pinned
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || ot_die "image $name has an invalid digest '$digest'"
  pinned=$(ot_image_pinned_ref "$ref" "$digest")
  if [[ "$(ot_local_image_digest "$name" || true)" == "$digest" ]]; then
    ot_ok "image $name already at $digest"
    return 0
  fi
  ot_as_user podman pull --quiet "$pinned" >/dev/null
  ot_as_user podman tag "$pinned" "$(ot_local_image "$name")"
  if [[ "${ref%@*}" != "$(ot_image_repo "$ref")" ]]; then
    ot_as_user podman tag "$pinned" "${ref%@*}"
  fi
  ot_ok "image $name -> $pinned"
}

# Pull every release image from MANIFEST.
ot_images_ensure() {
  local manifest=$1 name ref digest wanted
  if ot_is_dry_run && [[ ! -r "$manifest" ]]; then
    while read -r wanted; do
      printf '+ podman pull <%s@digest from release-manifest.json> && podman tag ... %s\n' "$wanted" "$(ot_local_image "$wanted")"
    done < <(ot_release_images)
    return 0
  fi
  [[ -r "$manifest" ]] || ot_die "release manifest not found: $manifest"
  local -A have=()
  while read -r name ref digest; do
    [[ -n "$name" ]] || continue
    have[$name]="$ref $digest"
  done < <(ot_manifest_images "$manifest")
  while read -r wanted; do
    if [[ -z "${have[$wanted]:-}" ]]; then
      case "$wanted" in
        llama-vulkan | gufo) ot_die "release manifest has no '$wanted' image" ;;
        *)
          ot_warn "release manifest has no '$wanted' image; its unit will not start"
          continue
          ;;
      esac
    fi
    read -r ref digest <<<"${have[$wanted]}"
    ot_image_pull_and_tag "$wanted" "$ref" "$digest"
  done < <(ot_release_images)
}

# Pinned reference for NAME from MANIFEST (e.g. the lazily pulled dream-trainer).
ot_manifest_image_ref() {
  local manifest=$1 name=$2 ref digest
  [[ -r "$manifest" ]] || return 1
  ref=$(jq -er --arg n "$name" '.images[$n].ref' "$manifest" 2>/dev/null) || return 1
  digest=$(jq -er --arg n "$name" '.images[$n].digest' "$manifest" 2>/dev/null) || return 1
  ot_image_pinned_ref "$ref" "$digest"
}

# Update support: keep the running images as :previous so a failed update can
# restore them.
ot_images_snapshot() {
  local name
  for name in "$@"; do
    if ot_local_image_digest "$name" >/dev/null; then
      ot_as_user podman tag "$(ot_local_image "$name")" "$(ot_local_image "$name" previous)"
    fi
  done
}

ot_images_restore_previous() {
  local name
  for name in "$@"; do
    if ot_local_image_digest "$name" previous >/dev/null; then
      ot_as_user podman tag "$(ot_local_image "$name" previous)" "$(ot_local_image "$name")"
    fi
  done
}

# Names of images whose :current digest differs from :previous.
ot_images_changed() {
  local name cur prev
  for name in "$@"; do
    cur=$(ot_local_image_digest "$name" || true)
    prev=$(ot_local_image_digest "$name" previous || true)
    [[ "$cur" != "$prev" ]] && printf '%s\n' "$name"
  done
  return 0
}
