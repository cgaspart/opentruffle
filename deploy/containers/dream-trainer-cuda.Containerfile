# syntax=docker/dockerfile:1.7
#
# ghcr.io/cgaspart/dream-trainer-cuda:<ver>: nightly Dream trainer for Linux NVIDIA CUDA GPUs
# (48+ GB VRAM or multi-GPU; v0.2 broader hardware profile).
#
# Build from the repository root:
#   podman build -f deploy/containers/dream-trainer-cuda.Containerfile -t ot-dream-trainer-cuda .
#
# Run with NVIDIA CDI (Podman + nvidia-container-toolkit):
#   podman run --rm --device nvidia.com/gpu=all --network none \
#     -v models/core-hf:/base:ro -v dream/<night>:/work -v adapters:/adapters -v evals:/evals:ro \
#     ot-dream-trainer-cuda ot-dream run --config /work/config.json

ARG CUDA_RUNTIME_IMAGE=docker.io/nvidia/cuda:12.8.1-runtime-ubuntu24.04

FROM ${CUDA_RUNTIME_IMAGE} AS build

ARG LLAMA_CPP_REPO=https://github.com/ggml-org/llama.cpp.git
ARG LLAMA_CPP_TAG=b13146
ARG LLAMA_CPP_COMMIT=ade310008647ae40fd48287d0eab6563c061fc31
ARG UV_VERSION=0.13.5
ARG PYTHON_VERSION=3.13
ARG FLA_VERSION=0.5.0

ENV DEBIAN_FRONTEND=noninteractive \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_INSTALL_DIR=/opt/python \
    UV_PYTHON_PREFERENCE=only-managed \
    VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git patch \
 && rm -rf /var/lib/apt/lists/*

RUN curl -LsSf "https://astral.sh/uv/${UV_VERSION}/install.sh" | env UV_INSTALL_DIR=/usr/local/bin sh \
 && uv python install "${PYTHON_VERSION}" \
 && uv venv --python "${PYTHON_VERSION}" /opt/venv

COPY python/dream-trainer/patches /tmp/patches
RUN set -eu \
 && git clone --depth 1 --branch "${LLAMA_CPP_TAG}" "${LLAMA_CPP_REPO}" /tmp/llama.cpp \
 && cd /tmp/llama.cpp \
 && commit="$(git rev-parse HEAD)" \
 && { [ "${commit}" = "${LLAMA_CPP_COMMIT}" ] || { echo "llama.cpp ${LLAMA_CPP_TAG} is ${commit}, expected ${LLAMA_CPP_COMMIT}" >&2; exit 1; }; } \
 && for p in /tmp/patches/*.patch; do \
      patch -p1 --forward --batch -i "${p}" || exit 1; \
    done \
 && grep -q "opentruffle patch" convert_lora_to_gguf.py \
 && mkdir -p /opt/llama.cpp \
 && cp -r convert_lora_to_gguf.py convert_hf_to_gguf.py conversion gguf-py LICENSE /opt/llama.cpp/ \
 && echo "${commit}" > /opt/llama.cpp/COMMIT \
 && echo "${LLAMA_CPP_TAG}" > /opt/llama.cpp/TAG \
 && uv pip install /opt/llama.cpp/gguf-py \
 && rm -rf /tmp/llama.cpp /tmp/patches

COPY python/dream-trainer/pyproject.toml python/dream-trainer/README.md /src/
COPY python/dream-trainer/src /src/src
RUN uv pip install "flash-linear-attention==${FLA_VERSION}" "bitsandbytes>=0.50.0" "accelerate==1.16.0" "/src"

FROM ${CUDA_RUNTIME_IMAGE}

ARG LLAMA_CPP_TAG=b13146
LABEL org.opencontainers.image.title="opentruffle dream-trainer-cuda" \
      org.opencontainers.image.description="Nightly on-device LoRA distillation for opentruffle (NVIDIA CUDA)" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      ai.opentruffle.llama-cpp-tag="${LLAMA_CPP_TAG}"

ENV DEBIAN_FRONTEND=noninteractive \
    VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin \
    PYTHONUNBUFFERED=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_HOME=/tmp/hf \
    OT_LLAMA_CPP_DIR=/opt/llama.cpp \
    OT_DREAM_DEVICE=cuda \
    OT_DREAM_QUANTIZE=auto \
    OT_DREAM_TRUST_REMOTE_CODE=auto \
    PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True,garbage_collection_threshold:0.8

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates gcc libc6-dev libgomp1 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /opt/python /opt/python
COPY --from=build /opt/venv /opt/venv
COPY --from=build /opt/llama.cpp /opt/llama.cpp

WORKDIR /work
CMD ["ot-dream", "--help"]
