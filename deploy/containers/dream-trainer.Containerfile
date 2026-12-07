# syntax=docker/dockerfile:1.7
#
# ghcr.io/opentruffle/dream-trainer:<ver>: the nightly Dream trainer (spec §4.7.3).
#
# Ubuntu 24.04 + Python 3.12 with the training stack proven on gfx1151 (Strix Halo):
#   torch 2.11.0+rocm7.13 and Triton 3.6 from TheRock's gfx1151 nightly index,
#   transformers 5.4.0, peft 0.18.1, flash-linear-attention 0.5.x (Gated DeltaNet),
#   bitsandbytes 0.50.0.dev0 built from source for ROCm (BNB_ROCM_VERSION=71),
#   llama.cpp convert_lora_to_gguf.py + gguf-py from the engine's pinned tag, with
#   python/dream-trainer/patches applied.
#
# Build from the repository root:
#   podman build -f deploy/containers/dream-trainer.Containerfile \
#     --build-arg BNB_REF=<bitsandbytes commit> -t ot-dream-trainer .
#
# Run (the orchestrator does this; see §4.7.3):
#   podman run --rm --device /dev/kfd --device /dev/dri --memory 96g \
#     -v models/core-hf:/base:ro -v dream/<night>:/work -v adapters:/adapters \
#     ot-dream-trainer run --config /work/config.json
#
# Install smoke test: ot-dream-trainer doctor --base /base --work /work/doctor
#   [--llama-server /path/to/llama-server --base-gguf /models/core.gguf]

ARG UBUNTU_VERSION=24.04

FROM docker.io/library/ubuntu:${UBUNTU_VERSION} AS build

# TheRock nightly index for gfx1151 (Strix Halo); torch 2.11.0+rocm7.13 and pytorch-triton-rocm 3.6.
ARG THEROCK_INDEX=https://rocm.nightlies.amd.com/v2/gfx1151/
ARG TORCH_VERSION=2.11.0
ARG ROCM_VERSION=7.13
ARG GPU_TARGET=gfx1151
# bitsandbytes 0.50.0.dev0 has no release yet; the release workflow passes the verified commit.
ARG BNB_REPO=https://github.com/bitsandbytes-foundation/bitsandbytes.git
ARG BNB_REF=main
ARG BNB_ROCM_VERSION=71
ARG FLA_VERSION=0.5.0
# Must equal the llama.cpp tag of the engine image (ghcr.io/opentruffle/llama-vulkan:<tag>).
ARG LLAMA_CPP_REPO=https://github.com/ggml-org/llama.cpp.git
ARG LLAMA_CPP_TAG=b12969
ARG UV_VERSION=0.13.5

ENV DEBIAN_FRONTEND=noninteractive \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_DOWNLOADS=never \
    VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git patch build-essential cmake ninja-build \
      python3.12 python3.12-dev python3.12-venv \
 && rm -rf /var/lib/apt/lists/*

RUN curl -LsSf "https://astral.sh/uv/${UV_VERSION}/install.sh" | env UV_INSTALL_DIR=/usr/local/bin sh \
 && uv venv --python /usr/bin/python3.12 /opt/venv

# 1. ROCm runtime + compiler and torch from TheRock (the index serves nightlies as pre-releases).
RUN uv pip install --prerelease=allow --index-url "${THEROCK_INDEX}" \
      "rocm[libraries,devel]~=${ROCM_VERSION}.0" "torch==${TORCH_VERSION}" \
 && python -c "import torch; v = torch.__version__; assert v.startswith('${TORCH_VERSION}+rocm${ROCM_VERSION}'), v; print(v)"

# 2. bitsandbytes from source against that ROCm (NF4 double quant for the frozen base).
RUN git clone --filter=blob:none "${BNB_REPO}" /tmp/bnb \
 && git -C /tmp/bnb checkout "${BNB_REF}" \
 && export ROCM_PATH="$(rocm-sdk path --root)" \
 && export PATH="${ROCM_PATH}/bin:${PATH}" \
 && cmake -S /tmp/bnb -B /tmp/bnb/build -G Ninja \
      -DCOMPUTE_BACKEND=hip -DBNB_ROCM_ARCH="${GPU_TARGET}" -DCMAKE_HIP_ARCHITECTURES="${GPU_TARGET}" \
 && cmake --build /tmp/bnb/build \
 && uv pip install --no-deps /tmp/bnb \
 && python -c "import bitsandbytes as b; assert b.__version__.startswith('0.50.0'), b.__version__; print(b.__version__)" \
 && rm -rf /tmp/bnb

# 3. llama.cpp converter at the engine's tag, patched for LoRA on merged Qwen3.5/Qwen4 projections.
#    Only the Python converter is kept; nothing is compiled.
COPY python/dream-trainer/patches /tmp/patches
RUN git clone --depth 1 --branch "${LLAMA_CPP_TAG}" "${LLAMA_CPP_REPO}" /tmp/llama.cpp \
 && cd /tmp/llama.cpp \
 && for p in /tmp/patches/*.patch; do patch -p1 --forward --batch -i "$p"; done \
 && mkdir -p /opt/llama.cpp \
 && cp -r convert_lora_to_gguf.py convert_hf_to_gguf.py conversion gguf-py LICENSE /opt/llama.cpp/ \
 && git rev-parse HEAD > /opt/llama.cpp/COMMIT \
 && echo "${LLAMA_CPP_TAG}" > /opt/llama.cpp/TAG \
 && uv pip install /opt/llama.cpp/gguf-py \
 && rm -rf /tmp/llama.cpp /tmp/patches

# 4. The trainer. torch, bitsandbytes and gguf are already installed and satisfy its pins, so uv
#    keeps them (no CUDA wheels from PyPI).
COPY python/dream-trainer/pyproject.toml python/dream-trainer/README.md /src/
COPY python/dream-trainer/src /src/src
RUN uv pip install "flash-linear-attention==${FLA_VERSION}" "/src[rocm]" \
 && python -c "import torch, bitsandbytes, fla, transformers, peft, gguf, ot_dream; \
assert torch.__version__.startswith('${TORCH_VERSION}+rocm'), torch.__version__; \
assert transformers.__version__ == '5.4.0', transformers.__version__; \
assert peft.__version__ == '0.18.1', peft.__version__; print('ok')"

FROM docker.io/library/ubuntu:${UBUNTU_VERSION}

ARG LLAMA_CPP_TAG=b12969
LABEL org.opencontainers.image.title="opentruffle dream-trainer" \
      org.opencontainers.image.description="Nightly on-device LoRA distillation for opentruffle (Dream)" \
      org.opencontainers.image.licenses="MIT" \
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
    PYTORCH_HIP_ALLOC_CONF=expandable_segments:True,garbage_collection_threshold:0.8 \
    MIOPEN_FIND_MODE=2

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3.12 libnuma1 libelf1t64 libdrm2 libdrm-amdgpu1 \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 dream \
 && useradd --system --uid 10001 --gid dream --home-dir /work --shell /usr/sbin/nologin dream \
 && usermod -aG video,render dream 2>/dev/null || usermod -aG video dream

COPY --from=build /opt/venv /opt/venv
COPY --from=build /opt/llama.cpp /opt/llama.cpp

USER dream
WORKDIR /work
ENTRYPOINT ["ot-dream"]
CMD ["--help"]
