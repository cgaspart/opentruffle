#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# Publishes NAME (opentruffle.local) as an mDNS address record for every LAN
# IPv4 address and follows address changes (opentruffle-lan-mdns.service).
#   mdns.sh publish NAME

: "${OT_MDNS_POLL_SECONDS:=30}"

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

ot_mdns_publish_loop() {
  local name=$1 host current='' ips ip
  host=$(ot_short_hostname || true)
  if [[ -n "$host" && "$host.local" == "$name" ]]; then
    ot_info "hostname is already $name; Avahi publishes it"
    exec sleep infinity
  fi
  trap 'ot_mdns_stop_all; exit 0' TERM INT
  trap 'ot_mdns_stop_all' EXIT
  while true; do
    ips=$(ot_lan_ips | tr '\n' ' ')
    if [[ "$ips" != "$current" ]] || ! ot_mdns_all_alive; then
      ot_mdns_stop_all
      for ip in $ips; do
        avahi-publish --address --no-reverse "$name" "$ip" &
        OT_MDNS_PIDS+=("$!")
      done
      current=$ips
      ot_info "publishing $name -> ${ips:-<no LAN address>}"
    fi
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
  case "${1:-}" in
    publish) ot_mdns_publish_loop "${2:-opentruffle.local}" ;;
    *) ot_die "usage: mdns.sh publish NAME" ;;
  esac
fi
