# ghcr.io/opentruffle/llama-vulkan:<llama.cpp tag> (spec §2.4)
#
# llama.cpp `llama-server` built with the Vulkan backend on Fedora 44 (Mesa 26
# RADV). Used by ot-llm-core and ot-llm-embed. Build from the repository root:
#
#   podman build -f deploy/containers/llama-vulkan.Containerfile \
#     --build-arg LLAMA_CPP_TAG=$(sed -n 's/^OT_LLAMA_CPP_TAG=//p' deploy/engines/versions.env) \
#     -t ghcr.io/opentruffle/llama-vulkan:<tag> .
#
# The tag is pinned per release in deploy/engines/versions.env and its digest
# is recorded in release-manifest.json. The build fails when the pinned
# llama-server lacks any flag the engines are launched with (for example the draft-mtp
# speculative decoder from PR #33626), so a bad pin never ships.

ARG BASE_IMAGE=registry.fedoraproject.org/fedora:44

FROM ${BASE_IMAGE} AS build
ARG LLAMA_CPP_TAG
ARG LLAMA_CPP_REPO=https://github.com/ggml-org/llama.cpp
RUN test -n "${LLAMA_CPP_TAG}" || { echo "LLAMA_CPP_TAG build arg is required" >&2; exit 1; }
RUN dnf install -y --setopt=install_weak_deps=False \
      git cmake ninja-build gcc gcc-c++ \
      vulkan-headers vulkan-loader-devel glslc glslang spirv-headers-devel \
      libcurl-devel openssl-devel \
    && dnf clean all
RUN git clone --depth 1 --branch "${LLAMA_CPP_TAG}" "${LLAMA_CPP_REPO}" /src/llama.cpp
WORKDIR /src/llama.cpp
# GGML_BACKEND_DL + GGML_CPU_ALL_VARIANTS: the CPU backend is chosen at runtime,
# so the image runs on CI runners and uses AVX-512 on Zen 5.
# LLAMA_BUILD_NUMBER: a shallow clone has one commit, which llama.cpp would take for build 1.
# No web UI: nothing here uses it, and its assets are downloaded during the build.
# The Vulkan shaders are built first, one job at a time: each job runs a glslc per core. Their
# generator keeps the stack of every finished thread until it exits (fixed after b9658), and fork
# fails once those stacks, 8 MB for each of 1,800 shaders, add up to the machine's memory, hence the
# smaller stacks. It reports a shader it could not compile but still exits 0, hence the check of its
# output.
RUN set -o pipefail; ulimit -S -s 2048; cmake -S . -B build -G Ninja \
      -DCMAKE_BUILD_TYPE=Release \
      -DCMAKE_INSTALL_PREFIX=/opt/llama \
      -DGGML_VULKAN=ON \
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
    && cmake --build build --target ggml-vulkan --parallel 1 2>&1 | tee /tmp/shaders.log \
    && { ! grep -E 'Error executing command for|cannot compile' /tmp/shaders.log \
         || { echo "some Vulkan shaders were not built" >&2; exit 1; }; } \
    && cmake --build build --parallel "$(nproc)" \
    && cmake --install build \
    && git rev-parse HEAD > /opt/llama/LLAMA_CPP_COMMIT \
    && echo "${LLAMA_CPP_TAG}" > /opt/llama/LLAMA_CPP_TAG

FROM ${BASE_IMAGE}
ARG LLAMA_CPP_TAG
ARG MESA_MIN=26.0
LABEL org.opencontainers.image.title="opentruffle llama-vulkan" \
      org.opencontainers.image.description="llama.cpp llama-server (Vulkan RADV) for opentruffle" \
      org.opencontainers.image.source="https://github.com/opentruffle/opentruffle" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      io.opentruffle.llama-cpp.tag="${LLAMA_CPP_TAG}"
RUN dnf install -y --setopt=install_weak_deps=False \
      mesa-vulkan-drivers vulkan-loader vulkan-tools libcurl libgomp openssl-libs curl ca-certificates \
    && dnf clean all \
    && mesa=$(rpm -q --qf '%{VERSION}' mesa-vulkan-drivers) \
    && printf '%s\n%s\n' "${MESA_MIN}" "${mesa}" | sort -V -C \
    || { echo "mesa-vulkan-drivers ${mesa:-?} is older than ${MESA_MIN}" >&2; exit 1; }
COPY --from=build /opt/llama /opt/llama
ENV PATH=/opt/llama/bin:$PATH \
    LD_LIBRARY_PATH=/opt/llama/lib:/opt/llama/lib64 \
    LLAMA_ARG_HOST=0.0.0.0
# Every flag of the engine launch environment (coreEngineArgs/embedEngineArgs
# in packages/inference/src/llamacpp.ts, mirrored by deploy/lib/engines.sh and
# deploy/engines/llama-*.env, which ot-llm-{core,embed,rerank}.container run)
# must exist.
RUN help=$(llama-server --help 2>&1) \
    && for flag in --host --port --alias --model --mmproj --override-tensor --n-gpu-layers --flash-attn \
         --no-mmap --jinja --ctx-size --parallel --batch-size --ubatch-size --spec-type --spec-draft-n-max \
         --cache-reuse --slot-save-path --reasoning-format --metrics --slots --lora --lora-init-without-apply \
         --embedding --pooling --reranking; do \
         printf '%s\n' "$help" | grep -q -- "$flag" || { echo "llama-server ${LLAMA_CPP_TAG} lacks $flag" >&2; exit 1; }; \
       done \
    && printf '%s\n' "$help" | grep -q 'draft-mtp' || { echo "llama-server ${LLAMA_CPP_TAG} lacks --spec-type draft-mtp" >&2; exit 1; }
EXPOSE 7301 7302 7307
HEALTHCHECK NONE
ENTRYPOINT ["/opt/llama/bin/llama-server"]
CMD ["--help"]
