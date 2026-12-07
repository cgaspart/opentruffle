#!/usr/bin/env bats
# Signed releases, Node runtime, image references and model paths
# (§6.1 steps 6, 8, 9).

load helpers

setup() {
  ot_test_root
  ot_load_all
  ot_test_keys
  MIRROR="$BATS_TEST_TMPDIR/mirror"
  mkdir -p "$MIRROR"
  export OT_RELEASE_BASE_URL="file://$MIRROR"
  OT_PUBKEY_ARG="$KEY_DIR/pub"
}

@test "signing key resolution: --pubkey wins, the unstamped marker is ignored" {
  OT_EMBEDDED_MINISIGN_PUBKEY='@OT_MINISIGN_PUBKEY@'
  ot_pubkey_resolve
  [ "$OT_MINISIGN_PUBKEY_VALUE" = "$(tail -n 1 "$KEY_DIR/pub")" ]
  OT_PUBKEY_ARG=''
  OT_MINISIGN_PUBKEY=''
  run ot_pubkey_resolve
  [ "$status" -eq 1 ]
  OT_EMBEDDED_MINISIGN_PUBKEY=$(tail -n 1 "$KEY_DIR/pub")
  ot_pubkey_resolve
  ot_pubkey_install
  [ "$(tail -n 1 "$OT_PUBKEY_FILE")" = "$OT_EMBEDDED_MINISIGN_PUBKEY" ]
  OT_EMBEDDED_MINISIGN_PUBKEY='@OT_MINISIGN_PUBKEY@'
  ot_pubkey_resolve
  [ "$OT_MINISIGN_PUBKEY_VALUE" = "$(tail -n 1 "$KEY_DIR/pub")" ]
}

@test "download, verify, extract and activate a signed release" {
  ot_test_release 1.0.0 "$MIRROR" >/dev/null
  ot_pubkey_resolve
  tarball=$(ot_release_download 1.0.0)
  [ -f "$tarball" ]
  ot_release_extract 1.0.0 "$tarball"
  [ "$(cat "$OT_OPT/releases/1.0.0/VERSION")" = 1.0.0 ]
  [ -x "$OT_OPT/releases/1.0.0/deploy/install.sh" ]
  [ -z "$(ot_release_activate 1.0.0)" ]
  [ "$(ot_current_version)" = 1.0.0 ]
  [ "$(readlink "$OT_OPT/current")" = releases/1.0.0 ]
}

@test "activating a second release reports the previous one and prune keeps both" {
  ot_test_release 1.0.0 "$MIRROR" >/dev/null
  ot_test_release 1.1.0 "$MIRROR" >/dev/null
  ot_test_release 1.2.0 "$MIRROR" >/dev/null
  ot_pubkey_resolve
  for v in 1.0.0 1.1.0 1.2.0; do ot_release_extract "$v" "$(ot_release_download "$v")"; done
  ot_release_activate 1.1.0 >/dev/null
  [ "$(ot_release_activate 1.2.0)" = 1.1.0 ]
  ot_release_prune 1.2.0 1.1.0
  [ -d "$OT_OPT/releases/1.1.0" ] && [ -d "$OT_OPT/releases/1.2.0" ]
  [ ! -e "$OT_OPT/releases/1.0.0" ]
}

@test "a tampered tarball fails verification" {
  asset=$(ot_test_release 1.0.0 "$MIRROR")
  printf 'x' >>"$asset"
  ot_pubkey_resolve
  run ot_release_download 1.0.0
  [ "$status" -eq 1 ]
  [[ "$output" == *"signature verification FAILED"* ]]
}

@test "a release signed by another key fails verification" {
  asset=$(ot_test_release 1.0.0 "$MIRROR")
  minisign -G -W -f -p "$BATS_TEST_TMPDIR/other.pub" -s "$BATS_TEST_TMPDIR/other.sec" >/dev/null 2>&1
  minisign -S -s "$BATS_TEST_TMPDIR/other.sec" -m "$asset" >/dev/null 2>&1
  ot_pubkey_resolve
  run ot_release_download 1.0.0
  [ "$status" -eq 1 ]
}

@test "a tarball whose VERSION differs from the requested one is rejected" {
  asset=$(ot_test_release 1.0.0 "$MIRROR")
  mkdir -p "$MIRROR/v2.0.0"
  cp "$asset" "$MIRROR/v2.0.0/opentruffle-2.0.0-linux-x64.tar.zst"
  cp "$asset.minisig" "$MIRROR/v2.0.0/opentruffle-2.0.0-linux-x64.tar.zst.minisig"
  ot_pubkey_resolve
  tarball=$(ot_release_download 2.0.0)
  run ot_release_extract 2.0.0 "$tarball"
  [ "$status" -eq 1 ]
  [[ "$output" == *"contains version '1.0.0', expected '2.0.0'"* ]]
  [ ! -e "$OT_OPT/releases/2.0.0" ]
  [ -z "$(find "$OT_OPT/releases" -name '.extract.*')" ]
}

@test "a local --release-tarball is verified too" {
  asset=$(ot_test_release 1.0.0 "$MIRROR")
  cp "$asset" "$BATS_TEST_TMPDIR/local.tar.zst"
  cp "$asset.minisig" "$BATS_TEST_TMPDIR/local.tar.zst.minisig"
  ot_pubkey_resolve
  [ "$(ot_release_download 1.0.0 "$BATS_TEST_TMPDIR/local.tar.zst")" = "$BATS_TEST_TMPDIR/local.tar.zst" ]
  printf 'x' >>"$BATS_TEST_TMPDIR/local.tar.zst"
  run ot_release_download 1.0.0 "$BATS_TEST_TMPDIR/local.tar.zst"
  [ "$status" -eq 1 ]
}

@test "latest release version comes from the GitHub API response" {
  printf '{"tag_name":"v1.4.2","name":"opentruffle 1.4.2"}' >"$BATS_TEST_TMPDIR/latest.json"
  OT_RELEASE_LATEST_URL="file://$BATS_TEST_TMPDIR/latest.json"
  [ "$(ot_release_latest_version)" = 1.4.2 ]
  printf '{"tag_name":"v1.4.2/../../x"}' >"$BATS_TEST_TMPDIR/latest.json"
  run ot_release_latest_version
  [ "$status" -eq 1 ]
}

fake_node_mirror() {
  local v=$1
  local stage="$BATS_TEST_TMPDIR/node-stage/node-v$v-linux-x64"
  mkdir -p "$stage/bin" "$BATS_TEST_TMPDIR/node-mirror/v$v"
  printf '#!/bin/sh\necho v%s\n' "$v" >"$stage/bin/node"
  chmod +x "$stage/bin/node"
  tar -C "$BATS_TEST_TMPDIR/node-stage" -cJf "$BATS_TEST_TMPDIR/node-mirror/v$v/node-v$v-linux-x64.tar.xz" "node-v$v-linux-x64"
  (cd "$BATS_TEST_TMPDIR/node-mirror/v$v" && sha256sum "node-v$v-linux-x64.tar.xz" >SHASUMS256.txt)
  OT_NODE_DIST_BASE="file://$BATS_TEST_TMPDIR/node-mirror"
}

@test "node: installed from SHASUMS256.txt, symlinked and idempotent" {
  fake_node_mirror 26.14.0
  ot_node_install 26.14.0
  [ "$(readlink "$OT_OPT/node")" = node-v26.14.0 ]
  [ "$(ot_node_installed_version)" = 26.14.0 ]
  run ot_node_install 26.14.0
  [[ "$output" == *"already installed"* ]]
}

@test "node: the signed release manifest's sha256 takes precedence and is enforced" {
  fake_node_mirror 26.14.0
  printf '{"node":{"version":"26.14.0","sha256":"%s"}}' "$(printf 'x' | sha256sum | cut -c1-64)" >"$BATS_TEST_TMPDIR/m.json"
  run ot_node_install 26.14.0 "$BATS_TEST_TMPDIR/m.json"
  [ "$status" -eq 1 ]
  [[ "$output" == *"sha256 mismatch"* ]]
  [ ! -e "$OT_OPT/node" ]
  sha=$(sha256sum "$BATS_TEST_TMPDIR/node-mirror/v26.14.0/node-v26.14.0-linux-x64.tar.xz" | cut -c1-64)
  printf '{"node":{"version":"26.14.0","sha256":"%s"}}' "$sha" >"$BATS_TEST_TMPDIR/m.json"
  rm -f "$BATS_TEST_TMPDIR/node-mirror/v26.14.0/SHASUMS256.txt"
  ot_node_install 26.14.0 "$BATS_TEST_TMPDIR/m.json"
  [ "$(ot_node_installed_version)" = 26.14.0 ]
}

@test "node: upgrading swaps the link and prune keeps the previous runtime" {
  fake_node_mirror 26.14.0
  ot_node_install 26.14.0
  fake_node_mirror 26.15.0
  ot_node_install 26.15.0
  [ "$(ot_node_installed_version)" = 26.15.0 ]
  ot_node_prune 26.14.0
  [ -d "$OT_OPT/node-v26.14.0" ]
  ot_node_prune 0
  [ ! -e "$OT_OPT/node-v26.14.0" ]
  [ -d "$OT_OPT/node-v26.15.0" ]
}

@test "ot wrapper runs the active release's CLI with the bundled Node" {
  run ot_cli_wrapper_render
  [[ "$output" == *"exec $OT_OPT/node/bin/node --enable-source-maps $OT_OPT/current/cli/ot.js \"\$@\""* ]]
  [[ "$output" == *": \"\${OT_CONFIG:=$OT_CONFIG_FILE}\""* ]]
}

@test "image references: repo, pinned digest reference, local tag" {
  [ "$(ot_image_repo ghcr.io/opentruffle/llama-vulkan:b9658)" = ghcr.io/opentruffle/llama-vulkan ]
  [ "$(ot_image_repo localhost:5000/team/img:1.0)" = localhost:5000/team/img ]
  [ "$(ot_image_repo localhost:5000/team/img)" = localhost:5000/team/img ]
  [ "$(ot_image_repo docker.io/searxng/searxng:2026.12.1@sha256:abc)" = docker.io/searxng/searxng ]
  [ "$(ot_image_pinned_ref ghcr.io/opentruffle/gufo:0.40.0 sha256:aa)" = ghcr.io/opentruffle/gufo@sha256:aa ]
  [ "$(ot_local_image gufo)" = localhost/opentruffle/gufo:current ]
  [ "$(ot_local_image gufo previous)" = localhost/opentruffle/gufo:previous ]
}

@test "images: profile decides gufo; dream-trainer stays lazy" {
  [ "$(ot_images_for_profile standard | tr '\n' ' ')" = "llama-vulkan searxng browser sandbox " ]
  [ "$(ot_images_for_profile max | tr '\n' ' ')" = "llama-vulkan searxng browser sandbox gufo " ]
}

@test "images: pulled by digest and tagged for the Quadlets" {
  asset=$(ot_test_release 1.0.0 "$MIRROR")
  mkdir -p "$BATS_TEST_TMPDIR/x" && zstd -dc "$asset" | tar -x -C "$BATS_TEST_TMPDIR/x"
  ot_stub podman
  STUB_BODY_podman='[ "$1 $2" = "image inspect" ] && exit 1'
  export STUB_BODY_podman
  ot_images_ensure "$BATS_TEST_TMPDIR/x/release-manifest.json" standard
  digest=$(jq -r '.images["llama-vulkan"].digest' "$BATS_TEST_TMPDIR/x/release-manifest.json")
  grep -qx "podman pull --quiet ghcr.io/opentruffle/llama-vulkan@$digest" "$STUB_LOG"
  grep -qx "podman tag ghcr.io/opentruffle/llama-vulkan@$digest localhost/opentruffle/llama-vulkan:current" "$STUB_LOG"
  grep -qx "podman tag ghcr.io/opentruffle/llama-vulkan@$digest ghcr.io/opentruffle/llama-vulkan:b9658" "$STUB_LOG"
  run grep -c '^podman pull' "$STUB_LOG"
  [ "$output" -eq 4 ]
}

@test "images: an image already at the pinned digest is not pulled again" {
  asset=$(ot_test_release 1.0.0 "$MIRROR")
  mkdir -p "$BATS_TEST_TMPDIR/x" && zstd -dc "$asset" | tar -x -C "$BATS_TEST_TMPDIR/x"
  manifest="$BATS_TEST_TMPDIR/x/release-manifest.json"
  ot_stub podman
  export STUB_MANIFEST=$manifest
  STUB_BODY_podman='if [ "$1 $2" = "image inspect" ]; then n=${5#localhost/opentruffle/}; n=${n%:current}; jq -r --arg n "$n" ".images[\$n].digest" "$STUB_MANIFEST"; fi'
  export STUB_BODY_podman
  run ot_images_ensure "$manifest" standard
  [ "$status" -eq 0 ]
  run grep -c '^podman pull' "$STUB_LOG"
  [ "$output" -eq 0 ]
}

@test "images: a manifest without the engine image is fatal, other images warn" {
  asset=$(ot_test_release 1.0.0 "$MIRROR" 'del(.images.browser)')
  mkdir -p "$BATS_TEST_TMPDIR/x" && zstd -dc "$asset" | tar -x -C "$BATS_TEST_TMPDIR/x"
  ot_stub podman
  STUB_BODY_podman='[ "$1 $2" = "image inspect" ] && exit 1'
  export STUB_BODY_podman
  run ot_images_ensure "$BATS_TEST_TMPDIR/x/release-manifest.json" standard
  [ "$status" -eq 0 ]
  [[ "$output" == *"no 'browser' image"* ]]
  run ot_images_ensure "$BATS_TEST_TMPDIR/x/release-manifest.json" turbo
  [ "$status" -eq 1 ]
  [[ "$output" == *"no 'gufo' image"* ]]
}

@test "dream-trainer reference for the toml is pinned by digest" {
  printf '{"images":{"dream-trainer":{"ref":"ghcr.io/opentruffle/dream-trainer:1.0.0","digest":"sha256:%s"}}}' "$(printf '%064d' 0)" >"$BATS_TEST_TMPDIR/m.json"
  [ "$(ot_manifest_image_ref "$BATS_TEST_TMPDIR/m.json" dream-trainer)" = "ghcr.io/opentruffle/dream-trainer@sha256:$(printf '%064d' 0)" ]
  run ot_manifest_image_ref "$BATS_TEST_TMPDIR/m.json" nope
  [ "$status" -eq 1 ]
}

@test "models: manifest paths map into the engine containers" {
  [ "$(ot_models_container_path "$OT_DATA/models/core/x.gguf")" = /models/core/x.gguf ]
  [ "$(ot_models_container_path core/x.gguf)" = /models/core/x.gguf ]
  [ "$(ot_models_container_path /models/embed/e.gguf)" = /models/embed/e.gguf ]
  run ot_models_container_path /etc/passwd
  [ "$status" -eq 1 ]
}

@test "models: the first split shard and the vision projector are written to the overrides" {
  mkdir -p "$OT_DATA/models" "$OT_DATA/engines"
  jq -n --arg m "$OT_DATA/models" '{version: 1, profile: "standard", updated_at: 0, files: [
    {role: "core", local_path: ($m + "/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00003.gguf")},
    {role: "core", local_path: ($m + "/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00003.gguf")},
    {role: "mmproj", local_path: ($m + "/core/Qwen4-35B-A3B/mmproj-BF16.gguf")},
    {role: "embed", local_path: "embed/harrier-oss-v1-0.6b.Q8_0.gguf"},
    {role: "stt", local_path: "speech/parakeet/model.onnx"}
  ]}' >"$OT_DATA/models/manifest.json"
  ot_models_apply_manifest
  [ "$(ot_env_get "$OT_DATA/engines/ot-llm-core.env" OT_CORE_MODEL)" = /models/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00003.gguf ]
  [ "$(ot_env_get "$OT_DATA/engines/ot-llm-core.env" OT_CORE_MMPROJ)" = /models/core/Qwen4-35B-A3B/mmproj-BF16.gguf ]
  [ "$(ot_env_get "$OT_DATA/engines/ot-llm-embed.env" OT_EMBED_MODEL)" = /models/embed/harrier-oss-v1-0.6b.Q8_0.gguf ]
}

@test "models: a manifest without a core model is an error" {
  mkdir -p "$OT_DATA/models"
  echo '{"version":1,"profile":"standard","updated_at":0,"files":[]}' >"$OT_DATA/models/manifest.json"
  run ot_models_apply_manifest
  [ "$status" -eq 1 ]
  [[ "$output" == *"no 'core' GGUF"* ]]
}

@test "models: Dream checkpoint is pulled only when Dream is on and confirmed" {
  ot_cli() { echo "ot $*" >>"$BATS_TEST_TMPDIR/ot.log"; }
  OT_ASSUME_YES=1 ot_models_pull standard 1
  grep -qx 'ot models pull --profile standard --role core_hf' "$BATS_TEST_TMPDIR/ot.log"
  : >"$BATS_TEST_TMPDIR/ot.log"
  ot_models_pull standard 0
  [ "$(cat "$BATS_TEST_TMPDIR/ot.log")" = "ot models pull --profile standard" ]
  : >"$BATS_TEST_TMPDIR/ot.log"
  ot_models_pull turbo 1
  [ "$(cat "$BATS_TEST_TMPDIR/ot.log")" = "ot models pull --profile turbo" ]
  : >"$BATS_TEST_TMPDIR/ot.log"
  OT_ASSUME_YES=0 run ot_models_pull standard 1 </dev/null
  [[ "$output" == *"bf16 checkpoint"* ]]
  grep -q -- "--role core_hf" "$BATS_TEST_TMPDIR/ot.log"
}
