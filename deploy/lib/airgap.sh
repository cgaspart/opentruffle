#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle air-gap mode helpers (spec §6.3).
#
# Library (sourced by install.sh) and a small entry point used by
# opentruffle-airgap-status.service:
#   airgap.sh status-json OUT    write {"loaded","packets","bytes","checked_at"} to OUT

OT_AIRGAP_FAMILY=inet
OT_AIRGAP_TABLE=opentruffle_airgap
OT_AIRGAP_COUNTER=drops
: "${OT_AIRGAP_TEST_TARGET:=1.1.1.1}"

ot_airgap_marker() { printf '%s/airgap.on' "$OT_DATA"; }

# nft wrapper (overridden in tests).
ot_nft() { nft "$@"; }

# JSON snapshot of the drop counter. Never fails: an absent table reports loaded=false.
ot_airgap_status_json() {
  local json packets=0 bytes=0 loaded=false
  if json=$(ot_nft -j list counter "$OT_AIRGAP_FAMILY" "$OT_AIRGAP_TABLE" "$OT_AIRGAP_COUNTER" 2>/dev/null); then
    packets=$(jq '[.nftables[]? | .counter? // empty | .packets] | first // 0' <<<"$json" 2>/dev/null || echo 0)
    bytes=$(jq '[.nftables[]? | .counter? // empty | .bytes] | first // 0' <<<"$json" 2>/dev/null || echo 0)
    loaded=true
  fi
  [[ "$packets" =~ ^[0-9]+$ ]] || packets=0
  [[ "$bytes" =~ ^[0-9]+$ ]] || bytes=0
  printf '{"loaded":%s,"packets":%s,"bytes":%s,"checked_at":%s}\n' "$loaded" "$packets" "$bytes" "$(($(date +%s) * 1000))"
}

ot_airgap_write_status() {
  local out=$1 tmp
  tmp=$(mktemp "$(dirname "$out")/.status.XXXXXX")
  ot_airgap_status_json >"$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$out"
}

# The marker file is the authority for air-gap mode: the root unit loads the
# rules at boot from it, and core reads it at startup to reconcile its
# settings (Settings → Privacy shows the marker's state). Core toggles it
# through polkit; the shell commands below do the same and then tell a running
# core over its control socket (POST /airgap with sync_only: core only
# reconciles Settings and the features air-gap turns off, without a restart).
# A core that cannot be asked (a release without the socket) is restarted so
# it reads the marker; a stopped core reads it when it starts.
ot_airgap_core_resync() {
  local on=$1 rc=0
  ot_core_running || return 0
  ot_control_airgap_sync "$on" || rc=$?
  case $rc in
    0) ot_ok "core updated Settings (air-gap $([[ "$on" == true ]] && echo on || echo off))" ;;
    *)
      ot_info "restarting core so it picks up the air-gap change"
      ot_user_systemctl restart opentruffle-core.service || ot_warn "could not restart core; restart it to update Settings"
      ;;
  esac
}

ot_airgap_on() {
  : | ot_write_file "$(ot_airgap_marker)" 0644 "$OT_USER" "$OT_USER" || ot_die "cannot write $(ot_airgap_marker)"
  ot_run systemctl start opentruffle-airgap.service
  if ot_have tailscale; then
    ot_run tailscale down || ot_warn "tailscale down failed (is tailscaled running?)"
  fi
  ot_airgap_core_resync true
  ot_ok "air-gap mode on: egress from uid $OT_USER is dropped except loopback and private ranges"
}

ot_airgap_off() {
  ot_rm_file "$(ot_airgap_marker)"
  ot_run systemctl stop opentruffle-airgap.service
  ot_airgap_core_resync false
  ot_ok "air-gap mode off (re-enable remote access from Settings if you use it)"
}

# Show the counters and prove that egress from the service user is blocked.
ot_airgap_verify() {
  local before loaded before_packets after after_packets
  before=$(ot_airgap_status_json)
  printf '%s\n' "$before"
  loaded=$(jq -r .loaded <<<"$before" 2>/dev/null || echo false)
  before_packets=$(jq -r .packets <<<"$before" 2>/dev/null || echo 0)
  if [[ "$loaded" != true ]]; then
    ot_err "air-gap nftables table is not loaded"
    return 1
  fi
  if ! id -u "$OT_USER" >/dev/null 2>&1; then
    ot_warn "user $OT_USER does not exist"
    return 1
  fi
  if runuser -u "$OT_USER" -- curl -sS -o /dev/null --max-time 5 "https://$OT_AIRGAP_TEST_TARGET" 2>/dev/null; then
    ot_err "test connect to $OT_AIRGAP_TEST_TARGET:443 as $OT_USER SUCCEEDED; air-gap is not effective"
    return 1
  fi
  after=$(ot_airgap_status_json)
  after_packets=$(jq -r .packets <<<"$after" 2>/dev/null || echo 0)
  if ((after_packets <= before_packets)); then
    ot_err "test connect failed, but the air-gap drop counter did not increase ($before_packets -> $after_packets)"
    return 1
  fi
  ot_ok "test connect to $OT_AIRGAP_TEST_TARGET:443 as $OT_USER was dropped by nftables ($before_packets -> $after_packets packets)"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  # shellcheck source=deploy/lib/common.sh
  source "$(dirname "$(readlink -f "$0")")/common.sh"
  case "${1:-}" in
    status-json)
      [[ -n "${2:-}" ]] || ot_die "usage: airgap.sh status-json OUT"
      ot_airgap_write_status "$2"
      ;;
    *) ot_die "usage: airgap.sh status-json OUT" ;;
  esac
fi
