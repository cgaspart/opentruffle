# ghcr.io/opentruffle/browser:<version> (spec §4.10, A16)
#
# The local browser: agent-browser 0.45.0 driving Debian's Chromium, one persistent profile per
# site or account on the browser-profiles volume, plus Xvfb + x11vnc + websockify/noVNC for the
# sign-in handoff. Core talks to the control server (packages/browser/src/container) with the
# token in <profiles>/.control-token. Build from the repository root:
#
#   podman build -f deploy/containers/browser.Containerfile -t ghcr.io/opentruffle/browser:<version> .
#
# The control server imports only node built-ins (checked by packages/browser/test/driver.test.ts),
# so the build stage compiles just those files and the image carries no node_modules of ours.

ARG NODE_IMAGE=docker.io/library/node:22.23.2-trixie-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN npm install --global --no-fund --no-audit typescript@7.0.2 @types/node@22.20.7
COPY tsconfig.base.json ./
RUN printf '{ "type": "module" }\n' > package.json
COPY packages/browser/src/driver.ts packages/browser/src/agent-browser.ts packages/browser/src/
COPY packages/browser/src/container/main.ts packages/browser/src/container/server.ts packages/browser/src/container/
RUN printf '%s\n' \
      '{ "extends": "./tsconfig.base.json",' \
      '  "compilerOptions": { "rootDir": "packages/browser/src", "outDir": "/out", "declaration": false,' \
      '    "declarationMap": false, "sourceMap": false, "typeRoots": ["/usr/local/lib/node_modules/@types"] },' \
      '  "files": ["packages/browser/src/container/main.ts"] }' > tsconfig.json \
    && tsc -p tsconfig.json \
    && printf '{ "type": "module" }\n' > /out/package.json \
    && test -f /out/container/main.js

FROM ${NODE_IMAGE}
LABEL org.opencontainers.image.title="opentruffle browser" \
      org.opencontainers.image.description="agent-browser + Chromium with a noVNC sign-in view for opentruffle" \
      org.opencontainers.image.source="https://github.com/opentruffle/opentruffle" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       chromium fonts-liberation fonts-noto-color-emoji fonts-noto-cjk ca-certificates \
       xvfb x11vnc novnc websockify procps \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sf vnc.html /usr/share/novnc/index.html
# Pages may not load the container's own loopback services (the control server, websockify),
# host-gateway names (host.containers.internal, *.internal), or link-local/cloud metadata endpoints.
# The container quadlet also isolates pasta (--no-map-gw, --no-hosts) and runs with ReadOnly=true.
RUN mkdir -p /etc/chromium/policies/managed \
    && printf '%s\n' \
      '{ "URLBlocklist": ["localhost", "*.localhost", "host.containers.internal", "*.internal", "127.0.0.1", "127.0.0.0/8", "169.254.0.0/16", "0.0.0.0", "[::1]", "[fe80::]/10", "[fd00:ec2::254]"] }' \
      > /etc/chromium/policies/managed/opentruffle.json
RUN npm install --global --no-fund --no-audit agent-browser@0.45.0 \
    && npm cache clean --force \
    && agent-browser --version
COPY --from=build /out/ /opt/ot-browser/
COPY --chmod=0755 packages/browser/src/container/entrypoint.sh /usr/local/bin/ot-browser
# Rootless Podman runs this with UserNS=keep-id as the opentruffle user, whose uid is not known
# here: everything the processes write lives on /profiles (the volume) or under /tmp.
RUN mkdir -p /profiles /tmp/.X11-unix && chmod 1777 /profiles /tmp/.X11-unix
ENV HOME=/tmp/ot-browser \
    DISPLAY=:99 \
    OT_BROWSER_HOST=0.0.0.0 \
    OT_BROWSER_PORT=7305 \
    OT_NOVNC_PORT=7306 \
    OT_BROWSER_PROFILES=/profiles \
    OT_BROWSER_EXECUTABLE=/usr/bin/chromium \
    OT_BROWSER_LAUNCH_ARGS=--no-sandbox,--disable-dev-shm-usage,--disable-gpu \
    AGENT_BROWSER_BIN=agent-browser
USER 1000:1000
EXPOSE 7305 7306
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["/usr/local/bin/ot-browser", "health"]
ENTRYPOINT ["/usr/local/bin/ot-browser"]
