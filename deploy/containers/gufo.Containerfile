# ghcr.io/opentruffle/gufo:<gufo version> (spec §2.4, profiles turbo/max)
#
# Gufo (MIT, gufo-org/gufo) from its own runtime image, which carries the engine
# and the ROCm it was built with. Upstream has no Linux archive: its Debian
# package needs AMD's ROCm 10.1 repository. Build from the repository root:
#
#   . deploy/engines/versions.env
#   podman build -f deploy/containers/gufo.Containerfile \
#     --build-arg GUFO_VERSION=$OT_GUFO_VERSION --build-arg GUFO_DIGEST=$OT_GUFO_DIGEST \
#     -t ghcr.io/opentruffle/gufo:$OT_GUFO_VERSION .
#
# GUFO_DIGEST is mandatory: the upstream image is pinned by it. The
# entrypoint is deploy/engines/gufo-serve.sh (as /opt/gufo/bin/ot-gufo-serve),
# which builds the `gufo serve` command line from the OT_GUFO_* launch
# environment. The build checks that Gufo's help knows every flag that wrapper
# and deploy/engines/gufo.env can pass, which is how the flag names stay
# checked against Gufo's docs/cli.md at the pinned release.

ARG GUFO_VERSION
ARG GUFO_DIGEST
FROM ghcr.io/gufo-org/toolboxes/gufo-runtime:${GUFO_VERSION}@${GUFO_DIGEST}
ARG GUFO_VERSION
LABEL org.opencontainers.image.title="opentruffle gufo" \
      org.opencontainers.image.description="Gufo inference engine for the opentruffle turbo/max profiles" \
      org.opencontainers.image.source="https://github.com/opentruffle/opentruffle" \
      org.opencontainers.image.version="${GUFO_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      io.opentruffle.gufo.version="${GUFO_VERSION}"
# Upstream runs as uid 1000. Root here is the invoking user under rootless podman, which is what
# lets it write the /cache mount and keep that user's video/render groups.
USER 0:0
COPY deploy/engines/gufo.env /opt/gufo/opentruffle-gufo.env
COPY --chmod=0755 deploy/engines/gufo-serve.sh /opt/gufo/bin/ot-gufo-serve
# Every flag ot-gufo-serve and deploy/engines/gufo.env pass must be known to this Gufo release, and
# the quadlet's health check needs curl.
RUN command -v curl >/dev/null \
    && help=$(gufo serve --help 2>&1; gufo serve llm --help 2>&1) \
    && args=$(sed -n 's/^OT_GUFO_ARGS=//p' /opt/gufo/opentruffle-gufo.env | tr -d '"') \
    && flags=$(OT_GUFO_ARGS="$args" /opt/gufo/bin/ot-gufo-serve --flags) \
    && test -n "$flags" \
    && for flag in $flags; do \
         printf '%s\n' "$help" | grep -qE -- "(^|[^a-z-])$flag([^a-z-]|\$)" \
           || { echo "gufo ${GUFO_VERSION} lacks $flag" >&2; printf '%s\n' "$help" >&2; exit 1; }; \
       done
EXPOSE 7303
HEALTHCHECK NONE
# Configured through OT_GUFO_* variables (see deploy/quadlets/ot-gufo.container).
ENTRYPOINT ["/opt/gufo/bin/ot-gufo-serve"]
CMD []
