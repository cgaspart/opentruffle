#!/usr/bin/env bash
# Entry point of the ot-browser image (deploy/containers/browser.Containerfile).
#
#   ot-browser          start the X display, the VNC server, websockify/noVNC and the control
#                       server; exit (so systemd restarts the container) when any of them dies
#   ot-browser health   exit 0 when the control server and websockify answer
#
# Ports inside the container: 7305 control server (bearer token), 7306 websockify + noVNC
# static files. The Quadlet publishes both on loopback only; core proxies the VNC stream
# behind its own auth.
#
# The VNC stream needs a token only core knows: x11vnc listens on a unix socket only (no TCP
# port a web page in the container's Chromium could reach), and websockify connects a WebSocket
# to it only when the request carries `?token=<vncToken(control token)>` (TokenFile plugin), which
# core's /api/browser/vnc/websockify proxy adds after its own auth. Chromium's managed policy
# also blocks pages from loading the container's loopback addresses.
set -euo pipefail

: "${DISPLAY:=:99}"
: "${OT_BROWSER_PORT:=7305}"
: "${OT_NOVNC_PORT:=7306}"
: "${OT_BROWSER_SCREEN:=1280x900x24}"
: "${HOME:=/tmp/ot-browser}"
: "${OT_VNC_DIR:=/tmp/ot-vnc}"
export DISPLAY HOME OT_BROWSER_PORT

probe() {
  node -e '
    const [port, path, ok] = process.argv.slice(1);
    fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) })
      .then((r) => process.exit(ok.split(",").includes(String(r.status)) ? 0 : 1), () => process.exit(1));
  ' "$@"
}

if [[ "${1:-}" == health ]]; then
  # /health needs the control token; any answer from the server (401 without it) means it is up.
  probe "$OT_BROWSER_PORT" /health 200,401
  probe "$OT_NOVNC_PORT" /vnc.html 200
  exit 0
fi

mkdir -p "$HOME" /tmp/.X11-unix
pids=()
stop() {
  local code=${1:-0}
  trap - TERM INT
  # The control server closes every browser (flushing cookies to the profiles) on SIGTERM.
  for pid in "${pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
  wait || true
  exit "$code"
}
trap 'stop 0' TERM INT

display_num=${DISPLAY#:}
display_num=${display_num%%.*}
rm -f "/tmp/.X${display_num}-lock" "/tmp/.X11-unix/X${display_num}"
Xvfb "$DISPLAY" -screen 0 "$OT_BROWSER_SCREEN" -nolisten tcp -ac &
pids+=($!)
for _ in $(seq 1 100); do
  [[ -S "/tmp/.X11-unix/X${display_num}" ]] && break
  sleep 0.1
done
[[ -S "/tmp/.X11-unix/X${display_num}" ]] || { echo "ot-browser: Xvfb did not start" >&2; exit 1; }

mkdir -p "$OT_VNC_DIR"
chmod 0700 "$OT_VNC_DIR"
vnc_socket="$OT_VNC_DIR/x11vnc.sock"
vnc_tokens="$OT_VNC_DIR/tokens"
rm -f "$vnc_socket"
node /opt/ot-browser/container/main.js vnc-token-file "$vnc_tokens" "$vnc_socket"

# -rfbport 0: no TCP listener at all; the unix socket is reachable only through websockify.
x11vnc -display "$DISPLAY" -rfbport 0 -unixsock "$vnc_socket" -forever -shared -nopw -quiet -noxdamage &
pids+=($!)
websockify --web /usr/share/novnc --token-plugin TokenFile --token-source "$vnc_tokens" \
  "0.0.0.0:${OT_NOVNC_PORT}" &
pids+=($!)
node /opt/ot-browser/container/main.js &
pids+=($!)

# Any process exiting ends the container; systemd (Restart=always) brings it back.
set +e
wait -n
code=$?
echo "ot-browser: a service exited ($code); stopping" >&2
stop 1
