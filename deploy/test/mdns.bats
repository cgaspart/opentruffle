#!/usr/bin/env bats
# The LAN name (O1, §2.2 port 7443): deploy/lib/mdns.sh publishes
# opentruffle.local for every LAN address through Avahi, follows address
# changes, restarts a publisher that died, and reissues the LAN certificate
# (then nudges core to reload it) only when the address set changes.

load helpers

setup() {
  ot_test_root
  ot_load common config control mdns
  ot_stub avahi-publish
  # A publisher stays up until it is stopped, like the real avahi-publish.
  export STUB_BODY_avahi_publish='exec sleep 300'
  IPS_FILE="$BATS_TEST_TMPDIR/ips"
  CERT_LOG="$BATS_TEST_TMPDIR/cert.log"
  CONTROL_LOG="$BATS_TEST_TMPDIR/control.log"
  : >"$CERT_LOG"
  : >"$CONTROL_LOG"
  printf '192.168.1.20\n' >"$IPS_FILE"
  # The address source and the certificate are the seams: no real network or openssl.
  ot_lan_ips() { cat "$IPS_FILE"; }
  ot_lan_cert_ensure() { printf 'issue %s\n' "$(ot_lan_ips | tr '\n' ' ')" >>"$CERT_LOG"; }
  ot_control_request() { printf '%s\n' "$*" >>"$CONTROL_LOG"; }
  export OT_MDNS_POLL_SECONDS=0.2
  export OT_TEST_HOSTNAME=strix-box
  LOOP_PID=
}

teardown() {
  if [[ -n "$LOOP_PID" ]]; then
    kill -TERM "$LOOP_PID" 2>/dev/null || true
    wait "$LOOP_PID" 2>/dev/null || true
  fi
  pkill -f 'sleep 300' 2>/dev/null || true
}

start_loop() {
  ot_mdns_publish_loop opentruffle.local >"$BATS_TEST_TMPDIR/loop.log" 2>&1 3>&- &
  LOOP_PID=$!
}

# Wait up to ~10 s for a shell condition.
eventually() {
  local i
  for ((i = 0; i < 100; i++)); do
    if eval "$1"; then return 0; fi
    sleep 0.1
  done
  echo "timed out waiting for: $1" >&2
  return 1
}

publishes() { grep -c "^avahi-publish --address --no-reverse opentruffle.local $1\$" "$STUB_LOG" || true; }

@test "publishes the name for every LAN address and reissues the certificate when they change" {
  start_loop
  eventually '[ "$(publishes 192.168.1.20)" -ge 1 ]'
  eventually '[ "$(wc -l <"$CERT_LOG")" -eq 1 ]'
  grep -qx 'issue 192.168.1.20 ' "$CERT_LOG"
  grep -qx 'POST /tls/reload  10' "$CONTROL_LOG"

  # Polls with the same addresses neither republish nor reissue.
  sleep 1
  [ "$(publishes 192.168.1.20)" -eq 1 ]
  [ "$(wc -l <"$CERT_LOG")" -eq 1 ]

  # The box moves to another network (and gains a second interface).
  printf '10.0.0.5\n192.168.1.21\n' >"$IPS_FILE"
  eventually '[ "$(publishes 10.0.0.5)" -eq 1 ] && [ "$(publishes 192.168.1.21)" -eq 1 ]'
  eventually '[ "$(wc -l <"$CERT_LOG")" -eq 2 ]'
  grep -qx 'issue 10.0.0.5 192.168.1.21 ' "$CERT_LOG"
  [ "$(wc -l <"$CONTROL_LOG")" -eq 2 ]
  grep -q 'publishing opentruffle.local -> 10.0.0.5 192.168.1.21' "$BATS_TEST_TMPDIR/loop.log"

  # The old address's publisher was stopped: one per current address.
  eventually '[ "$(pgrep -f "sleep 300" | wc -l)" -eq 2 ]'
}

@test "restarts a publisher that died, without reissuing the certificate" {
  start_loop
  eventually '[ "$(publishes 192.168.1.20)" -eq 1 ]'
  eventually 'pgrep -f "sleep 300" >/dev/null'
  pkill -f 'sleep 300'
  eventually '[ "$(publishes 192.168.1.20)" -eq 2 ]'
  [ "$(wc -l <"$CERT_LOG")" -eq 1 ]
}

@test "leaves the name to Avahi when it is the host name, but still follows the certificate" {
  export OT_TEST_HOSTNAME=opentruffle
  start_loop
  eventually '[ "$(wc -l <"$CERT_LOG")" -eq 1 ]'
  sleep 0.5
  [ "$(publishes 192.168.1.20)" -eq 0 ]
  grep -q 'hostname is already opentruffle.local; Avahi publishes it' "$BATS_TEST_TMPDIR/loop.log"
  printf '192.168.1.30\n' >"$IPS_FILE"
  eventually '[ "$(wc -l <"$CERT_LOG")" -eq 2 ]'
  [ "$(publishes 192.168.1.30)" -eq 0 ]
}

@test "keeps publishing when the certificate cannot be reissued, and with no LAN address" {
  ot_lan_cert_ensure() { return 1; }
  start_loop
  eventually '[ "$(publishes 192.168.1.20)" -eq 1 ]'
  grep -q 'could not reissue the LAN certificate for 192.168.1.20; rerun: sudo install.sh lan-cert' \
    "$BATS_TEST_TMPDIR/loop.log"
  [ ! -s "$CONTROL_LOG" ]

  # Unplugged: nothing to publish and nothing to reissue, and the loop goes on.
  : >"$IPS_FILE"
  eventually 'grep -q "publishing opentruffle.local -> <no LAN address>" "$BATS_TEST_TMPDIR/loop.log"'
  kill -0 "$LOOP_PID"
}

@test "stops every publisher on TERM" {
  printf '192.168.1.20\n10.0.0.5\n' >"$IPS_FILE"
  start_loop
  eventually '[ "$(pgrep -f "sleep 300" | wc -l)" -eq 2 ]'
  kill -TERM "$LOOP_PID"
  wait "$LOOP_PID" || true
  LOOP_PID=
  eventually '! pgrep -f "sleep 300" >/dev/null'
}
