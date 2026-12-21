# ghcr.io/cgaspart/sandbox (spec §4.10)
#
# Runs self-authored tools: core starts one container per tool run with
#
#   podman run --rm -i --read-only --memory 1g --pids-limit 256 --cap-drop ALL \
#     --tmpfs /scratch ... -v <data>/tools/<name>:/tool:ro localhost/opentruffle/sandbox:current \
#     --tool /tool/tool.py
#
# (see packages/sandbox/src/runner.ts) and speaks the ot RPC protocol over the
# container's stdio. The image holds only the Python runtime and the `ot`
# helper (packages/sandbox/src/python); tools never receive credentials and
# reach other tools through ot.call_tool, which core runs through the
# permission gate. Build from the repository root:
#
#   podman build -f deploy/containers/sandbox.Containerfile -t ghcr.io/cgaspart/sandbox:<version> .
#
# The release workflow pins the resulting digest in release-manifest.json and
# the installer tags it localhost/opentruffle/sandbox:current.

ARG PYTHON_IMAGE=docker.io/library/python:3.14.5-slim

FROM ${PYTHON_IMAGE}
LABEL org.opencontainers.image.title="opentruffle sandbox" \
      org.opencontainers.image.description="Python sandbox for opentruffle self-authored tools" \
      org.opencontainers.image.source="https://github.com/cgaspart/opentruffle" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

# A few libraries tools commonly need (HTTP, HTML parsing, dates); pinned.
RUN pip install --no-cache-dir --disable-pip-version-check \
      httpx==0.28.1 \
      beautifulsoup4==4.13.4 \
      python-dateutil==2.9.0.post0 \
    && useradd --uid 1000 --user-group --no-create-home --home-dir /scratch --shell /usr/sbin/nologin sandbox \
    && mkdir -p /scratch /tool /workspace \
    && chown sandbox:sandbox /scratch \
    && chmod 0777 /workspace

COPY packages/sandbox/src/python/ /opt/ot/
RUN python3 -m compileall -q /opt/ot \
    && chmod -R a+rX /opt/ot \
    && python3 -I -c "import sys; sys.path.insert(0, '/opt/ot'); import ot, ot_runner"

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HOME=/scratch
WORKDIR /scratch
USER 1000:1000
ENTRYPOINT ["python3", "-I", "-B", "/opt/ot/ot_runner.py"]
