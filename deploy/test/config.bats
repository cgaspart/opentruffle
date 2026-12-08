#!/usr/bin/env bats
# opentruffle.toml, sealed secrets, VAPID keys and the LAN local CA (§6.1 step 7).

load helpers

setup() {
  ot_test_root
  ot_load common config
  export OT_TEST_IP_ADDR_OUTPUT
  OT_TEST_IP_ADDR_OUTPUT=$(cat "$FIXTURES/ip-addr.txt")
  export OT_TEST_HOSTNAME=strixbox
}

@test "toml: rendered with the profile, ports, TLS paths and podman socket" {
  run ot_render_toml lean true "" 991
  [[ "$output" == *'profile = "lean"'* ]]
  [[ "$output" == *"data_dir = \"$OT_DATA\""* ]]
  [[ "$output" == *'port = 7300'* ]]
  [[ "$output" == *'port = 7443'* ]]
  [[ "$output" == *"cert_file = \"$OT_TLS_DIR/server.crt\""* ]]
  [[ "$output" == *'socket = "/run/user/991/podman/podman.sock"'* ]]
  [[ "$output" != *'[dream]'* ]]
}

@test "toml: --no-dream seeds dream.enabled = false" {
  run ot_render_toml standard true false 991
  [[ "$output" == *$'[dream]\n# Seeds the Dream settings at first boot only; change them in Settings afterwards.\nenabled = false'* ]]
}

@test "toml: root key replacement leaves section keys alone" {
  input=$'# c\nprofile = "standard"\ndata_dir = "/x"\n\n[engines]\nprofile = "not-root"\n'
  run ot_toml_set_root_key profile '"max"' <<<"$input"
  [ "${lines[1]}" = 'profile = "max"' ]
  [[ "$output" == *'profile = "not-root"'* ]]
  [ "$(grep -c '^profile = ' <<<"$output")" -eq 2 ]
}

@test "toml: a missing root key is inserted before the first section" {
  run ot_toml_set_root_key profile '"turbo"' <<<$'data_dir = "/x"\n[lan]\nenabled = true'
  [ "${lines[0]}" = 'data_dir = "/x"' ]
  [ "${lines[1]}" = 'profile = "turbo"' ]
  [ "${lines[2]}" = '[lan]' ]
}

@test "config write keeps an existing file and only switches the profile when asked" {
  ot_config_write standard true "" 0
  grep -q 'profile = "standard"' "$OT_CONFIG_FILE"
  echo '# user edit' >>"$OT_CONFIG_FILE"
  ot_config_write turbo true "" 0
  grep -q 'profile = "standard"' "$OT_CONFIG_FILE"
  ot_config_write turbo true "" 1
  grep -q 'profile = "turbo"' "$OT_CONFIG_FILE"
  grep -q '# user edit' "$OT_CONFIG_FILE"
  [ "$(ot_config_profile)" = turbo ]
  [ "$(stat -c %a "$OT_CONFIG_FILE")" = 640 ]
}

@test "config profile defaults to standard without a config file" {
  [ "$(ot_config_profile)" = standard ]
}

@test "release repository: OT_GITHUB_REPO, else [updates] repo, else upstream; recorded in the toml" {
  ot_load release
  unset OT_GITHUB_REPO OT_RELEASE_BASE_URL OT_RELEASE_LATEST_URL
  [ "$(ot_github_repo)" = opentruffle/opentruffle ]
  run ot_render_toml standard true "" 991
  [[ "$output" == *$'channel = "stable"\n# GitHub repository (owner/name) whose signed releases core and install.sh use.\nrepo = "opentruffle/opentruffle"'* ]]

  # A fork's install records its repository; later commands follow the config.
  OT_GITHUB_REPO=me/opentruffle-fork ot_config_write standard true "" 0
  [ "$(ot_toml_get updates repo)" = me/opentruffle-fork ]
  [ "$(ot_github_repo)" = me/opentruffle-fork ]
  [ "$(ot_release_latest_url)" = https://api.github.com/repos/me/opentruffle-fork/releases/latest ]
  [ "$(ot_release_url 1.2.3)" = https://github.com/me/opentruffle-fork/releases/download/v1.2.3/opentruffle-1.2.3-linux-x64.tar.zst ]

  # The environment wins for one command; ot_config_sync_repo records it.
  [ "$(OT_GITHUB_REPO=other/repo ot_github_repo)" = other/repo ]
  [ "$(ot_toml_get updates repo)" = me/opentruffle-fork ]
  OT_GITHUB_REPO=other/repo ot_config_sync_repo
  [ "$(ot_toml_get updates repo)" = other/repo ]
  grep -q 'channel = "stable"' "$OT_CONFIG_FILE"
  # Rerunning the install with the same repository changes nothing.
  OT_GITHUB_REPO=other/repo ot_config_write standard true "" 0
  [ "$(grep -c '^repo = ' "$OT_CONFIG_FILE")" -eq 1 ]

  # Mirrors and tests override the URLs outright.
  [ "$(OT_RELEASE_BASE_URL=file:///mirror ot_release_url 1.2.3)" = file:///mirror/v1.2.3/opentruffle-1.2.3-linux-x64.tar.zst ]
}

@test "release repository: a malformed value is refused before anything is written" {
  run env OT_GITHUB_REPO='bad repo' bash -c "source '$DEPLOY_DIR/lib/common.sh'; source '$DEPLOY_DIR/lib/config.sh'; ot_config_write standard true '' 0"
  [ "$status" -eq 1 ]
  [[ "$output" == *"invalid GitHub repository 'bad repo'"* ]]
  [ ! -e "$OT_CONFIG_FILE" ]
  for bad in 'owner' 'a/b/c' 'owner/..' 'own_er/x' '-x/../y'; do
    run ot_valid_github_repo "$bad"
    [ "$status" -ne 0 ] || { echo "accepted $bad"; false; }
  done
  ot_valid_github_repo opentruffle/opentruffle
  ot_valid_github_repo Some-Owner/repo.name_2
}

@test "private IPv4 detection" {
  ot_ip_is_private 10.1.2.3
  ot_ip_is_private 172.16.0.1
  ot_ip_is_private 172.31.255.255
  ot_ip_is_private 192.168.1.1
  run ! ot_ip_is_private 172.32.0.1
  run ! ot_ip_is_private 100.101.102.103
  run ! ot_ip_is_private 8.8.8.8
  run ! ot_ip_is_private not.an.ip.addr
}

@test "LAN addresses skip tailscale, podman, docker and public addresses" {
  run ot_lan_ips
  [ "${lines[*]}" = "10.0.0.17 172.20.5.6 192.168.1.42" ]
}

@test "certificate SANs cover opentruffle.local, the host name and the LAN" {
  [ "$(ot_lan_sans)" = "DNS:opentruffle.local,DNS:strixbox.local,DNS:localhost,IP:127.0.0.1,IP:10.0.0.17,IP:172.20.5.6,IP:192.168.1.42" ]
  OT_TEST_HOSTNAME=opentruffle
  [ "$(ot_lan_sans)" = "DNS:opentruffle.local,DNS:localhost,IP:127.0.0.1,IP:10.0.0.17,IP:172.20.5.6,IP:192.168.1.42" ]
}

@test "LAN CA and server certificate: chain verifies, SANs and constraints are right" {
  ot_lan_cert_ensure
  [ -f "$OT_TLS_DIR/ca.crt" ] && [ -f "$OT_TLS_DIR/ca.key" ]
  [ "$(stat -c %a "$OT_TLS_DIR/ca.key")" = 600 ]
  [ "$(stat -c %a "$OT_TLS_DIR/server.key")" = 640 ]
  openssl verify -CAfile "$OT_TLS_DIR/ca.crt" "$OT_TLS_DIR/server.crt"
  text=$(openssl x509 -in "$OT_TLS_DIR/server.crt" -noout -text)
  [[ "$text" == *"DNS:opentruffle.local"* ]]
  [[ "$text" == *"IP Address:192.168.1.42"* ]]
  [[ "$text" == *"TLS Web Server Authentication"* ]]
  [[ "$text" != *"100.101.102.103"* ]]
  ca=$(openssl x509 -in "$OT_TLS_DIR/ca.crt" -noout -text)
  [[ "$ca" == *"Name Constraints: critical"* ]]
  [[ "$ca" == *"CA:TRUE, pathlen:0"* ]]
  # Apple's 825-day limit for server certificates.
  openssl x509 -in "$OT_TLS_DIR/server.crt" -noout -checkend $((824 * 86400))
  run ! openssl x509 -in "$OT_TLS_DIR/server.crt" -noout -checkend $((826 * 86400))
}

@test "LAN certificate is reissued only when the addresses change" {
  ot_lan_cert_ensure
  serial1=$(openssl x509 -in "$OT_TLS_DIR/server.crt" -noout -serial)
  ca1=$(openssl x509 -in "$OT_TLS_DIR/ca.crt" -noout -fingerprint)
  ot_lan_cert_ensure
  [ "$(openssl x509 -in "$OT_TLS_DIR/server.crt" -noout -serial)" = "$serial1" ]
  OT_TEST_IP_ADDR_OUTPUT="2: enp191s0    inet 192.168.1.77/24 scope global enp191s0"
  ot_lan_cert_ensure
  [ "$(openssl x509 -in "$OT_TLS_DIR/server.crt" -noout -serial)" != "$serial1" ]
  [ "$(openssl x509 -in "$OT_TLS_DIR/ca.crt" -noout -fingerprint)" = "$ca1" ]
  openssl x509 -in "$OT_TLS_DIR/server.crt" -noout -text | grep -q 'IP Address:192.168.1.77'
}

@test "LAN certificate in dry-run only describes the change" {
  OT_DRY_RUN=1
  run ot_lan_cert_ensure
  [[ "$output" == *"+ openssl: create name-constrained LAN CA"* ]]
  [ ! -e "$OT_TLS_DIR/ca.crt" ]
}

@test "hex to binary conversion" {
  [ "$(ot_hex_to_bin <<<'48:65 6c6c6f' )" = Hello ]
}

@test "VAPID keys: 65-byte uncompressed public point and 32-byte private key" {
  json=$(ot_vapid_generate)
  pub=$(jq -r .public_key <<<"$json")
  priv=$(jq -r .private_key <<<"$json")
  [[ "$pub" =~ ^[A-Za-z0-9_-]+$ ]]
  [[ "$priv" =~ ^[A-Za-z0-9_-]+$ ]]
  b64() {
    local s=${1//-/+}
    s=${s//_//}
    while ((${#s} % 4)); do s+='='; done
    openssl base64 -d -A <<<"$s"
  }
  [ "$(b64 "$pub" | wc -c)" -eq 65 ]
  [ "$(b64 "$pub" | head -c 1 | od -An -tx1 | tr -d ' ')" = 04 ]
  [ "$(b64 "$priv" | wc -c)" -eq 32 ]
  [ "$(jq -r .subject <<<"$json")" = "mailto:admin@opentruffle.local" ]
  [ "$(ot_vapid_generate | jq -r .public_key)" != "$pub" ]
}

@test "VAPID private key normalization preserves short scalars and rejects zero keys" {
  # 62-hex-char scalar (leading 0x00 omitted by OpenSSL) must be left-padded, not wiped to zeros.
  short=$(printf 'ab%.0s' {1..31})
  [ "$(ot_vapid_normalize_priv "$short")" = "00$short" ]
  # 66-hex-char scalar (leading 0x00 sign byte added by OpenSSL) strips only the extra prefix byte.
  padded="00$(printf 'cd%.0s' {1..32})"
  [ "$(ot_vapid_normalize_priv "$padded")" = "$(printf 'cd%.0s' {1..32})" ]
  # All-zero key is rejected.
  run ot_vapid_normalize_priv "$(printf '00%.0s' {1..32})"
  [ "$status" -eq 1 ]
}

@test "secrets are sealed with systemd-creds for the service user" {
  ot_stub systemd-creds
  STUB_BODY_systemd_creds='cat >/dev/null; printf sealed'
  export STUB_BODY_systemd_creds
  ot_vault_key_ensure
  [ "$(cat "$OT_VAULT_CRED")" = sealed ]
  [ "$(stat -c %a "$OT_VAULT_CRED")" = 640 ]
  run stub_calls
  [[ "${lines[0]}" == "systemd-creds encrypt --with-key=auto --uid=$OT_USER --name=vault - -" ]]
  # An existing key is kept unless forced (factory reset).
  ot_vault_key_ensure
  [ "$(wc -l <"$STUB_LOG")" -eq 1 ]
  ot_vault_key_ensure 1
  [ "$(wc -l <"$STUB_LOG")" -eq 2 ]
}

@test "sealing falls back to the host key when auto is rejected" {
  ot_stub systemd-creds
  STUB_BODY_systemd_creds='cat >/dev/null; case "$*" in *with-key=auto*) exit 1 ;; esac; printf sealed'
  export STUB_BODY_systemd_creds
  run ot_vapid_ensure
  [ "$status" -eq 0 ]
  [[ "$output" == *"retrying with the host key"* ]]
  grep -q -- '--with-key=host --uid' "$STUB_LOG"
  [ "$(cat "$OT_VAPID_CRED")" = sealed ]
}

@test "toml: --public-url records server.public_url; a malformed one is refused" {
  OT_PUBLIC_URL=https://box.example.com/ run ot_render_toml standard true "" 991
  [ "$status" -eq 0 ]
  [[ "$output" == *$'[server]\nhost = "127.0.0.1"\nport = 7300\n# Public https URL: OAuth redirects and the OAuth client metadata document.\npublic_url = "https://box.example.com"\n\n[lan]'* ]]
  run ot_render_toml standard true "" 991
  [[ "$output" != *'public_url'* ]]
  ot_valid_public_url https://box.example.com:8443
  run ! ot_valid_public_url http://box.example.com
  run ! ot_valid_public_url 'https://box.example.com/path'
  run ! ot_valid_public_url 'https://user@box.example.com'
  run env OT_PUBLIC_URL='http://insecure' bash -c "source '$DEPLOY_DIR/lib/common.sh'; source '$DEPLOY_DIR/lib/config.sh'; ot_config_write standard true '' 0"
  [ "$status" -ne 0 ]
  [ ! -f "$OT_CONFIG_FILE" ]
}

@test "config write: an existing config picks up a new --public-url once" {
  ot_config_write standard true "" 0
  [ -z "$(ot_toml_get server public_url 2>/dev/null || true)" ]
  OT_PUBLIC_URL=https://box.example.com ot_config_write standard true "" 0
  [ "$(ot_toml_get server public_url)" = https://box.example.com ]
  [ "$(ot_toml_get server port)" = 7300 ]
  OT_PUBLIC_URL=https://box.example.com ot_config_write standard true "" 0
  [ "$(grep -c '^public_url = ' "$OT_CONFIG_FILE")" -eq 1 ]
}

@test "config write: --oauth-client-metadata lands in the core env file" {
  ot_valid_oauth_client_metadata auto
  ot_valid_oauth_client_metadata on
  ot_valid_oauth_client_metadata off
  ot_valid_oauth_client_metadata https://box.tail1234.ts.net/api/oauth/client-metadata.json
  run ! ot_valid_oauth_client_metadata http://box.example.com/x
  run ! ot_valid_oauth_client_metadata 'https://box.example.com/a b'
  run ! ot_valid_oauth_client_metadata yes
  ot_config_write standard true "" 0
  [ ! -e "$OT_CORE_ENV_FILE" ]
  OT_OAUTH_CLIENT_METADATA=on ot_config_write standard true "" 0
  [ "$(ot_env_get "$OT_CORE_ENV_FILE" OT_OAUTH_CLIENT_METADATA_URL)" = on ]
  [ "$(stat -c %a "$OT_CORE_ENV_FILE")" = 640 ]
  OT_OAUTH_CLIENT_METADATA=off ot_config_write standard true "" 0
  [ "$(ot_env_get "$OT_CORE_ENV_FILE" OT_OAUTH_CLIENT_METADATA_URL)" = off ]
  [ "$(grep -c '^OT_OAUTH_CLIENT_METADATA_URL=' "$OT_CORE_ENV_FILE")" -eq 1 ]
  run env OT_OAUTH_CLIENT_METADATA=maybe bash -c "source '$DEPLOY_DIR/lib/common.sh'; source '$DEPLOY_DIR/lib/config.sh'; ot_core_env_sync"
  [ "$status" -ne 0 ]
  grep -qx 'EnvironmentFile=-/etc/opentruffle/core.env' "$DEPLOY_DIR/systemd/opentruffle-core.service"
}
