# Inference engines on Strix Halo

Design notes from early December 2026, written while the engines were being chosen. They are not maintained. Every speed and memory figure below was published by someone else (an engine's own README, AMD, or community posts, as cited under each section); none was measured by this project, which has not yet run on the target hardware.

The Strix Halo inference landscape as of early December 2026 looks very different from 2025. Generic stacks (llama.cpp, vLLM, Ollama) are no longer the fastest option on gfx1151. A wave of single-chip engines, mostly from the community, now leads by roughly 1.5x to 3x on prefill and up to 2x on decode for the large MoE models that matter: Gufo (MIT), Halogen Flash Server (free to use but closed source), Crucible (EXL3), libstrix (a vLLM plugin) and ds4/Maya (DeepSeek). AMD has also shipped its own stack:
- **Lemonade Server 2026.50.x** is the official router/server. It exposes OpenAI, Anthropic and Ollama APIs and hosts llama.cpp, Loom, FLM (NPU) and vLLM, plus guest backends (Gufo, Halogen, ds4, ROCmFPX).
- **HRX/Loom** is an experimental AMD compiler and runtime. On Qwen4-35B-A3B, AMD reports about 2x decode and about 3x prefill over llama.cpp.
- **ROCm 10.0/10.1** now support gfx1151 as stable.
- **FastFlowLM 1.0** is now part of ROCm and runs on the NPU.
- **GAIA** is AMD's agent framework.

Platform requirements:
- **Kernel:** 6.18.4 or later, or Ubuntu 24.04 HWE 6.17.0-19.19 / OEM 6.14.0-1018. The kernel must be built with CONFIG_HSA_AMD_SVM.
- **Firmware:** avoid linux-firmware 20251125.
- **BIOS:** set the UMA carve-out to its minimum. Raise the GPU memory limit (GTT) to about 100–110 GB with amd-ttm.
- **Distro:** Ubuntu 24.04 HWE or 26.04, Fedora 43/44, or Arch.
- **Optional extras:** Linux 7.4 PerfOpt adds about 2–4% on Strix Halo. Halogen measured about 13–16% more prefill with the IOMMU off, but the NPU paths need the IOMMU (for shared virtual addressing).

Ranked recommendation for an always-on 24/7 personal agent box:
1. **Gufo**, running Qwen3.8-Flash-Next or Qwen4-35B-A3B. It is open source and very active, with tools, agent-oriented prompt caching, concurrency, embeddings, reranking and speech.
2. **Halogen Flash Server.** It has the fastest agent turns on Flash-Next, but it is closed source, limited to one model family and fixed slots.
3. **llama.cpp on Vulkan RADV** (or ROCm 10) through llama-server router or llama-swap. It is the most mature option with the widest model coverage and serves as the fallback.
4. **Lemonade with Loom/HRX.** It is AMD-official and has the best packaging, but Loom is a tech preview and loom-serve has no authentication.
5. **vLLM/SGLang (with libstrix).** Only worth it for batch or high-concurrency work.
6. **ds4 or Maya**, only if you specifically need DeepSeek V4.x Flash. Decode is about 18–32 tok/s.
7. **FastFlowLM on the NPU**, for low-power side models only.

Avoid Ollama, LM Studio, MLC-LLM and the MLX engine as the primary server.

Most throughput figures are self-reported by engine authors on 85 W machines with speculative decoding, so they are not directly comparable. Treat them as indicative.

## Platform: kernel / ROCm / firmware / BIOS / distro

AMD's official Strix Halo (RDNA3.5 APU) requirements:
- **Kernel:** Ubuntu 24.04 HWE 6.17.0-19.19~24.04.2 or later; Ubuntu 24.04 OEM 6.14.0-1018 or later; other distros 6.18.4 or later. These carry two KFD fixes (queue-creation VGPR size check and memory availability checks; commits 7f26af7 and 7445db6).
- **Officially listed distros:** Ubuntu 26.04, Fedora 43 and Arch 2026.02.01 include the fixes natively.
- **Stable ROCm on those kernels:** 7.2.1–7.2.4, 7.14.0/7.14.1, 10.0.0 and 10.1.0. 7.1.x and 6.4.x are unsupported.
- **Memory:** set the BIOS UMA/dedicated VRAM to its minimum (about 0.5 GB). Raise the GPU memory limit (TTM/GTT) with `amd-ttm --set <GB>` (pipx install amd-debug-tools) or `ttm.pages_limit`. Typical settings are 100–110 GB; AMD's DeepSeek V4 Flash playbook asks for at least 110 GB.
- **SVM:** Halogen additionally requires CONFIG_HSA_AMD_SVM (and CONFIG_DEVICE_PRIVATE). Fedora 6.18.6-200 lacked it; 6.18.7 fixed it; Ubuntu kernels have it.
- **Firmware:** linux-firmware 20251125 broke ROCm on Strix Halo. kyuz0 recommends 20251111 or a later fixed build.
- **Linux 7.4 PerfOpt** (IOMMU bypass for iGPU memory access) is on by default and adds only about 2–4% on Strix Halo (18–23% on smaller Ryzen AI chips).
- **IOMMU:** Halogen measured 13–16% lower prefill with iommu=pt versus IOMMU off, because of the power budget. NPU paths (Gufo NPU TTS, XRT) need working IOMMU shared virtual addressing (SVA), so this is a trade-off.
- **Power:** about 85 W sustained package power is the reference for most published numbers. A 70 W envelope costs about 11–12% decode.
- **Recommended host:** Ubuntu 24.04 HWE or 26.04, or Fedora 44, running ROCm userspace inside containers (kyuz0 toolboxes or Podman). Proxmox 9.2 (kernel 7.0.x) with an unprivileged LXC also works.

Source: https://rocmdocs.amd.com/en/develop/how-to/system-optimization/strixhalo.html ; https://github.com/kyuz0/amd-strix-halo-toolboxes/blob/main/docs/troubleshooting-firmware.md ; https://github.com/peonist-ai/halogen-flash-server (docs/troubleshooting.md, docs/performance.md) ; https://www.phoronix.com/review/amd-perfopt ; https://developer.amd.com/playbooks/deepseek-v4-flash-ds4

## AMD ROCm 10.x and the AMD software umbrella

- **ROCm 10.0** shipped on 2026-08-27, renumbered from 7.14. It is built on TheRock. It adds ROCm.AI (a `rocm serve`/`rocm examine` CLI as a tech preview, AMD Skills for coding agents, and Hyperloom, which is Instinct-only), plus Unsloth LoRA/QLoRA fine-tuning on Ryzen AI Max. vLLM and SGLang are called production-ready, but that refers to Instinct.
- **ROCm 10.1** is used by newer images such as Halogen 0.20+ and the Radiance toolbox.
- **ROCm 10.2** release notes exist; one search result dated them 2026-11-18 (unverified).
- **Gorgon Halo** (Ryzen AI Max 400, up to 192 GB) is a minor refresh with slightly higher clocks. AMD's own Ryzen AI Halo mini PC (395/495) performs the same as other Strix Halo boxes in Phoronix and Tom's Hardware testing.

Source: https://rocm.blogs.amd.com/ecosystems-and-partners/rocm-x-blog/README.html ; https://phoronix.com/news/AMD-ROCm-10.0 ; https://www.phoronix.com/review/amd-ryzen-ai-halo ; https://www.tomshardware.com/pc-components/cpus/amd-ryzen-ai-max-400-gorgon-halo-packs-up-to-192gb-of-unified-memory-refreshed-apu-uses-zen-5-and-rdna-3-5-and-can-clock-up-to-5-2-ghz

## AMD Lemonade Server (official; v2026.50.7, Dec 6 2026)

**Maturity:** high as a server/router; individual backends range from stable to experimental. Release cadence is roughly weekly (2026.49.0 on Dec 2; 2026.50.2–50.7 on Dec 4–6).

**APIs and clients:** OpenAI, Anthropic and Ollama-compatible APIs on :13305. It also has MCP tools, model aliases with active-standby failover, optional cloud offload, auto context sizing that is aware of iGPU shared memory and cgroup v2 limits, and a per-request token usage log.

**Backends on Strix Halo:**
- llamacpp vulkan/rocm
- llamacpp-hrx (experimental)
- loom/hrx (experimental; gfx1151 and R9700)
- flm (XDNA2 NPU, Windows and Linux)
- ryzenai-llm NPU (Windows only)
- vllm rocm (experimental)
- Guest backends: ds4 (DeepSeek V4 Flash), rocmfpx, halogen, gufo, and the nathanw Vulkan and halobox ROCm llama.cpp forks

It also bundles whisper, kokoro, sd-cpp and TheNoise for other modalities.

**Install:** easy. Arch extra repo, Debian Trixie .deb, Fedora 43+ .rpm, Ubuntu PPA, Snap or Docker.

**Performance:** depends on the backend. Phoronix's October 2026 review found Vulkan still consistently faster than ROCm inside Lemonade on Strix Halo, with ROCm giving lower latency.

**Caveats:** NPU hybrid is limited to small models and short NPU context. A third-party report describes Vulkan shared-memory leaks over long runs. Tool-calling quality depends on the backend.

Source: https://github.com/lemonade-sdk/lemonade ; https://github.com/lemonade-sdk/lemonade/releases ; https://phoronix.com/review/lemonade-vulkan-rocm ; https://lilting.ch/en/articles/lemonade-strix-halo-verification

## AMD HRX / Loom (loom-serve, hrx-loom 0.3.0) — new official AMD engine

**What it is:** an AMD compiler, runtime and serving stack (rocm.github.io/hrx-system/loom). It talks to the amdgpu kernel driver directly with no ROCm install needed, installs with `pipx install hrx-loom[hf]`, and runs on Windows and Linux. Its status is "tech preview / early experimental". It landed in Lemonade 2026.49 (PR merged Nov 24 2026). Models come as curated loom-fun Hugging Face packages (50+), including Qwen4-35B-A3B, Qwen3.8-27B MXFP4 and Inkling 2 Mini.

**Qwen4-35B-A3B Q4_K_M with MTP** (package card measured 2026-12-06 at 85 W, comparing against the best llama.cpp backend):
- Decode: 96 tok/s, +94% (87.6 at 32K context, +97%)
- Prefill: 2,883–3,272 tok/s from 1K–32K, +212–233%
- 4-stream aggregate: 201 tok/s, +73%
- Supports 1M context.

**Other claims:** Phoronix reported a separate AMD experiment with 1.5–2.1x 32K prefill over llama.cpp ROCm and 1.9x over Vulkan.

**Serving:** OpenAI-compatible, hosts several models at once with per-modality batching, and has drain/resume endpoints. Tool support is marked per model. loom-serve has **no authentication**, so do not expose it directly.

**Related:** a separate llama.cpp HRX backend (ggml-hrx, proposed by Stella Laurenzo; Lemonade 11.9) claims +30–50% prefill and 0–10% decode over Vulkan/HIP. It is not upstream yet.

Source: https://rocm.github.io/hrx-system/loom/ ; https://huggingface.co/loom-fun/Qwen-Qwen4-35B-A3B-loom ; https://github.com/lemonade-sdk/lemonade/pull/4162 ; https://www.phoronix.com/news/Lemonade-2026.49 ; https://phoronix.com/news/AMD-HRX-Loom-Experiment ; https://www.phoronix.com/news/Lemonade-11.9-ROCm-HRx

## Gufo (gufo-org/gufo, MIT, ~1.4k stars, v0.40.0 Dec 4 2026)

**What it is:** an open-source engine tuned only for Strix Halo with 128 GB. It is the most-starred of the new Strix-native engines, releases every few days, runs natively on Linux (Windows port merged), and ships as a single binary, Podman image, .deb or Nix package. It is also a Lemonade guest backend and has a kyuz0 `rocm-10.0-gufo` toolbox.

**Models** (a curated set, each quality-checked against a reference implementation): Qwen3.8 Flash-Next (about 180B MoE), Qwen3.8 27B, Qwen4 35B-A3B, DeepSeek V4.1 Flash (experts streamed from SSD), Inkling 2 Mini, EmbeddingGemma 2, Qwen3-Reranker, Qwen3 ASR/TTS (TTS can run on the NPU), Qwen-Image 2.1, MiniMax H3 video, and every loom-fun package through Loom kernels. Extensions add more models.

**Measured on its own model pages:**
- **Flash-Next:** prefill 1,801 tok/s; decode up to 117 tok/s with MTP for one user; 246 tok/s aggregate for 8 users (Oct 2026). DFlash2 adds 5–22% on top.
- **Qwen4-35B-A3B Q4:** prefill 3,336 tok/s at 2K and 3,123 at a 32K cached prefix; autoregressive decode 58 tok/s. With DFlash2: 129 tok/s for 1 user and 220 aggregate for 8 (Dec 7).
- **DeepSeek V4.1 Flash, streamed:** prefill 1,072 tok/s; decode 18.5 autoregressive, 26 with DSpark, 82 aggregate for 8 users.
- **Independent Framework-forum test:** prefill about 70% faster than llama.cpp Vulkan, with similar plain autoregressive decode.

**API:** OpenAI Chat Completions and Responses, Anthropic Messages, and llama-server routes (llama-swap compatible). Tools with grammar-constrained calls, strict JSON schema, reasoning controls, /metrics, a disk prompt cache built for coding agents, and concurrent sessions with cancellation. It **ignores API keys**, so put it behind a proxy.

**Caveats:** early forum reports of occasional tool-call failures; the model list is deliberately narrow.

Source: https://github.com/gufo-org/gufo ; https://github.com/gufo-org/gufo/blob/main/docs/server.md ; https://github.com/gufo-org/gufo/tree/main/docs/models ; https://community.frame.work/t/gufo-the-all-in-one-strix-halo-inference-engine/85083

## Halogen Flash Server (peonist-ai, ~1.6k stars, 0.22.2) — closed-source, free

**What it is:** an engine hand-written for gfx1151 and Qwen3.8-Flash-Next (179.55B MoE at 4.16 bpw), with additional images for Qwen3.8-27B, Qwen4-35B-A3B, and previews for Flint 40B and Inkling-2-Mini. Licensed under a free EULA that allows commercial use; the source is not published (a clean-room AGPL reimplementation, chlorine-server, exists). Installs with one Podman command.

**Flash-Next at defaults** (85 W, kernel 7.0, ttm 100 GiB):
- Decode: 100 tok/s on code, 70 on prose, 88 on tool calls
- Prefill: 1,983 / 1,876 / 1,796 tok/s at 8K / 32K / 131K
- Agent turn at 30–96K context: 2.1 s, with the first token in 1.2 s
- Cold 34K-token first turn: 19 s

**Qwen4-35B-A3B:** 161 tok/s for one stream (greedy, drafting), 436 tok/s aggregate at 64 streams, about 3,400 tok/s prefill.

**Correctness:** at temperature 0, output is byte-identical to non-speculative decode.

**API and features:** OpenAI including Responses (Codex), Anthropic Messages (Claude Code), sessions, an optional API key, a disk prompt cache, and small NPU models (ASR, TTS, image).

**Limits:** fixed KV slots (up to 64, sweet spot 4), no preemption, native Linux only (no WSL2), and gfx1151 only.

Source: https://github.com/peonist-ai/halogen-flash-server ; https://github.com/peonist-ai/halogen-flash-server/blob/main/docs/limits.md ; https://github.com/peonist-ai/halogen-flash-server/blob/main/LICENSE.md

## llama.cpp (upstream; Vulkan RADV / ROCm HIP) and forks

**Maturity:** the most mature and broadest option. MTP and DSpark speculative decoding are merged upstream. kyuz0's toolboxes rebuild automatically on every master commit:
- `vulkan-radv`: "most stable, recommended for most users"
- `rocm-10.0`
- Experimental forks: `strix-llama` (retained-PM4 ROCr), `vulkan-radv-performance` (Nathanw fork), `rocmfpx` (FP3/FP4/FP6/FP8 formats), EngramHalo, and AMD's `hrx-staging`

**Tuning:** use `-fa 1` and `--load-mode none` (or `-dio`) on Strix Halo. For HIP builds use GPU_TARGETS=gfx1151, GGML_HIP_ROCWMMA_FATTN and GGML_HIP_NO_VMM, plus ROCBLAS_USE_HIPBLASLT=1. On Ubuntu 24.04, Vulkan builds need a newer glslc.

**Typical numbers:**
- Qwen3.5/3.6-35B-A3B on build b9870: Vulkan about 80 tok/s decode versus HIP about 59; HIP wins prefill (about 830 versus 558 tok/s). Vulkan aggregate peaks around 146 tok/s at 8 parallel requests and drops at 16.
- Qwen3.8-Flash-Next Q4_K_XL with MTP on the strix-llama ROCm 10 fork: 1,207 tok/s prefill at 2K (1,055 at 32K), 43.9 tok/s decode, roughly half of Gufo or Halogen.
- gpt-oss-120b: about 50–56 tok/s decode.
- Loom's card puts the best llama.cpp result for Qwen4-35B-A3B at about 49 tok/s decode and about 900–1,000 tok/s prefill.

**API:** llama-server provides OpenAI-compatible chat and completions, Jinja tool calling, router mode (models.ini), slots/parallel, and RPC/RDMA for multiple nodes.

**Open gfx1151 issues as of Dec 2026:**
- HIP prefill regression of about 19% since #31617 (#33603)
- Vulkan device-lost errors (#30010, #27076)
- Qwen4 Vulkan crash with cooperative matrices (closed; workaround GGML_VK_DISABLE_COOPMAT=1)
- RAM prompt cache leaking across conversations under concurrency (#27148)
- MTP/DSpark greedy outputs diverging on quantized models (#25618)

Pin a known-good build; one user pinned b9870 after b9871 regressed decode by 8%.

**ik_llama.cpp:** active (3.5k stars), but no Strix-specific work or issues were found. It is CPU- and CUDA-focused and not recommended here.

Source: https://github.com/kyuz0/amd-strix-halo-toolboxes ; https://github.com/ggml-org/llama.cpp/discussions/20856 ; https://github.com/ggml-org/llama.cpp/issues/33603 ; https://github.com/ggml-org/llama.cpp/issues/27148 ; https://github.com/lemonade-sdk/llamacpp-rocm/issues/7 ; https://runaihome.com/blog/ryzen-ai-max-395-strix-halo-local-llm-2026/

## vLLM / SGLang on gfx1151

**vLLM:**
- kyuz0's amd-strix-halo-vllm-toolboxes (552 stars) tracks stable vLLM on ROCm 10.0, using patch_strix.py to gate AITER MoE/FP8 and fix RMSNorm registration.
- Tested models include gpt-oss-120b, Qwen3.6-35B-A3B, Qwen3.5-122B-A10B AWQ, MiniMax-M2.7 (TP=2 across two boxes), gemma-4 and DeepSeek-V4-Flash with DSpark.
- gfx1151 has no native FP8. The README says its benchmarks are historical.
- Single-stream performance is weak: about 20 tok/s on a 35B-A3B versus about 60–80 for llama.cpp; Llama-3.1-8B BF16 reaches only about 14 tok/s decode on one stream.
- It does batch well: about 160–180 tok/s offline, and one report gives about 407 tok/s at 64 concurrent requests on an 8B.
- Lemonade lists vLLM ROCm as experimental.
- Reported problems include GPU hangs with PyTorch flash attention and RCCL that needs patches for RDMA.

**libstrix** (asf0, Dec 2026) is a vLLM plugin that swaps in gfx1151 HIP kernels and can optionally run prefill projections on the NPU. It claims 11–31x faster prefill than stock vLLM at 64K and 1.9–2.4x faster decode, with KLD 0.001–0.006, and ships one-command Docker recipes.

**SGLang** has an official gfx1151 Docker image (rocm/sgl-dev, rocm-gfx1151.Dockerfile). It needs `--attention-backend triton` and SGLANG_USE_AITER=0. No Strix Halo performance data was found, so maturity is low.

**Verdict:** only worth it for multi-user batch serving. A single-user agent box is better served by the engines above.

Source: https://github.com/kyuz0/amd-strix-halo-vllm-toolboxes ; https://github.com/asf0/libstrix ; https://docs.sglang.io/platforms/amd_gpu.html ; https://docs.tokios.com/guides/vllm-strix-halo ; https://vdf.ai/blog/strix-halo-local-llm/

## DeepSeek V4.x Flash engines: ds4 (DwarfStar), Maya, Gufo

DeepSeek V4 Flash is a 284B-total, 13B-active MoE.

**ds4:**
- Antirez's engine, integrated as an experimental Lemonade backend in 11.8 (Aug 2026). AMD's developer playbook calls it "one of the best-performing implementations" on Strix Halo and gives install steps through ai-toolbox-cockpit and a ds4-rocm-10.0 toolbox.
- Quant sizes: IQ2_XXS (80.8 GB, recommended for 128 GB), hybrid Q2/Q4 (97 GB), Q4 (153 GB, needs two Halo boxes).
- OpenAI- and Anthropic-compatible endpoints, plus a disk KV cache.
- A community fork claims up to 32 tok/s decode (unverified).

**Maya** (kyuz0 `rocm-10.0-maya`) runs GLM-5.3-Flash (94.7 GB) with MTP and DeepSeek-V4.1-Flash with experts read from NVMe. It is limited to one sequence and about 68K context.

**Gufo** DeepSeek V4.1 Flash (Dec 4): prefill 1,072 tok/s; decode 18.5 autoregressive or 26 with DSpark; 82 tok/s aggregate for 8 users.

**Verdict:** these are the highest-capability models that fit, but decode is slow (about 18–32 tok/s) and the stacks are less mature. Good for a "smart" fallback model, not as the always-on default.

Source: https://developer.amd.com/playbooks/deepseek-v4-flash-ds4 ; https://phoronix.com/news/AMD-Lemonade-11.8 ; https://github.com/gufo-org/gufo/blob/main/docs/models/deepseek-v4.1-flash.md ; https://github.com/kyuz0/amd-strix-halo-toolboxes

## Other new Strix-native engines (Dec 2026)

- **Crucible** (jaedync, 65 stars): an ExLlama-style EXL3/FP8 engine for gfx1151. Qwen4-35B-A3B at 5.05 bpw: 3,358 tok/s prefill at 4K and 1,908 at 1M context; decode 108 tok/s on code at 4K, 69 on prose. Flash-Next decode 65–77 tok/s at 32K. OpenAI API, tools, SSD KV cache. Single maintainer. This is the practical "ExLlama on AMD"; ExLlamaV2/V3 proper remain CUDA-focused.
- **Super Roc** (8 stars): GGUF and ROCmFP4, OpenAI and Anthropic APIs with tools, works as a Lemonade backend. Qwen4-35B-A3B: about 2,450–2,700 tok/s prefill, 85–92 decode; the author reports Loom 0.3.0 is faster on prefill.
- **Radiance 2.6** (kyuz0 radiance-rocm-10.1 toolbox): Qwen4 IQ8R with DFlash2 to 1M context, config-file server.
- **ROCmFPX:** a llama.cpp-derived build with FP3–FP8 formats and agent presets.
- **EngramHalo.cpp, strix-llama.cpp, 1bit engine** (Apache-2.0, GPU and NPU inside Lemonade), **Atlas, rivoli** (Rust, for GLM5.2 and Kimi K3), **strix-hybrid:** all small or early projects.
- **MLX Engine ROCm** (lemon-mlx-engine): claimed about +80% on small models in April 2026, but was deprecated in September 2026 in favour of "LSE".

Most of these numbers are self-reported.

Source: https://github.com/jaedync/crucible-strix-halo ; https://github.com/kingjones30/superroc ; https://github.com/kyuz0/amd-strix-halo-toolboxes ; https://github.com/lemonade-sdk/lemonade/issues/1642 ; https://github.com/1bit-MONSTER/engine

## NPU (XDNA2) runtimes: FastFlowLM, Ryzen AI OGA hybrid, ONNX Runtime GenAI HIP EP

**FastFlowLM:** its team joined AMD in July 2026, and FLM 1.0 shipped in August 2026 under the ROCm umbrella. It supports Linux on XDNA2 and is integrated in Lemonade (FLM 1.0.14). NPU kernels are proprietary but free up to a revenue cap. On Strix Halo it suits small models (8B or less) and embeddings, ASR and drafting at low power. One container reports about 52 tok/s at 16K context on small models. For large MoE models the iGPU wins by a wide margin.

**FastFlow SDK v1.0.13** adds a GPU path through ONNX Runtime GenAI with the HIP execution provider. AMD reports about 43% lower time-to-first-token and about 7% higher decode than llama.cpp Vulkan at 16K on Strix Halo (AMD's own figures).

**Ryzen AI Software 1.7 OGA hybrid** (NPU prefill, iGPU decode) is Windows-only in Lemonade (`ryzenai-llm`) and limited to small models with a 2–3K NPU context.

**NPU-assisted GPU engines:** Gufo found NPU drafting and second-model experiments did not beat GPU-only runs; it uses the NPU only for TTS. libstrix optionally offloads prefill projections to the NPU. Halogen runs small ASR, TTS and image models on the NPU alongside the GPU.

**Verdict:** for a 24/7 agent box, the NPU is useful for always-on side services (wake word, ASR, embeddings), not the main LLM.

Source: https://phoronix.com/news/FastFlowLM-1.0 ; https://amd.com/en/blogs/2026/fastflowlm-joins-amd-to-advance-ai-inference.html ; https://www.amd.com/en/developer/resources/technical-articles/2026/fastflow-now-runs-on-amd-gpus.html ; https://ryzenai.docs.amd.com/en/1.7/hybrid_oga.html ; https://github.com/oresk/lemonade-npu-toolbox ; https://sleepingrobots.com/dreams/lemonade-server-npu-strix-halo/

## Ollama, LM Studio, MLC-LLM

**Ollama:** works through ROCm or Vulkan (OLLAMA_VULKAN=1), but its vendored llama.cpp lags upstream. Issue #15601 measured Ollama 0.20.5 at about 34 tok/s versus about 52–56 tok/s for standalone llama.cpp on the same machine, a gap of about 56% from missing Wave32 flash attention and graphics-queue PRs. The issue was still open as of June 2026. Users report ROCm output corruption after several turns. Not recommended as the primary engine; Lemonade exposes an Ollama-compatible API instead.

**LM Studio:** a desktop GUI with Vulkan and newer ROCm llama.cpp runtimes. Its ROCm runtime has had load failures (bug #1395), Linux ROCm on gfx1151 was reported broken earlier in 2026, and it lags upstream. Fine for interactive Windows use, not for a headless 24/7 server.

**MLC-LLM:** still maintained (23.5k stars, last pushed Nov 2026), but no 2026 Strix Halo-specific work or benchmarks were found. Low priority.

Source: https://github.com/ollama/ollama/issues/15601 ; https://github.com/lmstudio-ai/lmstudio-bug-tracker/issues/1395 ; https://community.frame.work/t/llms-under-linux-lm-studio-not-using-gpu/75753 ; https://discourse.nixos.org/t/how-to-llama-on-amd-strix-halo/74363

## AMD agent software: GAIA and Lemonade as the agent backend

**AMD GAIA** (MIT, 1.7k stars; v0.27.2 Dec 5 2026, v0.28.0-rc1 Dec 7) is AMD's open-source framework and SDK for local agents.
- Its native agent, gaiacpp, is an 11–19 MB binary using under 30 MB of RAM.
- It provides MCP tools (files, shell, documents, code and web search), Claude Code plugins, Python and C++ SDKs, and evals with an auto-fix loop.
- It runs on Windows, Linux and macOS, using Lemonade as its local model backend, with optional cloud providers.

**AMD's agent positioning:** AMD markets Ryzen AI Max and Halo as "agentic PCs" (Ryzen AI Halo blog: up to 34% faster agent orchestration than DGX Spark, AMD's own claim).

**Third-party agents:** for an agent harness such as Hermes, OpenClaw-style agents, Codex or Claude Code, the key engine features are Anthropic and Responses API support plus prompt caching. Gufo and Halogen both document Codex and Claude Code setups.

Source: https://github.com/amd/gaia ; https://www.amd.com/en/blogs/2026/amd-ryzen-ai-halo-is-designed-for-the-agentic-era.html

## Benchmark summary for big MoE models on Strix Halo (single box, 128 GB)

**Qwen3.8-Flash-Next (about 180B MoE):**

| Engine | Prefill (tok/s) | Decode (tok/s) |
|---|---|---|
| Halogen | 1,983 at 8K, 1,796 at 131K | 70 prose / 100 code |
| Gufo | 1,801 | up to 117 with MTP; 246 aggregate for 8 users |
| llama.cpp strix-llama ROCm 10 fork | 1,207 | 43.9 with MTP |
| Crucible EXL3 | about 1,978 at 32K | 65–77 |

**Qwen4-35B-A3B Q4:**

| Engine | Prefill (tok/s) | Decode (tok/s) |
|---|---|---|
| Halogen | about 3,400 | 161 for one stream; 436 at 64 streams |
| Gufo | 3,336 | 58 autoregressive; 129 with DFlash2; 220 for 8 users |
| Loom | 2,883–3,272 | 96 (MTP); 201 for 4 streams |
| Crucible | 3,358 | 108 on code |
| Super Roc | 2,450–2,700 | 85–92 |
| llama.cpp (best backend) | about 900–1,000 | about 49 |

**DeepSeek V4.1 Flash (284B):** Gufo prefill 1,072 tok/s, decode 18.5–26; ds4 up to about 32 tok/s decode (claimed).

**Older reference points on llama.cpp:** gpt-oss-120b about 50–56 tok/s decode; Qwen3-Coder-30B-A3B about 98 tok/s on RADV; dense 70B about 5–11 tok/s.

**Caveats:** almost all figures are self-reported at about 85 W. Speculative-decode numbers vary with content (code and JSON gain the most). Concurrency methods differ between projects, so cross-engine comparisons are only indicative.

Source: Gufo, Halogen, Loom HF card, Crucible, Super Roc, kyuz0 READMEs (URLs in other findings) ; https://github.com/ggml-org/llama.cpp/discussions/20856 ; https://runaihome.com/blog/ryzen-ai-max-395-strix-halo-local-llm-2026/

## Ranked recommendation: always-on 24/7 personal agent box

**Host:**
- Ubuntu 24.04 HWE or 26.04, or Fedora 44, on kernel 6.18.4 or later (7.x or 7.4 preferred) with CONFIG_HSA_AMD_SVM.
- linux-firmware newer than the broken 20251125 build.
- BIOS UMA at minimum; amd-ttm set to about 100–110 GB.
- ROCm 10.0/10.1 only inside containers.
- Podman Quadlets or systemd services with restart policies, and a reverse proxy with authentication in front, because Gufo ignores API keys and loom-serve has no auth.

**Ranking:**
1. **Gufo** as the primary engine, serving Qwen3.8-Flash-Next (or Qwen4-35B-A3B for faster multi-session work). It is open source and releases very actively, with OpenAI, Responses and Anthropic APIs, grammar-constrained tool calls, an agent-oriented disk prompt cache, concurrency, and embeddings, rerank, ASR and TTS in one binary. A Lemonade guest backend and kyuz0 toolbox are available.
2. **Halogen Flash Server** if you are committed to Flash-Next and want the lowest agent-turn latency (1.2 s to first token deep in a session). It is closed source under a free EULA, single model family, fixed slots.
3. **llama.cpp, Vulkan RADV toolbox** (ROCm 10 for prefill-heavy and embedding work), behind llama-server router or llama-swap. The most mature and broadest model coverage; keep it as the fallback and pin a known-good build.
4. **Lemonade Server with Loom/HRX.** The best official packaging, multi-modality and API breadth, and Loom's Qwen4 numbers rival Gufo, but Loom is still a tech preview. A good front door that can host options 1–3 as backends.
5. **vLLM (kyuz0 toolbox with libstrix) or SGLang** only for multi-user batch throughput.
6. **ds4 / Maya / Gufo DeepSeek V4.1 Flash** as an on-demand "big brain" model; slow decode.
7. **FastFlowLM or Lemonade NPU** for low-power side models.

**Avoid as primary:** Ollama (lagging llama.cpp, about 35% slower), LM Studio (GUI, flaky ROCm), MLC-LLM, the MLX engine (deprecated), and single-maintainer experiments (Super Roc, 1bit, Atlas, rivoli) for production uptime.

Source: Synthesis of all sources above

