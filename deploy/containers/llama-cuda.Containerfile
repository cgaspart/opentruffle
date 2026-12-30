# ghcr.io/cgaspart/llama-cuda:<llama.cpp tag> (v0.2 Linux NVIDIA CUDA profile)
#
# llama.cpp `llama-server` built with CUDA for Linux NVIDIA GPUs (24–48+ GB VRAM).
# Build from the repository root:
#
#   podman build -f deploy/containers/llama-cuda.Containerfile \
#     --build-arg LLAMA_CPP_TAG=$(sed -n 's/^OT_LLAMA_CPP_TAG=//p' deploy/engines/versions.env) \
#     -t ghcr.io/cgaspart/llama-cuda:<tag> .
#
# Run with NVIDIA CDI (Podman + nvidia-container-toolkit):
#   podman run --rm --device nvidia.com/gpu=all -p 127.0.0.1:7301:7301 \
#     -v /var/lib/opentruffle/models:/models:ro -v /var/lib/opentruffle/adapters:/adapters:ro \
#     ghcr.io/cgaspart/llama-cuda:<tag> $OT_ENGINE_ARGS

ARG CUDA_DEVEL_IMAGE=docker.io/nvidia/cuda:12.8.1-devel-ubuntu24.04
ARG CUDA_RUNTIME_IMAGE=docker.io/nvidia/cuda:12.8.1-runtime-ubuntu24.04

FROM ${CUDA_DEVEL_IMAGE} AS build
ARG LLAMA_CPP_TAG=b13810
ARG LLAMA_CPP_REPO=https://github.com/ggml-org/llama.cpp
ARG CUDA_ARCHITECTURES="80;86;89;90;100;120"
RUN test -n "${LLAMA_CPP_TAG}" || { echo "LLAMA_CPP_TAG build arg is required" >&2; exit 1; }
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates git cmake ninja-build build-essential libcurl4-openssl-dev libssl-dev \
 && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "${LLAMA_CPP_TAG}" "${LLAMA_CPP_REPO}" /src/llama.cpp
WORKDIR /src/llama.cpp
RUN ln -sf /usr/local/cuda/lib64/stubs/libcuda.so /usr/local/cuda/lib64/stubs/libcuda.so.1 \
 && cmake -S . -B build -G Ninja \
      -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_INSTALL_PREFIX=/opt/llama \
      -DCMAKE_EXE_LINKER_FLAGS="-Wl,-rpath-link,/usr/local/cuda/lib64/stubs" \
      -DCMAKE_SHARED_LINKER_FLAGS="-Wl,-rpath-link,/usr/local/cuda/lib64/stubs" \
      -DGGML_CUDA=ON \
      -DCMAKE_CUDA_ARCHITECTURES="${CUDA_ARCHITECTURES}" \
      -DGGML_NATIVE=OFF \
      -DGGML_BACKEND_DL=ON \
      -DGGML_CPU_ALL_VARIANTS=ON \
      -DLLAMA_CURL=ON \
      -DLLAMA_BUILD_TESTS=OFF \
      -DLLAMA_BUILD_EXAMPLES=OFF \
      -DLLAMA_BUILD_SERVER=ON \
      -DLLAMA_BUILD_UI=OFF \
      -DLLAMA_USE_PREBUILT_UI=OFF \
      -DLLAMA_BUILD_NUMBER="${LLAMA_CPP_TAG#b}" \
 && cmake --build build --parallel "$(nproc)" \
 && cmake --install build \
 && git rev-parse HEAD > /opt/llama/LLAMA_CPP_COMMIT \
 && echo "${LLAMA_CPP_TAG}" > /opt/llama/LLAMA_CPP_TAG

FROM ${CUDA_RUNTIME_IMAGE}
ARG LLAMA_CPP_TAG=b13810
LABEL org.opencontainers.image.title="opentruffle llama-cuda" \
      org.opencontainers.image.description="llama.cpp llama-server (NVIDIA CUDA) for opentruffle" \
      org.opencontainers.image.source="https://github.com/cgaspart/opentruffle" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      io.opentruffle.llama-cpp.tag="${LLAMA_CPP_TAG}"
ENV DEBIAN_FRONTEND=noninteractive \
    PATH=/opt/llama/bin:$PATH \
    LD_LIBRARY_PATH=/opt/llama/lib:/opt/llama/lib64:$LD_LIBRARY_PATH \
    LLAMA_ARG_HOST=0.0.0.0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl libcurl4 libgomp1 libssl3t64 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /opt/llama /opt/llama
RUN help=$(llama-server --help 2>&1) \
 && for flag in --host --port --alias --model --mmproj --override-tensor --n-gpu-layers --flash-attn \
      --load-mode --jinja --ctx-size --parallel --batch-size --ubatch-size --spec-type --spec-draft-n-max \
      --cache-reuse --slot-save-path --reasoning-format --metrics --slots --lora --lora-init-without-apply \
      --embedding --pooling --reranking; do \
      printf '%s\n' "$help" | grep -q -- "$flag" || { echo "llama-server ${LLAMA_CPP_TAG} lacks $flag" >&2; exit 1; }; \
    done \
 && printf '%s\n' "$help" | grep -q 'draft-mtp' || { echo "llama-server ${LLAMA_CPP_TAG} lacks --spec-type draft-mtp" >&2; exit 1; }
EXPOSE 7301 7302 7307
HEALTHCHECK NONE
ENTRYPOINT ["/opt/llama/bin/llama-server"]
CMD ["--help"]
