# syntax=docker/dockerfile:1.7
#
# ghcr.io/cgaspart/dream-trainer:<ver>: the nightly Dream trainer (spec §4.7.3).
#
# Ubuntu 24.04 + Python 3.13 with the training stack proven on gfx1151 (Strix Halo):
#   torch 2.11.0+rocm7.13 and Triton 3.6 from TheRock's gfx1151 nightly index,
#   transformers 5.27.0, peft 0.18.1, flash-linear-attention 0.5.x (Gated DeltaNet),
#   bitsandbytes 0.50.0.dev0 built from a pinned source commit for ROCm (BNB_ROCM_VERSION=71),
#   llama.cpp convert_lora_to_gguf.py + gguf-py from the engine's pinned tag, with
#   python/dream-trainer/patches applied.
#
# Build from the repository root:
#   podman build -f deploy/containers/dream-trainer.Containerfile -t ot-dream-trainer .
#
# Run (the orchestrator does this; spec §4.7.3). The image has no entrypoint: the command names the
# program, exactly as in the spec. The eval pack built by scripts/build-evals-pack.py must be mounted
# at /evals; without it the trainer refuses to produce an adapter the gate cannot check.
# CONTRACT GAP (reported for the orchestrator, chunk 10a): the spec's command lacks the
# `-v <data>/evals:/evals:ro` mount and `--group-add keep-groups`; the launcher must add both. The pack
# is host data (<data>/evals, spec §3 layout), deliberately not baked into the image.
#   podman run --rm --device /dev/kfd --device /dev/dri --group-add keep-groups --memory 96g \
#     -v models/core-hf:/base:ro -v dream/<night>:/work -v adapters:/adapters -v evals:/evals:ro \
#     ot-dream-trainer ot-dream run --config /work/config.json
#
# The container runs as root, which rootless podman maps to the invoking user: the bind mounts stay
# writable without chown, and --group-add keep-groups passes that user's video/render groups through
# so /dev/kfd and /dev/dri open. (Under rootful podman/docker use --group-add video --group-add render.)
#
# Install smoke test (exits non-zero unless every check passed; doctor.json has the details):
#   podman run ... ot-dream-trainer ot-dream doctor --base /base --work /work/doctor \
#     [--llama-server /path/to/llama-server --base-gguf /models/core.gguf | --require-serve]

ARG UBUNTU_VERSION=24.04

FROM docker.io/library/ubuntu:${UBUNTU_VERSION} AS build

# TheRock nightly index for gfx1151 (Strix Halo); torch 2.11.0+rocm7.13 and pytorch-triton-rocm 3.6.
ARG THEROCK_INDEX=https://rocm.nightlies.amd.com/v2/gfx1151/
ARG TORCH_VERSION=2.11.0
ARG TRITON_VERSION=3.6
ARG ROCM_VERSION=7.13
ARG GPU_TARGET=gfx1151
# bitsandbytes 0.50.0.dev0: the last commit before the 0.50.0 release, the one the trainer was
# verified against. Pinned by sha so every build compiles the same source; override only to test.
ARG BNB_REPO=https://github.com/bitsandbytes-foundation/bitsandbytes.git
ARG BNB_REF=f54075e0bfe0054a1d18cf4fb3d1a9d0fdefe5e8
ARG BNB_ROCM_VERSION=71
ARG FLA_VERSION=0.5.0
# Must equal the llama.cpp tag of the engine image (ghcr.io/cgaspart/llama-vulkan:<tag>);
# the commit guards against a moved tag.
ARG LLAMA_CPP_REPO=https://github.com/ggml-org/llama.cpp.git
ARG LLAMA_CPP_TAG=b13146
ARG LLAMA_CPP_COMMIT=ade310008647ae40fd48287d0eab6563c061fc31
ARG UV_VERSION=0.13.5
# The index keeps torch 2.11.0+rocm7.13 wheels for a few Python versions only. Ubuntu 24.04 has no
# Python 3.13, so uv installs its own build under /opt/python.
ARG PYTHON_VERSION=3.13

ENV DEBIAN_FRONTEND=noninteractive \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    UV_PYTHON_INSTALL_DIR=/opt/python \
    UV_PYTHON_PREFERENCE=only-managed \
    VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:/usr/local/bin:/usr/bin:/bin

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git patch build-essential cmake ninja-build \
 && rm -rf /var/lib/apt/lists/*

RUN curl -LsSf "https://astral.sh/uv/${UV_VERSION}/install.sh" | env UV_INSTALL_DIR=/usr/local/bin sh \
 && uv python install "${PYTHON_VERSION}" \
 && uv venv --python "${PYTHON_VERSION}" /opt/venv

# 1. ROCm runtime + compiler, torch and its Triton from TheRock (the index serves nightlies as
#    pre-releases, which ~=7.13.0 would exclude). flash-linear-attention's Gated DeltaNet kernels need Triton 3.6.
RUN uv pip install --prerelease=allow --index-url "${THEROCK_INDEX}" \
      "rocm[libraries,devel]>=${ROCM_VERSION}.0a0,<${ROCM_VERSION}.99" "torch==${TORCH_VERSION}" \
 && python -c "import torch, triton; \
v = torch.__version__; assert v.startswith('${TORCH_VERSION}+rocm${ROCM_VERSION}'), v; \
t = triton.__version__; assert t == '${TRITON_VERSION}' or t.startswith('${TRITON_VERSION}.'), t; \
print('torch', v, 'triton', t)"

# 2. bitsandbytes from source against that ROCm (NF4 double quant for the frozen base). Its CPU code
#    is compiled for AVX-512 with BF16, which the box has and some CI runners do not: there, importing
#    it dies with an illegal instruction. Its version is read from the metadata instead, and step 4
#    imports it only on a CPU that can run it.
RUN set -eu \
 && git clone --filter=blob:none "${BNB_REPO}" /tmp/bnb \
 && git -C /tmp/bnb checkout --detach "${BNB_REF}" \
 && export ROCM_PATH="$(rocm-sdk path --root)" \
 && export BNB_ROCM_VERSION="${BNB_ROCM_VERSION}" \
 && export PATH="${ROCM_PATH}/bin:${PATH}" \
 && cmake -S /tmp/bnb -B /tmp/bnb/build -G Ninja \
      -DCOMPUTE_BACKEND=hip -DBNB_ROCM_ARCH="${GPU_TARGET}" -DCMAKE_HIP_ARCHITECTURES="${GPU_TARGET}" \
 && cmake --build /tmp/bnb/build \
 && uv pip install /tmp/bnb \
 && ls "${VIRTUAL_ENV}"/lib/python*/site-packages/bitsandbytes/libbitsandbytes_rocm*.so \
 && python -c "from importlib.metadata import version; v = version('bitsandbytes'); assert v.startswith('0.50.0'), v; print(v)" \
 && rm -rf /tmp/bnb

# 3. llama.cpp converter at the engine's tag, patched for LoRA on merged Qwen3.5/Qwen4 projections.
#    Only the Python converter is kept; nothing is compiled. Every patch must apply: a failed one
#    stops the build instead of shipping an unpatched converter.
COPY python/dream-trainer/patches /tmp/patches
RUN set -eu \
 && git clone --depth 1 --branch "${LLAMA_CPP_TAG}" "${LLAMA_CPP_REPO}" /tmp/llama.cpp \
 && cd /tmp/llama.cpp \
 && commit="$(git rev-parse HEAD)" \
 && { [ "${commit}" = "${LLAMA_CPP_COMMIT}" ] || { echo "llama.cpp ${LLAMA_CPP_TAG} is ${commit}, expected ${LLAMA_CPP_COMMIT}" >&2; exit 1; }; } \
 && for p in /tmp/patches/*.patch; do \
      echo "applying ${p}"; \
      patch -p1 --forward --batch -i "${p}" || exit 1; \
    done \
 && grep -q "opentruffle patch" convert_lora_to_gguf.py \
 && mkdir -p /opt/llama.cpp \
 && cp -r convert_lora_to_gguf.py convert_hf_to_gguf.py conversion gguf-py LICENSE /opt/llama.cpp/ \
 && echo "${commit}" > /opt/llama.cpp/COMMIT \
 && echo "${LLAMA_CPP_TAG}" > /opt/llama.cpp/TAG \
 && uv pip install /opt/llama.cpp/gguf-py \
 && rm -rf /tmp/llama.cpp /tmp/patches

# 4. The trainer. torch, bitsandbytes and gguf are already installed and satisfy its pins, so uv
#    keeps them (no CUDA wheels from PyPI).
COPY python/dream-trainer/pyproject.toml python/dream-trainer/README.md /src/
COPY python/dream-trainer/src /src/src
RUN uv pip install "flash-linear-attention==${FLA_VERSION}" "/src[rocm]" \
 && python -c "from importlib.metadata import version; \
assert version('transformers') == '5.27.0', version('transformers'); \
assert version('peft') == '0.18.1', version('peft'); \
assert version('accelerate') == '1.16.0', version('accelerate')" \
 && if grep -qw avx512_bf16 /proc/cpuinfo; then \
      python -c "import torch, triton, bitsandbytes, fla, transformers, peft, accelerate, gguf, ot_dream; \
assert torch.__version__.startswith('${TORCH_VERSION}+rocm'), torch.__version__; \
assert triton.__version__.startswith('${TRITON_VERSION}'), triton.__version__; \
from ot_dream.quant import register; register(); print('ok')"; \
    else echo "import check skipped: this CPU has no AVX-512 BF16"; fi

FROM docker.io/library/ubuntu:${UBUNTU_VERSION}

ARG LLAMA_CPP_TAG=b13146
LABEL org.opencontainers.image.title="opentruffle dream-trainer" \
      org.opencontainers.image.description="Nightly on-device LoRA distillation for opentruffle (Dream)" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      ai.opentruffle.llama-cpp-tag="${LLAMA_CPP_TAG}"

# OT_DREAM_TRUST_REMOTE_CODE=auto: architectures newer than the pinned transformers load with the
# modeling code shipped in /base (config.json auto_map); nothing is ever fetched (offline).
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
    PYTORCH_HIP_ALLOC_CONF=expandable_segments:True,garbage_collection_threshold:0.8 \
    MIOPEN_FIND_MODE=2

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates gcc libc6-dev libatomic1 libnuma1 libelf1t64 libdrm2 libdrm-amdgpu1 libgomp1 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /opt/python /opt/python
COPY --from=build /opt/venv /opt/venv
COPY --from=build /opt/llama.cpp /opt/llama.cpp

WORKDIR /work
CMD ["ot-dream", "--help"]
