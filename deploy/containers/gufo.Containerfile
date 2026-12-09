# ghcr.io/opentruffle/gufo:<gufo version> (spec §2.4, profiles turbo/max)
#
# Gufo (MIT, gufo-org/gufo) from its signed-off release binary on Fedora 44.
# Build from the repository root:
#
#   podman build -f deploy/containers/gufo.Containerfile \
#     --build-arg GUFO_VERSION=0.40.0 --build-arg GUFO_SHA256=<sha256 of the release asset> \
#     -t ghcr.io/opentruffle/gufo:0.40.0 .
#
# GUFO_SHA256 is mandatory: the asset is verified before it is unpacked. The
# entrypoint is deploy/engines/gufo-serve.sh (as /opt/gufo/bin/ot-gufo-serve),
# which builds the `gufo serve` command line from the OT_GUFO_* launch
# environment. The build checks that `gufo serve --help` knows every flag that
# wrapper and deploy/engines/gufo.env can pass, which is how the flag names
# stay checked against Gufo's docs/server.md at the pinned release.

ARG BASE_IMAGE=registry.fedoraproject.org/fedora:44

FROM ${BASE_IMAGE} AS fetch
ARG GUFO_VERSION
ARG GUFO_SHA256
ARG GUFO_ASSET=gufo-${GUFO_VERSION}-linux-x86_64.tar.zst
ARG GUFO_URL=https://github.com/gufo-org/gufo/releases/download/v${GUFO_VERSION}/${GUFO_ASSET}
RUN test -n "${GUFO_VERSION}" && test -n "${GUFO_SHA256}" \
    || { echo "GUFO_VERSION and GUFO_SHA256 build args are required" >&2; exit 1; }
RUN dnf install -y --setopt=install_weak_deps=False curl zstd tar && dnf clean all
RUN curl -fsSL --retry 3 -o /tmp/gufo.tar.zst "${GUFO_URL}" \
    && echo "${GUFO_SHA256}  /tmp/gufo.tar.zst" | sha256sum -c - \
    && mkdir -p /opt/gufo \
    && zstd -dc /tmp/gufo.tar.zst | tar -x --no-same-owner -C /opt/gufo \
    && bin=$(find /opt/gufo -type f -name gufo -perm -u+x | head -n 1) \
    && test -n "$bin" \
    && mkdir -p /opt/gufo/bin \
    && { [ "$bin" = /opt/gufo/bin/gufo ] || ln -sf "$bin" /opt/gufo/bin/gufo; } \
    && echo "${GUFO_VERSION}" > /opt/gufo/GUFO_VERSION

FROM ${BASE_IMAGE}
ARG GUFO_VERSION
LABEL org.opencontainers.image.title="opentruffle gufo" \
      org.opencontainers.image.description="Gufo inference engine for the opentruffle turbo/max profiles" \
      org.opencontainers.image.source="https://github.com/opentruffle/opentruffle" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      io.opentruffle.gufo.version="${GUFO_VERSION}"
# GPU runtime from Fedora (ROCm HIP for compute, Mesa for Vulkan paths).
RUN dnf install -y --setopt=install_weak_deps=False \
      rocm-runtime rocm-hip mesa-vulkan-drivers vulkan-loader libgomp curl ca-certificates \
    && dnf clean all
COPY --from=fetch /opt/gufo /opt/gufo
COPY deploy/engines/gufo.env /opt/gufo/opentruffle-gufo.env
COPY --chmod=0755 deploy/engines/gufo-serve.sh /opt/gufo/bin/ot-gufo-serve
ENV PATH=/opt/gufo/bin:$PATH
# Every flag ot-gufo-serve and deploy/engines/gufo.env pass must be known to this Gufo release.
RUN help=$(gufo serve --help 2>&1) \
    && args=$(sed -n 's/^OT_GUFO_ARGS=//p' /opt/gufo/opentruffle-gufo.env | tr -d '"') \
    && flags=$(OT_GUFO_ARGS="$args" ot-gufo-serve --flags) \
    && test -n "$flags" \
    && for flag in $flags; do \
         printf '%s\n' "$help" | grep -q -- "$flag" || { echo "gufo ${GUFO_VERSION} lacks $flag" >&2; exit 1; }; \
       done
EXPOSE 7303
HEALTHCHECK NONE
# Configured through OT_GUFO_* variables (see deploy/quadlets/ot-gufo.container).
ENTRYPOINT ["/opt/gufo/bin/ot-gufo-serve"]
