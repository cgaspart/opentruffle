# shellcheck shell=bash
# shellcheck disable=SC2034 # globals here are read by the files that source this library
# opentruffle installer: core's local control socket (packages/server/src/control.ts).
#
# Core listens on <data>/run/control.sock (mode 0600, owned by the service
# user, which the installer connects as) and serves, over plain HTTP:
#
#   GET  /status                    {version, profile, profile_error, airgap}
#   POST /profile {profile}         switch through core's supervisor and wait
#   POST /airgap  {on, sync_only}   reconcile Settings with the marker
#
# With core running, `install.sh profile` and `install.sh airgap` go through
# this channel, so core's own flows do the work (model and memory checks,
# rollback, Settings) and core keeps running. When core is down, or a release
# without the socket runs, they fall back to acting on the files and units
# directly (and restarting core if it runs).

: "${OT_CONTROL_SOCKET:=$OT_DATA/run/control.sock}"
# How long a profile switch may take: stopping the old chat engine, loading
# the new model (Gufo max reads ~60 GB) and the supervisor's health wait.
: "${OT_CONTROL_PROFILE_TIMEOUT:=1800}"
: "${OT_CONTROL_TIMEOUT:=120}"

# Exit status of ot_control_request when core cannot be reached at all.
OT_CONTROL_UNREACHABLE=3

# Set by ot_control_request: the HTTP status of the last answer (0 if none).
OT_CONTROL_STATUS=0

# ot_control_request METHOD PATH [JSON_BODY] [TIMEOUT_SECONDS]
# Prints the response body. Returns 0 on a 2xx answer, 1 on any other HTTP
# answer (the body carries core's {"error":{"code","message"}}) and
# $OT_CONTROL_UNREACHABLE when nothing answers on the socket (no socket, core
# stopped, a release that predates the socket).
ot_control_request() {
  local method=$1 path=$2 body=${3:-} timeout=${4:-$OT_CONTROL_TIMEOUT}
  local out rc status
  OT_CONTROL_STATUS=0
  local -a args=(-sS --unix-socket "$OT_CONTROL_SOCKET" --max-time "$timeout" -X "$method"
    -H 'accept: application/json' -w '\n%{http_code}')
  if [[ -n "$body" ]]; then
    args+=(-H 'content-type: application/json' --data-binary "$body")
  fi
  local -a runner=()
  # The socket lies in the service user's directory: connect as that user, so
  # a link it planted there cannot make root talk to another (root-only) socket.
  if ot__as_user_for "$OT_CONTROL_SOCKET"; then
    runner=(runuser -u "$OT_USER" --)
  fi
  rc=0
  # The host part is ignored on a Unix socket; core's control app routes on the path.
  out=$(cd / && ${runner[@]+"${runner[@]}"} curl "${args[@]}" "http://localhost$path" 2>/dev/null) || rc=$?
  status=${out##*$'\n'}
  out=${out%"$status"}
  out=${out%$'\n'}
  if [[ $rc != 0 || ! "$status" =~ ^[0-9]{3}$ || "$status" == 000 ]]; then
    # 7: cannot connect (stale socket), 52/56: connection closed, 28: timeout
    # after connecting. Only a timeout means core may still be working on it.
    if [[ $rc == 28 ]]; then
      ot_warn "core did not answer $method $path within ${timeout}s"
      return 1
    fi
    return "$OT_CONTROL_UNREACHABLE"
  fi
  OT_CONTROL_STATUS=$status
  printf '%s' "$out"
  [[ "$status" == 2* ]]
}

# The message of core's error body ({"error":{"message"}}), else the raw text.
ot_control_error_message() {
  local body=$1 msg
  msg=$(jq -r '.error.message // empty' <<<"$body" 2>/dev/null || true)
  printf '%s' "${msg:-${body:-no answer}}"
}

# Whether core answers on its control socket (a read-only probe, also in
# dry-run mode).
ot_control_available() {
  ot_control_request GET /status '' 10 >/dev/null
}

# Ask the running core to switch to PROFILE and wait for the result.
# Returns 0 when core switched, 1 when it refused or the switch failed (core
# rolled back; the message is printed), $OT_CONTROL_UNREACHABLE when core
# cannot be asked.
ot_control_profile() {
  local profile=$1 body rc=0
  if ot_is_dry_run; then
    printf '+ POST /profile {"profile":"%s"} on %s (core switches the engines)\n' "$profile" "$OT_CONTROL_SOCKET"
    return 0
  fi
  body=$(ot_control_request POST /profile "{\"profile\":\"$profile\"}" "$OT_CONTROL_PROFILE_TIMEOUT") || rc=$?
  case $rc in
    0) return 0 ;;
    "$OT_CONTROL_UNREACHABLE") return "$OT_CONTROL_UNREACHABLE" ;;
  esac
  ot_err "core could not switch to the $profile profile: $(ot_control_error_message "$body")"
  return 1
}

# Tell the running core that the air-gap marker changed (the caller already
# wrote or removed it and ran the unit). Returns like ot_control_profile.
ot_control_airgap_sync() {
  local on=$1 body rc=0
  if ot_is_dry_run; then
    printf '+ POST /airgap {"on":%s,"sync_only":true} on %s\n' "$on" "$OT_CONTROL_SOCKET"
    return 0
  fi
  body=$(ot_control_request POST /airgap "{\"on\":$on,\"sync_only\":true}") || rc=$?
  case $rc in
    0) return 0 ;;
    "$OT_CONTROL_UNREACHABLE") return "$OT_CONTROL_UNREACHABLE" ;;
  esac
  ot_warn "core did not take the air-gap change: $(ot_control_error_message "$body")"
  return 1
}
