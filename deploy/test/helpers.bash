# shellcheck shell=bash
# Shared setup for the deploy bats suite. Every test runs the real library code
# against a throwaway root under $BATS_TEST_TMPDIR; system commands that would
# touch the host (systemctl, podman, runuser, ...) are replaced by stubs that
# record their arguments in $STUB_LOG.

DEPLOY_DIR=$(cd "$BATS_TEST_DIRNAME/.." && pwd)
FIXTURES="$BATS_TEST_DIRNAME/fixtures"

# Point every path the libraries use at a temporary root.
ot_test_root() {
  TEST_ROOT=$(mktemp -d "$BATS_TEST_TMPDIR/root.XXXXXX")
  export OT_USER OT_HOME OT_OPT OT_ETC OT_DATA OT_CONFIG_FILE OT_VAULT_CRED OT_VAPID_CRED OT_TLS_DIR \
    OT_PUBKEY_FILE OT_STATE_FILE OT_SYSTEMD_SYSTEM_DIR OT_POLKIT_DIR OT_AVAHI_SERVICES_DIR OT_BIN_DIR \
    OT_GRUB_DROPIN OT_LIMINE_DROPIN_DIR OT_LIMINE_DEFAULT OT_CMDLINE_DROPIN_DIR OT_KERNEL_CMDLINE_FILE \
    OT_UFW_CONF OT_DOWNLOAD_DIR
  OT_USER=$(id -un)
  OT_HOME="$TEST_ROOT/home/opentruffle"
  OT_OPT="$TEST_ROOT/opt/opentruffle"
  OT_ETC="$TEST_ROOT/etc/opentruffle"
  OT_DATA="$TEST_ROOT/var/lib/opentruffle"
  OT_CONFIG_FILE="$OT_ETC/opentruffle.toml"
  OT_VAULT_CRED="$OT_ETC/vault.cred"
  OT_VAPID_CRED="$OT_ETC/vapid.cred"
  OT_TLS_DIR="$OT_ETC/tls"
  OT_PUBKEY_FILE="$OT_ETC/minisign.pub"
  OT_STATE_FILE="$OT_DATA/.install-state"
  OT_SYSTEMD_SYSTEM_DIR="$TEST_ROOT/etc/systemd/system"
  OT_POLKIT_DIR="$TEST_ROOT/etc/polkit-1/rules.d"
  OT_AVAHI_SERVICES_DIR="$TEST_ROOT/etc/avahi/services"
  OT_BIN_DIR="$TEST_ROOT/usr/local/bin"
  OT_GRUB_DROPIN="$TEST_ROOT/etc/default/grub.d/opentruffle.cfg"
  OT_LIMINE_DROPIN_DIR="$TEST_ROOT/etc/limine-entry-tool.d"
  OT_LIMINE_DEFAULT="$TEST_ROOT/etc/default/limine"
  OT_CMDLINE_DROPIN_DIR="$TEST_ROOT/etc/cmdline.d"
  OT_KERNEL_CMDLINE_FILE="$TEST_ROOT/etc/kernel/cmdline"
  OT_UFW_CONF="$TEST_ROOT/etc/ufw/ufw.conf"
  OT_DOWNLOAD_DIR="$OT_DATA/updates"
  mkdir -p "$OT_HOME" "$OT_OPT/releases" "$OT_ETC" "$OT_DATA"
}

# Use a real, unprivileged service user (container tier, as root): the code
# paths that drop to the user only run when OT_USER is not the caller. Makes
# the test root traversable for it; $OT_DATA stays root's until the test (or
# ot_dirs_ensure) hands it over.
ot_test_service_user() {
  [ "${OT_TEST_SYSTEM:-0}" = 1 ] || skip "set OT_TEST_SYSTEM=1 (container tier) to run"
  [ "$(id -u)" = 0 ] || skip "needs root"
  id -u ottest >/dev/null 2>&1 || useradd --system --user-group --no-create-home --shell /usr/sbin/nologin ottest
  local d=$OT_DATA
  while [[ "$d" != / ]]; do
    chmod a+x "$d"
    d=$(dirname "$d")
  done
  chmod a+x "$(dirname "$OT_HOME")"
  OT_USER=ottest
}

# Source library files: ot_load common preflight ...
ot_load() {
  local f
  for f in "$@"; do
    # shellcheck source=/dev/null
    source "$DEPLOY_DIR/lib/$f.sh"
  done
}

ot_load_all() {
  ot_load common preflight packages user kernel release config engines images models evals units control airgap backup update reset omarchy source steps
  ot_env_load "$DEPLOY_DIR/engines/versions.env"
  OT_SRC_DEPLOY=$DEPLOY_DIR
  OT_SELF="$DEPLOY_DIR/install.sh"
}

# Install recording stubs for COMMAND... into a bin dir at the front of PATH.
# A stub logs "name args..." to $STUB_LOG and runs $STUB_<name> (if set) as its body.
ot_stub() {
  STUB_DIR=${STUB_DIR:-$BATS_TEST_TMPDIR/stubs}
  STUB_LOG=${STUB_LOG:-$BATS_TEST_TMPDIR/stub.log}
  export STUB_LOG
  mkdir -p "$STUB_DIR"
  touch "$STUB_LOG"
  local name
  for name in "$@"; do
    cat >"$STUB_DIR/$name" <<EOF
#!/usr/bin/env bash
printf '%s\n' "$name \$*" >>"\$STUB_LOG"
body_var="STUB_BODY_${name//-/_}"
if [[ -n "\${!body_var:-}" ]]; then
  eval "\${!body_var}"
fi
exit 0
EOF
    chmod +x "$STUB_DIR/$name"
  done
  case ":$PATH:" in *":$STUB_DIR:"*) ;; *) PATH="$STUB_DIR:$PATH" ;; esac
  export PATH
}

stub_calls() { cat "$STUB_LOG" 2>/dev/null || true; }

# Value following FLAG in OT_ENGINE_ARGS of the launch env file FILE.
engine_flag() {
  local file=$1 flag=$2 args=() i
  mapfile -d '' -t args < <(ot_shell_split "$(ot_env_text_get "$(cat "$file")" OT_ENGINE_ARGS)")
  for ((i = 0; i + 1 < ${#args[@]}; i++)); do
    if [[ "${args[i]}" == "$flag" ]]; then
      printf '%s' "${args[i + 1]}"
      return 0
    fi
  done
  return 1
}

# Value of KEY in the env file FILE (quotes and escapes resolved).
env_value() { ot_env_text_get "$(cat "$1")" "$2"; }

# A model manifest as `ot models pull` writes it, for every profile's files
# (shards listed out of order; local paths relative to $OT_DATA/models).
write_test_manifest() {
  mkdir -p "$OT_DATA/models"
  jq -n '{version: 1, profile: "standard", updated_at: 0, files: [
    {role: "core", local_path: "core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00002-of-00002.gguf"},
    {role: "core", local_path: "core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf"},
    {role: "core", local_path: "core/Qwen4-35B-A3B/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf"},
    {role: "core", local_path: "core/Qwen4-35B-A3B/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"},
    {role: "mmproj", local_path: "core/Qwen4-35B-A3B/mmproj-BF16.gguf"},
    {role: "embed", local_path: "embed/harrier-oss-v1-0.6b.Q8_0.gguf"},
    {role: "max", local_path: "max/Qwen3.8-Flash-Next/UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00003-of-00004.gguf"},
    {role: "max", local_path: "max/Qwen3.8-Flash-Next/UD-Q4_K_XL/Qwen3.8-Flash-Next-UD-Q4_K_XL-00001-of-00004.gguf"},
    {role: "max", local_path: "max/Qwen3.8-Flash-Next/mmproj-BF16.gguf"},
    {role: "max", local_path: "max/Qwen3.8-Flash-Next/draft/Qwen3.8-Flash-Next-DFlash2-Q4_K_M.gguf"},
    {role: "stt", local_path: "speech/parakeet/model.onnx"}
  ]}' >"$OT_DATA/models/manifest.json"
}

# Generate a minisign key pair (no password) into $BATS_TEST_TMPDIR/keys.
ot_test_keys() {
  KEY_DIR="$BATS_TEST_TMPDIR/keys"
  mkdir -p "$KEY_DIR"
  minisign -G -W -f -p "$KEY_DIR/pub" -s "$KEY_DIR/sec" >/dev/null 2>&1
}

# Build a signed release tarball VERSION into DIR from the real deploy dir.
# Extra jq filter for the manifest may be passed as $3.
ot_test_release() {
  local version=$1 dir=$2 manifest_filter=${3:-.}
  local stage="$BATS_TEST_TMPDIR/stage-$version"
  rm -rf "$stage"
  mkdir -p "$stage/server" "$stage/cli" "$stage/web" "$dir/v$version"
  cp -R "$DEPLOY_DIR" "$stage/deploy"
  rm -rf "$stage/deploy/test"
  printf '%s\n' "$version" >"$stage/VERSION"
  printf 'console.log("server %s")\n' "$version" >"$stage/server/main.js"
  printf 'console.log("cli %s")\n' "$version" >"$stage/cli/ot.js"
  local d1 d2 d3 d4 d5
  d1="sha256:$(printf 'llama-%s' "$version" | sha256sum | cut -c1-64)"
  d2="sha256:$(printf 'searxng-%s' "$version" | sha256sum | cut -c1-64)"
  d3="sha256:$(printf 'browser-%s' "$version" | sha256sum | cut -c1-64)"
  d4="sha256:$(printf 'sandbox-%s' "$version" | sha256sum | cut -c1-64)"
  d5="sha256:$(printf 'gufo-%s' "$version" | sha256sum | cut -c1-64)"
  jq -n --arg v "$version" --arg d1 "$d1" --arg d2 "$d2" --arg d3 "$d3" --arg d4 "$d4" --arg d5 "$d5" '{
    version: $v,
    node: { version: "26.14.0", sha256: ("0" * 64) },
    images: {
      "llama-vulkan": { ref: "ghcr.io/opentruffle/llama-vulkan:b13810", digest: $d1 },
      "gufo": { ref: "ghcr.io/opentruffle/gufo:0.45.0", digest: $d5 },
      "searxng": { ref: "docker.io/searxng/searxng:2026.12.1", digest: $d2 },
      "browser": { ref: "ghcr.io/opentruffle/browser:1", digest: $d3 },
      "sandbox": { ref: "ghcr.io/opentruffle/sandbox:1", digest: $d4 }
    }
  }' | jq "$manifest_filter" >"$stage/release-manifest.json"
  # Optional: change the staged release tree (run in it) before it is packed.
  if [[ -n "${OT_TEST_RELEASE_HOOK:-}" ]]; then
    (cd "$stage" && eval "$OT_TEST_RELEASE_HOOK")
  fi
  local asset="$dir/v$version/opentruffle-$version-linux-x64.tar.zst"
  tar -C "$stage" -cf - . | zstd -q -o "$asset" -f
  minisign -S -s "$KEY_DIR/sec" -m "$asset" -x "$asset.minisig" >/dev/null 2>&1
  printf '%s' "$asset"
}

bats_require_minimum_version 1.5.0

# A built pack as scripts/build-evals-pack.py writes it.
write_pack() {
  local dir=$1 m body metrics='{}'
  mkdir -p "$dir"
  for m in "${OT_EVALS_METRICS[@]}"; do
    body="{\"id\":\"$m-0\",\"text\":\"item\"}"
    printf '%s\n' "$body" >"$dir/$m.jsonl"
    metrics=$(jq --arg m "$m" --arg s "$(sha256sum "$dir/$m.jsonl" | awk '{print $1}')" \
      '. + {($m): {kind: "likelihood", task: "text", measure: "ppl", higher_is_better: false, n: 1, file: "\($m).jsonl", count: 1, sha256: $s}}' <<<"$metrics")
  done
  printf '{"source":"bundled"}\n' >"$dir/anchors.jsonl"
  mkdir -p "$dir/generation"
  local suites='{}'
  for m in "${OT_EVALS_GENERATION[@]}"; do
    printf '{"kind":"%s","id":"%s-0"}\n' "$m" "$m" >"$dir/generation/$m.jsonl"
    suites=$(jq --arg m "$m" --arg s "$(sha256sum "$dir/generation/$m.jsonl" | awk '{print $1}')" \
      '. + {($m): {kind: "generation", n: 1, file: "generation/\($m).jsonl", count: 1, sha256: $s}}' <<<"$suites")
  done
  jq -n --argjson metrics "$metrics" --argjson suites "$suites" \
    --arg s "$(sha256sum "$dir/anchors.jsonl" | awk '{print $1}')" \
    '{schema_version: 1, seed: 1, metrics: $metrics, anchors: {file: "anchors.jsonl", count: 1, sha256: $s},
      generation: {suites: $suites}}' \
    >"$dir/manifest.json"
}
