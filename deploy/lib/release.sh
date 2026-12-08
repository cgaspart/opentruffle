# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: Node runtime and signed release tarballs (spec §2.3,
# §6.1 step 6, §6.4).
#
# Layout:
#   /opt/opentruffle/node -> node-v<ver>/          Node runtime (symlink, swapped atomically)
#   /opt/opentruffle/releases/<ver>/               extracted release (VERSION, release-manifest.json,
#                                                  server/, cli/, web/, deploy/)
#   /opt/opentruffle/current -> releases/<ver>     active release

# Release download and "latest" URLs. They follow ot_github_repo (config.sh:
# $OT_GITHUB_REPO, else [updates] repo in opentruffle.toml, else upstream);
# OT_RELEASE_BASE_URL and OT_RELEASE_LATEST_URL override them (mirrors, tests).
ot_release_base_url() {
  if [[ -n "${OT_RELEASE_BASE_URL:-}" ]]; then
    printf '%s' "$OT_RELEASE_BASE_URL"
  else
    printf 'https://github.com/%s/releases/download' "$(ot_github_repo)"
  fi
}
ot_release_latest_url() {
  if [[ -n "${OT_RELEASE_LATEST_URL:-}" ]]; then
    printf '%s' "$OT_RELEASE_LATEST_URL"
  else
    printf 'https://api.github.com/repos/%s/releases/latest' "$(ot_github_repo)"
  fi
}
: "${OT_NODE_DIST_BASE:=https://nodejs.org/dist}"
# Root's own download directory: root never downloads into $OT_DATA, which the
# service user owns (it could plant symlinks there). Staged updates that core
# downloads are copied out of $OT_DATA before verification (update.sh).
: "${OT_DOWNLOAD_DIR:=$OT_CACHE_DIR/downloads}"

# Set by ot_pubkey_resolve: the minisign public key (base64 key line).
OT_MINISIGN_PUBKEY_VALUE=''

ot_release_asset_name() { printf 'opentruffle-%s-linux-x64.tar.zst' "$1"; }
ot_release_url() { printf '%s/v%s/%s' "$(ot_release_base_url)" "$1" "$(ot_release_asset_name "$1")"; }

# Download URL to OUT (resumable; file:// works for tests and offline mirrors).
ot_fetch() {
  local url=$1 out=$2
  if ot_is_dry_run; then
    printf '+ fetch %s -> %s\n' "$url" "$out"
    return 0
  fi
  (umask 077 && mkdir -p "$(dirname "$out")")
  local -a resume=()
  [[ -s "$out.part" ]] && resume=(-C -)
  curl -fL --retry 3 --retry-delay 2 --proto '=https,file' -sS "${resume[@]}" -o "$out.part" "$url"
  mv -f "$out.part" "$out"
}

ot_sha256() {
  if ot_have sha256sum; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Latest published release version (no leading v).
ot_release_latest_version() {
  local json tag url
  url=$(ot_release_latest_url)
  json=$(curl -fsSL --retry 3 --proto '=https,file' -H 'Accept: application/vnd.github+json' "$url") ||
    ot_die "cannot query the latest release from $url"
  tag=$(jq -r '.tag_name // empty' <<<"$json")
  tag=${tag#v}
  ot_valid_release_version "$tag" || ot_die "unexpected release tag '$tag'"
  printf '%s' "$tag"
}

# ---------------------------------------------------------------------------
# Signing key
# ---------------------------------------------------------------------------

# Extract the key line from a minisign public key file or a bare key string.
ot_pubkey_parse() {
  local input=$1
  if [[ -f "$input" ]]; then
    grep -v '^untrusted comment:' "$input" | grep -m1 -E '^[A-Za-z0-9+/=]{40,}$'
  elif [[ "$input" =~ ^[A-Za-z0-9+/=]{40,}$ ]]; then
    printf '%s\n' "$input"
  else
    return 1
  fi
}

# Resolve the release signing key: --pubkey, $OT_MINISIGN_PUBKEY, the key
# stamped into install.sh at release time, then /etc/opentruffle/minisign.pub.
ot_pubkey_resolve() {
  local candidate key
  for candidate in "${OT_PUBKEY_ARG:-}" "${OT_MINISIGN_PUBKEY:-}" "${OT_EMBEDDED_MINISIGN_PUBKEY:-}" "$OT_PUBKEY_FILE"; do
    [[ -n "$candidate" && "$candidate" != @* ]] || continue
    if key=$(ot_pubkey_parse "$candidate"); then
      OT_MINISIGN_PUBKEY_VALUE=$key
      return 0
    fi
  done
  return 1
}

ot_pubkey_install() {
  [[ -n "$OT_MINISIGN_PUBKEY_VALUE" ]] || return 0
  printf 'untrusted comment: opentruffle release signing key\n%s\n' "$OT_MINISIGN_PUBKEY_VALUE" |
    ot_write_file "$OT_PUBKEY_FILE" 0644
}

# Verify FILE against FILE.minisig (or SIG) with the resolved key.
ot_minisign_verify() {
  local file=$1 sig=${2:-$1.minisig}
  if ot_is_dry_run; then
    printf '+ minisign -V -P <release key> -m %s -x %s\n' "$file" "$sig"
    return 0
  fi
  [[ -n "$OT_MINISIGN_PUBKEY_VALUE" ]] || ot_die "no release signing key configured (pass --pubkey or use a published install.sh)"
  [[ -f "$sig" ]] || ot_die "missing signature $sig"
  minisign -V -q -P "$OT_MINISIGN_PUBKEY_VALUE" -m "$file" -x "$sig" >/dev/null ||
    ot_die "signature verification FAILED for $file"
}

# ---------------------------------------------------------------------------
# Releases
# ---------------------------------------------------------------------------

ot_release_dir() { printf '%s/releases/%s' "$OT_OPT" "$1"; }

ot_current_version() {
  local v
  [[ -r "$OT_OPT/current/VERSION" ]] || return 1
  v=$(<"$OT_OPT/current/VERSION")
  printf '%s' "${v//[[:space:]]/}"
}

# Download (unless TARBALL is given) and verify the signed release VERSION.
# Prints the local tarball path.
ot_release_download() {
  local version=$1 tarball=${2:-}
  if [[ -z "$tarball" ]]; then
    tarball="$OT_DOWNLOAD_DIR/$version/$(ot_release_asset_name "$version")"
    ot_fetch "$(ot_release_url "$version")" "$tarball" >&2
    ot_fetch "$(ot_release_url "$version").minisig" "$tarball.minisig" >&2
  fi
  ot_minisign_verify "$tarball" "$tarball.minisig" >&2
  printf '%s' "$tarball"
}

# Extract a verified TARBALL into releases/VERSION (atomic: extract to a temp
# dir, check VERSION, rename). No-op when that release is already present.
ot_release_extract() {
  local version=$1 tarball=$2 dest
  ot_valid_release_version "$version" || ot_die "invalid release version '$version'"
  dest=$(ot_release_dir "$version")
  if [[ -f "$dest/VERSION" && "$(tr -d '[:space:]' <"$dest/VERSION")" == "$version" ]]; then
    ot_ok "release $version already extracted"
    return 0
  fi
  if ot_is_dry_run; then
    printf '+ extract %s -> %s\n' "$tarball" "$dest"
    return 0
  fi
  local tmp
  tmp=$(mktemp -d "$OT_OPT/releases/.extract.XXXXXX")
  if ! zstd -dc --quiet "$tarball" | tar -x --no-same-owner --no-same-permissions -C "$tmp"; then
    rm -rf "$tmp"
    ot_die "cannot extract $tarball"
  fi
  local got
  got=$(tr -d '[:space:]' <"$tmp/VERSION" 2>/dev/null || true)
  if [[ "$got" != "$version" ]]; then
    rm -rf "$tmp"
    ot_die "release tarball contains version '$got', expected '$version'"
  fi
  # Executables keep their mode through tar; everything is root-owned and not group/world writable.
  chmod -R go-w "$tmp"
  chmod 0755 "$tmp"
  rm -rf "$dest"
  mv "$tmp" "$dest"
  ot_ok "release $version extracted to $dest"
}

# Point current at releases/VERSION; prints the previous version (if any).
ot_release_activate() {
  local version=$1 previous=''
  previous=$(ot_current_version || true)
  ot_symlink_swap "releases/$version" "$OT_OPT/current" >&2
  printf '%s' "$previous"
}

# Keep the active release, PREVIOUS (rollback target) and nothing else.
ot_release_prune() {
  local keep_a=$1 keep_b=${2:-} d name
  for d in "$OT_OPT"/releases/*/; do
    [[ -d "$d" ]] || continue
    name=$(basename "$d")
    [[ "$name" == "$keep_a" || "$name" == "$keep_b" ]] && continue
    ot_run rm -rf "$d"
  done
}

# jq query against a release's release-manifest.json.
ot_manifest_query() {
  local manifest=$1 query=$2
  [[ -r "$manifest" ]] || return 1
  jq -er "$query" "$manifest"
}

# ---------------------------------------------------------------------------
# Node runtime
# ---------------------------------------------------------------------------

ot_node_installed_version() {
  local v
  [[ -x "$OT_OPT/node/bin/node" ]] || return 1
  v=$("$OT_OPT/node/bin/node" --version 2>/dev/null) || return 1
  printf '%s' "${v#v}"
}

# Expected sha256 of the Node tarball: from the signed release manifest when
# available, otherwise from nodejs.org SHASUMS256.txt.
ot_node_expected_sha() {
  local version=$1 manifest=${2:-} name sha=''
  name="node-v$version-linux-x64.tar.xz"
  if [[ -n "$manifest" ]]; then
    sha=$(ot_manifest_query "$manifest" ".node | select(.version == \"$version\") | .sha256" 2>/dev/null || true)
  fi
  if [[ -z "$sha" ]]; then
    local sums
    sums=$(curl -fsSL --retry 3 --proto '=https,file' "$OT_NODE_DIST_BASE/v$version/SHASUMS256.txt") ||
      ot_die "cannot download Node SHASUMS256.txt"
    sha=$(awk -v n="$name" '$2 == n {print $1}' <<<"$sums")
  fi
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || ot_die "no sha256 for $name"
  printf '%s' "$sha"
}

ot_node_install() {
  local version=$1 manifest=${2:-} have
  have=$(ot_node_installed_version || true)
  if [[ "$have" == "$version" ]]; then
    ot_ok "node v$version already installed"
    return 0
  fi
  local name="node-v$version-linux-x64.tar.xz"
  local dest="$OT_OPT/node-v$version"
  if ot_is_dry_run; then
    ot_fetch "$OT_NODE_DIST_BASE/v$version/$name" "$OT_DOWNLOAD_DIR/$name"
    printf '+ verify sha256 %s (release manifest or SHASUMS256.txt)\n' "$name"
    printf '+ extract %s -> %s\n' "$name" "$dest"
    ot_symlink_swap "node-v$version" "$OT_OPT/node"
    return 0
  fi
  local sha tarball="$OT_DOWNLOAD_DIR/$name"
  sha=$(ot_node_expected_sha "$version" "$manifest")
  if [[ ! -f "$tarball" ]] || [[ "$(ot_sha256 "$tarball")" != "$sha" ]]; then
    rm -f "$tarball"
    ot_fetch "$OT_NODE_DIST_BASE/v$version/$name" "$tarball"
  fi
  [[ "$(ot_sha256 "$tarball")" == "$sha" ]] || ot_die "sha256 mismatch for $name"
  local tmp
  tmp=$(mktemp -d "$OT_OPT/.node.XXXXXX")
  tar -xJ --no-same-owner -f "$tarball" -C "$tmp" --strip-components=1 || {
    rm -rf "$tmp"
    ot_die "cannot extract $name"
  }
  chmod 0755 "$tmp"
  rm -rf "$dest"
  mv "$tmp" "$dest"
  # Migrate a pre-existing real directory out of the way, then swap the symlink.
  if [[ -d "$OT_OPT/node" && ! -L "$OT_OPT/node" ]]; then
    mv "$OT_OPT/node" "$OT_OPT/node-legacy.$(ot_timestamp)"
  fi
  ot_symlink_swap "node-v$version" "$OT_OPT/node"
  ot_ok "node v$version installed"
}

# Remove Node runtimes other than the active one and KEEP.
ot_node_prune() {
  local keep=$1 active d
  active=$(readlink "$OT_OPT/node" 2>/dev/null || true)
  for d in "$OT_OPT"/node-v*/; do
    [[ -d "$d" ]] || continue
    d=${d%/}
    [[ "$(basename "$d")" == "$active" || "$(basename "$d")" == "node-v$keep" ]] && continue
    ot_run rm -rf "$d"
  done
}

# ---------------------------------------------------------------------------
# `ot` wrapper
# ---------------------------------------------------------------------------

ot_cli_wrapper_render() {
  cat <<EOF
#!/bin/sh
# opentruffle CLI (installed by deploy/install.sh). Runs the active release's
# \`ot\` with the bundled Node runtime.
: "\${OT_CONFIG:=$OT_CONFIG_FILE}"
export OT_CONFIG
exec $OT_OPT/node/bin/node --enable-source-maps $OT_OPT/current/cli/ot.js "\$@"
EOF
}

ot_cli_wrapper_install() {
  ot_cli_wrapper_render | ot_write_file "$OT_BIN_DIR/ot" 0755
}

# Run `ot` as the service user (models pull, doctor).
ot_cli() {
  ot_as_user "$OT_OPT/node/bin/node" --enable-source-maps "$OT_OPT/current/cli/ot.js" "$@"
}
