#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# Publishes NAME (opentruffle.local) as an mDNS address record for every LAN
# IPv4 address and follows address changes (opentruffle-lan-mdns.service, as
# root). When the address set changes, the LAN server certificate is reissued
# for the new addresses (its SANs list them; ot_lan_cert_ensure does nothing
# when they are unchanged) and core is asked to load it at once over its
# control socket (POST /tls/reload). Core also watches the certificate files
# and reloads them by itself within 30 s, so a missed nudge only delays it;
# https://NAME keeps working meanwhile, since NAME is always in the SANs.
#   mdns.sh publish NAME

: "${OT_MDNS_POLL_SECONDS:=30}"
# Re-check certificate expiry periodically even when LAN IPs never change (static-IP boxes).
: "${OT_MDNS_CERT_CHECK_SECONDS:=86400}"

OT_MDNS_PIDS=()

ot_mdns_stop_all() {
  local pid
  for pid in "${OT_MDNS_PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
  for pid in "${OT_MDNS_PIDS[@]}"; do
    wait "$pid" 2>/dev/null || true
  done
  OT_MDNS_PIDS=()
}

ot_mdns_all_alive() {
  local pid
  for pid in "${OT_MDNS_PIDS[@]}"; do
    kill -0 "$pid" 2>/dev/null || return 1
  done
  return 0
}

# Reissue the LAN certificate for the current addresses, then have core load
# it. Never fatal: the name keeps being published even when openssl fails, and
# core picks the files up by itself when its control socket does not answer.
ot_mdns_cert_refresh() {
  local ips=$1
  [[ -n "${ips// /}" ]] || return 0
  if ! (ot_lan_cert_ensure) >&2; then
    ot_warn "could not reissue the LAN certificate for ${ips% }; rerun: sudo install.sh lan-cert"
    return 0
  fi
  if declare -F ot_control_request >/dev/null; then
    ot_control_request POST /tls/reload '' 10 >/dev/null 2>&1 || true
  fi
}

ot_mdns_publish_loop() {
  local name=$1 host current='' ips ip publish=1 last_cert_check=0 now=0
  host=$(ot_short_hostname || true)
  if [[ -n "$host" && "$host.local" == "$name" ]]; then
    # Avahi publishes the host name itself; only the certificate follows the addresses.
    ot_info "hostname is already $name; Avahi publishes it"
    publish=0
  fi
  trap 'ot_mdns_stop_all; exit 0' TERM INT
  trap 'ot_mdns_stop_all' EXIT
  while true; do
    ips=$(ot_lan_ips | tr '\n' ' ')
    now=$(ot_now)
    if [[ "$ips" != "$current" ]] || ((now - last_cert_check >= OT_MDNS_CERT_CHECK_SECONDS)); then
      ot_mdns_cert_refresh "$ips"
      last_cert_check=$now
    fi
    if [[ $publish == 1 ]] && { [[ "$ips" != "$current" ]] || ! ot_mdns_all_alive; }; then
      ot_mdns_stop_all
      for ip in $ips; do
        avahi-publish --address --no-reverse "$name" "$ip" &
        OT_MDNS_PIDS+=("$!")
      done
      ot_info "publishing $name -> ${ips:-<no LAN address>}"
    fi
    current=$ips
    sleep "$OT_MDNS_POLL_SECONDS" &
    wait "$!" || true
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  _ot_lib=$(dirname "$(readlink -f "$0")")
  # shellcheck source=deploy/lib/common.sh
  source "$_ot_lib/common.sh"
  # shellcheck source=deploy/lib/config.sh
  source "$_ot_lib/config.sh"
  # shellcheck source=deploy/lib/control.sh
  source "$_ot_lib/control.sh"
  case "${1:-}" in
    publish) ot_mdns_publish_loop "${2:-opentruffle.local}" ;;
    *) ot_die "usage: mdns.sh publish NAME" ;;
  esac
fi
