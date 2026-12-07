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
    OT_GRUB_DROPIN OT_DOWNLOAD_DIR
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
  OT_DOWNLOAD_DIR="$OT_DATA/updates"
  mkdir -p "$OT_HOME" "$OT_OPT/releases" "$OT_ETC" "$OT_DATA"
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
  ot_load common preflight packages user kernel release config images models units airgap backup update reset steps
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
  local d1 d2 d3 d4
  d1="sha256:$(printf 'llama-%s' "$version" | sha256sum | cut -c1-64)"
  d2="sha256:$(printf 'searxng-%s' "$version" | sha256sum | cut -c1-64)"
  d3="sha256:$(printf 'browser-%s' "$version" | sha256sum | cut -c1-64)"
  d4="sha256:$(printf 'sandbox-%s' "$version" | sha256sum | cut -c1-64)"
  jq -n --arg v "$version" --arg d1 "$d1" --arg d2 "$d2" --arg d3 "$d3" --arg d4 "$d4" '{
    version: $v,
    node: { version: "26.14.0", sha256: ("0" * 64) },
    images: {
      "llama-vulkan": { ref: "ghcr.io/opentruffle/llama-vulkan:b9658", digest: $d1 },
      "searxng": { ref: "docker.io/searxng/searxng:2026.12.1", digest: $d2 },
      "browser": { ref: "ghcr.io/opentruffle/browser:1", digest: $d3 },
      "sandbox": { ref: "ghcr.io/opentruffle/sandbox:1", digest: $d4 }
    }
  }' | jq "$manifest_filter" >"$stage/release-manifest.json"
  local asset="$dir/v$version/opentruffle-$version-linux-x64.tar.zst"
  tar -C "$stage" -cf - . | zstd -q -o "$asset" -f
  minisign -S -s "$KEY_DIR/sec" -m "$asset" >/dev/null 2>&1
  printf '%s' "$asset"
}

bats_require_minimum_version 1.5.0
