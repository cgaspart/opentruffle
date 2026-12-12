# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: opentruffle.toml, sealed secrets (systemd-creds), VAPID
# keys and the LAN local CA (spec §6.1 step 7, §6.2).

: "${OT_LAN_HOSTNAME:=opentruffle.local}"
: "${OT_CA_DAYS:=3650}"
# Apple platforms reject TLS server certificates valid for more than 825 days.
: "${OT_CERT_DAYS:=825}"
OT_CERT_RENEW_SECONDS=$((30 * 24 * 3600))

# ---------------------------------------------------------------------------
# opentruffle.toml (schema: OtConfig in packages/shared/src/config.ts)
# ---------------------------------------------------------------------------

# GitHub owner/name (GitHub's own character rules; no "." or ".." names).
ot_valid_github_repo() {
  [[ "$1" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ && "${1#*/}" != . && "${1#*/}" != .. ]]
}

# The GitHub repository releases come from: $OT_GITHUB_REPO when given, else
# [updates] repo in opentruffle.toml (written at install; core's in-app update
# check reads the same key), else upstream. Dies on a malformed value.
ot_github_repo() {
  local repo=${OT_GITHUB_REPO:-} source=OT_GITHUB_REPO
  if [[ -z "$repo" ]]; then
    repo=$(ot_toml_get updates repo 2>/dev/null || true)
    source="[updates] repo in $OT_CONFIG_FILE"
  fi
  if [[ -z "$repo" ]]; then
    repo=${OT_GITHUB_REPO_DEFAULT:-cgaspart/opentruffle}
    source=default
  fi
  ot_valid_github_repo "$repo" || ot_die "invalid GitHub repository '$repo' ($source); expected owner/name"
  printf '%s' "$repo"
}

# Record an explicit $OT_GITHUB_REPO as [updates] repo in an existing config,
# so later updates from the shell and core's in-app update check use it too.
ot_config_sync_repo() {
  [[ -n "${OT_GITHUB_REPO:-}" && -f "$OT_CONFIG_FILE" ]] || return 0
  local repo
  repo=$(ot_github_repo)
  [[ "$(ot_toml_get updates repo 2>/dev/null || true)" == "$repo" ]] && return 0
  ot_config_update updates repo "\"$repo\""
  ot_ok "releases now come from github.com/$repo ([updates] repo in $OT_CONFIG_FILE)"
}

# The box's public https base URL (--public-url): scheme, host and optional
# port only. Core derives OAuth redirect and client-metadata URLs from it (A6).
ot_valid_public_url() {
  [[ "$1" =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?/?$ ]]
}

# $OT_PUBLIC_URL without a trailing slash; dies on a malformed value.
ot_public_url() {
  ot_valid_public_url "$OT_PUBLIC_URL" || ot_die "invalid public URL '$OT_PUBLIC_URL'; expected https://host[:port]"
  printf '%s' "${OT_PUBLIC_URL%/}"
}

# Record an explicit $OT_PUBLIC_URL as [server] public_url in an existing config.
ot_config_sync_public_url() {
  [[ -n "${OT_PUBLIC_URL:-}" && -f "$OT_CONFIG_FILE" ]] || return 0
  local url
  url=$(ot_public_url) || return 1
  [[ "$(ot_toml_get server public_url 2>/dev/null || true)" == "$url" ]] && return 0
  ot_config_update server public_url "\"$url\""
  ot_ok "public URL set to $url ([server] public_url in $OT_CONFIG_FILE)"
}

# --oauth-client-metadata: auto (derive from public_url when it looks
# internet-reachable), on (derive even on a tailnet name: Tailscale Funnel),
# off, or the https URL to publish. Core reads it as OT_OAUTH_CLIENT_METADATA_URL
# (resolveClientMetadataUrl in packages/apps/src/oauth.ts).
ot_valid_oauth_client_metadata() {
  [[ "$1" =~ ^(auto|on|off)$ ]] && return 0
  [[ "$1" =~ ^https://[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$ ]]
}

# Record an explicit $OT_OAUTH_CLIENT_METADATA in $OT_CORE_ENV_FILE (read by
# opentruffle-core.service through EnvironmentFile=). Core picks it up on its
# next restart.
ot_core_env_sync() {
  [[ -n "${OT_OAUTH_CLIENT_METADATA:-}" ]] || return 0
  ot_valid_oauth_client_metadata "$OT_OAUTH_CLIENT_METADATA" ||
    ot_die "invalid --oauth-client-metadata '$OT_OAUTH_CLIENT_METADATA'; expected auto, on, off or an https URL"
  [[ "$(ot_env_get "$OT_CORE_ENV_FILE" OT_OAUTH_CLIENT_METADATA_URL 2>/dev/null || true)" == "$OT_OAUTH_CLIENT_METADATA" ]] &&
    return 0
  ot_env_set "$OT_CORE_ENV_FILE" OT_OAUTH_CLIENT_METADATA_URL "$OT_OAUTH_CLIENT_METADATA" 0640 root "$OT_USER"
  ot_ok "OAuth client metadata document: $OT_OAUTH_CLIENT_METADATA ($OT_CORE_ENV_FILE; restart core to apply)"
}

# ot_render_toml PROFILE LAN_ENABLED(true|false) DREAM_ENABLED(true|false|'') UID [TRAINER_IMAGE]
ot_render_toml() {
  local profile=$1 lan=$2 dream=$3 uid=$4 trainer=${5:-} repo public_url='' hw=${OT_HARDWARE:-strix-128}
  repo=$(ot_github_repo) || return 1
  if [[ -n "${OT_PUBLIC_URL:-}" ]]; then
    public_url=$(ot_public_url) || return 1
  fi
  cat <<EOF
# opentruffle configuration (spec §2.3), written by deploy/install.sh.
# Restart core after editing:
#   systemctl --user -M opentruffle@ restart opentruffle-core
EOF
  if [[ "$hw" != strix-128 ]]; then
    printf 'hardware = "%s"\n' "$hw"
  fi
  cat <<EOF
profile = "$profile"
data_dir = "$OT_DATA"
log_level = "info"

[server]
host = "127.0.0.1"
port = $OT_PORT_CORE
EOF
  if [[ -n "$public_url" ]]; then
    printf '# Public https URL: OAuth redirects and the OAuth client metadata document.\npublic_url = "%s"\n' "$public_url"
  fi
  cat <<EOF

[lan]
enabled = $lan
port = $OT_PORT_LAN
hostname = "$OT_LAN_HOSTNAME"
cert_file = "$OT_TLS_DIR/server.crt"
key_file = "$OT_TLS_DIR/server.key"

[engines]
supervisor = "systemd"
EOF
  if [[ "$hw" == strix-64 || "$hw" == cuda ]]; then
    printf 'ctx_total = 131072\n'
  fi
  if [[ -n "$dream" || -n "$trainer" ]]; then
    printf '\n[dream]\n'
    if [[ -n "$dream" ]]; then
      printf '# Seeds the Dream settings at first boot only; change them in Settings afterwards.\nenabled = %s\n' "$dream"
    fi
    if [[ -n "$trainer" ]]; then
      printf 'trainer_image = "%s"\n' "$trainer"
    fi
  fi
  cat <<EOF

[podman]
socket = "/run/user/$uid/podman/podman.sock"
apps_network = "ot-apps"

[updates]
# Daily signed-release check; opt-in during onboarding, off in air-gap mode.
check = false
channel = "stable"
# GitHub repository (owner/name) whose signed releases core and install.sh use.
repo = "$repo"
EOF
}

# Set KEY = VALUE (VALUE already TOML-encoded) in table SECTION ('' is the root
# table) of the TOML text on stdin. An existing assignment is replaced in
# place; otherwise the key is added at the end of the table (before its
# trailing blank lines), and a missing table is appended. Only the flat
# key = value tables this installer writes are understood.
ot_toml_set() {
  local section=$1 key=$2 value=$3
  [[ "$key" =~ ^[A-Za-z0-9_-]+$ && "$section" =~ ^[A-Za-z0-9_.-]*$ ]] || ot_die "invalid TOML key '$section.$key'"
  [[ "$value" != *$'\n'* ]] || ot_die "TOML value for $key contains a newline"
  awk -v sec="$section" -v k="$key" -v v="$value" '
    function header(line) { sub(/^[[:space:]]*\[[[:space:]]*/, "", line); sub(/[[:space:]]*\].*$/, "", line); return line }
    function flush() { printf "%s", held; held = "" }
    BEGIN { cur = ""; done = 0; held = "" }
    /^[[:space:]]*\[/ {
      if (cur == sec && !done) { print k " = " v; done = 1 }
      flush(); cur = header($0); print; next
    }
    cur == sec && !done && $0 ~ ("^[[:space:]]*" k "[[:space:]]*=") { flush(); print k " = " v; done = 1; next }
    cur == sec && !done && /^[[:space:]]*$/ { held = held $0 "\n"; next }
    { flush(); print }
    END {
      if (!done && cur == sec) { print k " = " v; flush(); exit }
      flush()
      if (!done) { if (sec != "") { print ""; print "[" sec "]" } print k " = " v }
    }
  '
}

# Remove KEY from table SECTION ('' is the root table) of the TOML text on stdin.
ot_toml_unset() {
  local section=$1 key=$2
  [[ "$key" =~ ^[A-Za-z0-9_-]+$ && "$section" =~ ^[A-Za-z0-9_.-]*$ ]] || ot_die "invalid TOML key '$section.$key'"
  awk -v sec="$section" -v k="$key" '
    BEGIN { cur = "" }
    /^[[:space:]]*\[/ { line = $0; sub(/^[[:space:]]*\[[[:space:]]*/, "", line); sub(/[[:space:]]*\].*$/, "", line); cur = line; print; next }
    cur == sec && $0 ~ ("^[[:space:]]*" k "[[:space:]]*=") { next }
    { print }
  '
}

# Set a root-table key (before the first [section]) in TOML text from stdin.
ot_toml_set_root_key() { ot_toml_set '' "$1" "$2"; }

# Value of KEY in table SECTION of FILE (default: the config file), with the
# quotes of a basic string removed. Returns 1 when it is not set.
ot_toml_get() {
  local section=$1 key=$2 file=${3:-$OT_CONFIG_FILE} raw
  [[ -r "$file" ]] || return 1
  raw=$(awk -v sec="$section" -v k="$key" '
    /^[[:space:]]*\[/ { line = $0; sub(/^[[:space:]]*\[[[:space:]]*/, "", line); sub(/[[:space:]]*\].*$/, "", line); cur = line; next }
    cur == sec && $0 ~ ("^[[:space:]]*" k "[[:space:]]*=") { v = $0; sub(/^[^=]*=[[:space:]]*/, "", v); val = v; found = 1 }
    END { if (found) print val; else exit 1 }
  ' "$file") || return 1
  if [[ "$raw" =~ ^\"([^\"]*)\" ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    raw=${raw%%#*}
    raw=${raw%"${raw##*[![:space:]]}"}
    printf '%s' "$raw"
  fi
}

# Set SECTION.KEY = VALUE (TOML-encoded) in the existing config file.
ot_config_update() {
  local section=$1 key=$2 value=$3 updated
  [[ -f "$OT_CONFIG_FILE" ]] || ot_die "no $OT_CONFIG_FILE to update"
  updated=$(ot_toml_set "$section" "$key" "$value" <"$OT_CONFIG_FILE") || ot_die "cannot update $OT_CONFIG_FILE"
  printf '%s\n' "$updated" | ot_write_file "$OT_CONFIG_FILE" 0640 root "$OT_USER"
}

# Remove SECTION.KEY from the config file (no-op when it is not set).
ot_config_unset() {
  local section=$1 key=$2 updated
  [[ -f "$OT_CONFIG_FILE" ]] || return 0
  ot_toml_get "$section" "$key" >/dev/null 2>&1 || return 0
  updated=$(ot_toml_unset "$section" "$key" <"$OT_CONFIG_FILE") || ot_die "cannot update $OT_CONFIG_FILE"
  printf '%s\n' "$updated" | ot_write_file "$OT_CONFIG_FILE" 0640 root "$OT_USER"
}

ot_config_write() {
  local profile=$1 lan=$2 dream=$3 explicit_profile=${4:-0} trainer=${5:-}
  local uid
  uid=$(ot_user_uid)
  if [[ -f "$OT_CONFIG_FILE" ]]; then
    ot_ok "keeping existing $OT_CONFIG_FILE"
    ot_config_sync_repo
    ot_config_sync_public_url
    ot_core_env_sync
    if [[ "$explicit_profile" == 1 ]]; then
      ot_config_update '' profile "\"$profile\""
    fi
    if [[ -n "$trainer" ]]; then
      ot_config_set_trainer_image "$trainer"
    fi
    return 0
  fi
  # Validated here, outside the pipeline: a bad repository must stop the
  # install, not leave an empty config behind.
  ot_github_repo >/dev/null
  if [[ -n "${OT_PUBLIC_URL:-}" ]]; then ot_public_url >/dev/null; fi
  ot_render_toml "$profile" "$lan" "$dream" "$uid" "$trainer" | ot_write_file "$OT_CONFIG_FILE" 0640 root "$OT_USER"
  ot_core_env_sync
}

# Pin [dream] trainer_image to REF (image@sha256:...). Every release pins its
# own trainer build (§6.1 step 8, §7.4), so installs, resumes, updates and
# rollbacks all rewrite it from the active release's manifest.
ot_config_set_trainer_image() {
  local ref=$1
  [[ "$ref" =~ ^[A-Za-z0-9._/:-]+@sha256:[0-9a-f]{64}$ ]] || ot_die "invalid dream-trainer image reference '$ref'"
  [[ -f "$OT_CONFIG_FILE" ]] || return 0
  [[ "$(ot_toml_get dream trainer_image 2>/dev/null || true)" == "$ref" ]] && return 0
  ot_config_update dream trainer_image "\"$ref\""
  ot_ok "dream trainer image pinned to $ref"
}

# Pin the trainer image from a release manifest (no-op when it lists none).
ot_config_pin_trainer_image() {
  local manifest=$1 ref
  ref=$(ot_manifest_image_ref "$manifest" dream-trainer 2>/dev/null) || {
    ot_debug "no dream-trainer image in $manifest"
    return 0
  }
  ot_config_set_trainer_image "$ref"
}

# Profile named in the existing config (or the default). This is only the
# seed: a switch in Settings → Models is persisted by core, which cannot write
# this file; ot_active_profile (engines.sh) is what the installer acts on.
ot_config_profile() {
  local p
  p=$(ot_toml_get '' profile 2>/dev/null || true)
  ot_valid_profile "$p" || p=standard
  printf '%s' "$p"
}

# ---------------------------------------------------------------------------
# Sealed secrets (systemd-creds; TPM2-bound when present)
# ---------------------------------------------------------------------------

# ot_cred_seal NAME OUT  (secret on stdin). Bound to the service user so its
# user manager can decrypt it via LoadCredentialEncrypted=.
ot_cred_seal() {
  local name=$1 out=$2 secret
  secret=$(cat)
  if ot_is_dry_run; then
    printf '+ systemd-creds encrypt --with-key=auto --uid=%s --name=%s - - >%s\n' "$OT_USER" "$name" "$out"
    return 0
  fi
  local tmp
  tmp=$(mktemp "$(dirname "$out")/.cred.XXXXXX")
  chmod 0600 "$tmp"
  if ! printf '%s' "$secret" | systemd-creds encrypt --with-key=auto --uid="$OT_USER" --name="$name" - - >"$tmp" 2>/dev/null; then
    ot_warn "systemd-creds --with-key=auto failed for '$name'; retrying with the host key"
    printf '%s' "$secret" | systemd-creds encrypt --with-key=host --uid="$OT_USER" --name="$name" - - >"$tmp" ||
      {
        rm -f "$tmp"
        ot_die "systemd-creds could not seal '$name'"
      }
  fi
  chown "root:$OT_USER" "$tmp"
  chmod 0640 "$tmp"
  mv -f "$tmp" "$out"
}

ot_random_key() { openssl rand -base64 32; }

ot_vault_key_ensure() {
  local force=${1:-0}
  if [[ -s "$OT_VAULT_CRED" && "$force" != 1 ]]; then
    ot_ok "vault key present ($OT_VAULT_CRED)"
    return 0
  fi
  if ot_is_dry_run; then
    printf '%s' '<32 random bytes>' | ot_cred_seal vault "$OT_VAULT_CRED"
    return 0
  fi
  ot_random_key | ot_cred_seal vault "$OT_VAULT_CRED"
  ot_ok "vault key sealed to $OT_VAULT_CRED"
}

# base64url without padding, from stdin (binary).
ot_b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }

# Hex string (stdin) to binary (stdout) without xxd.
ot_hex_to_bin() {
  local hex escaped='' i
  hex=$(tr -d ' :\n')
  for ((i = 0; i < ${#hex}; i += 2)); do
    escaped+="\\x${hex:i:2}"
  done
  printf '%b' "$escaped"
}

# Normalise OpenSSL's P-256 private scalar hex to exactly 64 hex chars (32 bytes):
# OpenSSL may omit leading zero bytes (<64 chars) or add a leading 00 sign byte (66 chars).
ot_vapid_normalize_priv() {
  local priv=$1
  [[ "$priv" =~ ^[0-9a-fA-F]+$ ]] || ot_die "unexpected VAPID private key format"
  while ((${#priv} < 64)); do priv="0$priv"; done
  priv=${priv: -64}
  [[ "$priv" =~ ^[0-9a-fA-F]{64}$ && "$priv" =~ [1-9a-fA-F] ]] || ot_die "unexpected VAPID private key format"
  printf '%s' "$priv"
}

# Generate a VAPID (P-256) key pair as JSON:
# {"public_key":"<b64url 65-byte uncompressed point>","private_key":"<b64url 32 bytes>","subject":"..."}
ot_vapid_generate() {
  local dir pem text priv pub
  dir=$(mktemp -d)
  pem="$dir/vapid.pem"
  openssl ecparam -name prime256v1 -genkey -noout -out "$pem" 2>/dev/null || {
    rm -rf "$dir"
    ot_die "openssl could not generate the VAPID key"
  }
  text=$(openssl pkey -in "$pem" -text -noout 2>/dev/null)
  rm -rf "$dir"
  priv=$(awk '/^priv:/ {f=1; next} /^pub:/ {f=0} f' <<<"$text" | tr -d ' :\n')
  pub=$(awk '/^pub:/ {f=1; next} /^[A-Za-z]/ {f=0} f' <<<"$text" | tr -d ' :\n')
  priv=$(ot_vapid_normalize_priv "$priv")
  [[ ${#pub} == 130 && "$pub" == 04* ]] || ot_die "unexpected VAPID public key format"
  printf '{"public_key":"%s","private_key":"%s","subject":"mailto:admin@%s"}' \
    "$(ot_hex_to_bin <<<"$pub" | ot_b64url)" "$(ot_hex_to_bin <<<"$priv" | ot_b64url)" "$OT_LAN_HOSTNAME"
}

ot_vapid_ensure() {
  if [[ -s "$OT_VAPID_CRED" ]]; then
    ot_ok "VAPID keys present ($OT_VAPID_CRED)"
    return 0
  fi
  if ot_is_dry_run; then
    printf '%s' '<vapid json>' | ot_cred_seal vapid "$OT_VAPID_CRED"
    return 0
  fi
  ot_vapid_generate | ot_cred_seal vapid "$OT_VAPID_CRED"
  ot_ok "VAPID keys sealed to $OT_VAPID_CRED"
}

# ---------------------------------------------------------------------------
# LAN local CA (§6.2 secure-context fallback on :7443)
# ---------------------------------------------------------------------------

ot_ip_is_private() {
  local ip=$1 a b
  [[ "$ip" =~ ^([0-9]+)\.([0-9]+)\.[0-9]+\.[0-9]+$ ]] || return 1
  a=${BASH_REMATCH[1]} b=${BASH_REMATCH[2]}
  ((a == 10)) && return 0
  ((a == 172 && b >= 16 && b <= 31)) && return 0
  ((a == 192 && b == 168)) && return 0
  return 1
}

# Interfaces that never carry the LAN address.
OT_VIRTUAL_IFACE_RE='^(lo|tailscale[0-9]*|podman[0-9]*|cni[0-9-]*|veth.*|docker[0-9]*|br-.*|virbr.*|vnet.*|wg.*|tun.*|tap.*)$'

# Private IPv4 addresses on physical interfaces, sorted and unique.
ot_lan_ips() {
  local out
  if [[ -n "${OT_TEST_IP_ADDR_OUTPUT+x}" ]]; then
    out=$OT_TEST_IP_ADDR_OUTPUT
  else
    out=$(ip -4 -o addr show scope global 2>/dev/null || true)
  fi
  local iface cidr ip
  while read -r _ iface _ cidr _; do
    [[ -n "$iface" && -n "$cidr" ]] || continue
    [[ "$iface" =~ $OT_VIRTUAL_IFACE_RE ]] && continue
    ip=${cidr%%/*}
    ot_ip_is_private "$ip" && printf '%s\n' "$ip"
  done <<<"$out" | sort -u -t. -k1,1n -k2,2n -k3,3n -k4,4n
}

ot_short_hostname() {
  local h
  h=${OT_TEST_HOSTNAME:-$(hostname -s 2>/dev/null || hostname 2>/dev/null || true)}
  h=${h,,}
  [[ "$h" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] && printf '%s' "$h"
}

# subjectAltName list for the LAN server certificate.
ot_lan_sans() {
  local sans="DNS:$OT_LAN_HOSTNAME" host ip
  host=$(ot_short_hostname || true)
  if [[ -n "$host" && "$host.local" != "$OT_LAN_HOSTNAME" ]]; then
    sans+=",DNS:$host.local"
  fi
  sans+=",DNS:localhost,IP:127.0.0.1"
  while read -r ip; do
    [[ -n "$ip" ]] && sans+=",IP:$ip"
  done < <(ot_lan_ips)
  printf '%s' "$sans"
}

# The CA is name-constrained to .local names and private addresses, so a
# phone that trusts it cannot be served certificates for anything else.
ot_lan_ca_create() {
  local host
  host=$(ot_short_hostname || true)
  (
    umask 077
    openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
      -keyout "$OT_TLS_DIR/ca.key.new" -out "$OT_TLS_DIR/ca.crt.new" -days "$OT_CA_DAYS" \
      -subj "/O=opentruffle/CN=opentruffle local CA${host:+ ($host)}" \
      -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
      -addext 'keyUsage=critical,keyCertSign,cRLSign' \
      -addext 'subjectKeyIdentifier=hash' \
      -addext 'nameConstraints=critical,permitted;DNS:local,permitted;DNS:localhost,permitted;IP:127.0.0.0/255.0.0.0,permitted;IP:10.0.0.0/255.0.0.0,permitted;IP:172.16.0.0/255.240.0.0,permitted;IP:192.168.0.0/255.255.0.0' \
      2>/dev/null
  ) || ot_die "openssl could not create the LAN CA"
  chmod 0600 "$OT_TLS_DIR/ca.key.new"
  chmod 0644 "$OT_TLS_DIR/ca.crt.new"
  mv -f "$OT_TLS_DIR/ca.key.new" "$OT_TLS_DIR/ca.key"
  mv -f "$OT_TLS_DIR/ca.crt.new" "$OT_TLS_DIR/ca.crt"
}

ot_cert_valid_for() {
  local cert=$1 seconds=$2
  [[ -r "$cert" ]] && openssl x509 -in "$cert" -noout -checkend "$seconds" >/dev/null 2>&1
}

ot_lan_cert_issue() {
  local sans=$1 dir
  dir=$(mktemp -d)
  printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=%s\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n' \
    "$sans" >"$dir/ext.cnf"
  if ! openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout "$dir/server.key" -out "$dir/server.csr" -subj "/O=opentruffle/CN=$OT_LAN_HOSTNAME" 2>/dev/null ||
    ! openssl x509 -req -in "$dir/server.csr" -CA "$OT_TLS_DIR/ca.crt" -CAkey "$OT_TLS_DIR/ca.key" \
      -set_serial "0x$(openssl rand -hex 16)" -days "$OT_CERT_DAYS" -sha256 \
      -extfile "$dir/ext.cnf" -out "$dir/server.crt" 2>/dev/null; then
    rm -rf "$dir"
    ot_die "openssl could not issue the LAN server certificate"
  fi
  if [[ "$(id -u)" == 0 ]]; then
    chown "root:$OT_USER" "$dir/server.key"
  fi
  chmod 0640 "$dir/server.key"
  chmod 0644 "$dir/server.crt"
  mv -f "$dir/server.key" "$OT_TLS_DIR/server.key"
  mv -f "$dir/server.crt" "$OT_TLS_DIR/server.crt"
  printf '%s\n' "$sans" >"$OT_TLS_DIR/server.sans"
  rm -rf "$dir"
}

# Ensure the CA and a server certificate covering the current SANs.
# --if-changed: only reissue when the SANs changed or expiry is near (boot hook).
ot_lan_cert_ensure() {
  local sans
  sans=$(ot_lan_sans)
  if ot_is_dry_run; then
    ot_cert_valid_for "$OT_TLS_DIR/ca.crt" "$OT_CERT_RENEW_SECONDS" ||
      printf '+ openssl: create name-constrained LAN CA %s/ca.{crt,key}\n' "$OT_TLS_DIR"
    printf '+ openssl: issue %s/server.{crt,key} for %s\n' "$OT_TLS_DIR" "$sans"
    return 0
  fi
  [[ -d "$OT_TLS_DIR" ]] || ot_mkdir "$OT_TLS_DIR" 0750 root "$OT_USER"
  local ca_new=0
  if ! ot_cert_valid_for "$OT_TLS_DIR/ca.crt" "$OT_CERT_RENEW_SECONDS" || [[ ! -s "$OT_TLS_DIR/ca.key" ]]; then
    ot_lan_ca_create
    ca_new=1
    ot_ok "LAN CA created ($OT_TLS_DIR/ca.crt); install it on your devices for https://$OT_LAN_HOSTNAME:$OT_PORT_LAN"
  fi
  local old_sans=''
  [[ -r "$OT_TLS_DIR/server.sans" ]] && old_sans=$(<"$OT_TLS_DIR/server.sans")
  if [[ $ca_new == 0 && "$old_sans" == "$sans" ]] && ot_cert_valid_for "$OT_TLS_DIR/server.crt" "$OT_CERT_RENEW_SECONDS"; then
    ot_ok "LAN certificate current ($sans)"
    return 0
  fi
  ot_lan_cert_issue "$sans"
  ot_ok "LAN certificate issued for $sans"
}
