# Hardware compatibility matrix

opentruffle is built to turn a quiet machine you own into an always-on personal AI appliance with
local inference, persistent memory, autonomous MCP agents, and nightly on-device QLoRA training
("Dream").

**AMD Ryzen AI MAX+ 395 (Strix Halo, `gfx1151`, 128 GB unified memory)** is our initial reference
hardware — it fits a 35B MoE model, embeddings, reranker, and nightly QLoRA training in a single
compact mini-PC (~85 W sustained). It is the starting point, not the limit of what opentruffle
targets.

## Status legend

| Status | Meaning |
| --- | --- |
| **Verified** | Full install, `ot doctor`, `pnpm test:hw`, and at least one real Dream run confirmed by hardware reports. |
| **Awaiting reports** | Implemented and tested against mocks/containers; real-hardware verification is in progress. |
| **Planned** | On the roadmap ([docs/roadmap.md](roadmap.md)); community PRs and hardware profiles welcome. |
| **Dev / Sandbox** | Runs the full server and UI locally today (mock model or external OpenAI-compatible server), not the full appliance installer. |

## Platform overview

| Platform | Memory | Inference backend | Nightly Dream | Status |
| --- | --- | --- | --- | --- |
| **AMD Strix Halo (`gfx1151`, Linux x86_64)** | 128 GB unified (≥120 GiB usable) | `llama.cpp` Vulkan / Gufo ROCm | ROCm PyTorch NF4 QLoRA | **Verified (Omarchy)** (`ot doctor`, `pnpm test:hw`, LoRA hot-swap, `ot dream doctor`); Ubuntu/Fedora appliance awaiting reports |
| **AMD Strix Halo (`gfx1151`, Linux x86_64)** | 64 GB unified (≥58 GiB usable) | `lean` profile (`llama.cpp` Vulkan, 128K ctx, 56 GiB GTT) | Disabled by default (`--no-dream`) | **Awaiting reports** (`--hardware strix-64`) |
| **Linux + NVIDIA GPU(s) (x86_64)** | 24–48+ GB VRAM | `llama.cpp` CUDA (`llama-cuda.Containerfile`) | CUDA PyTorch QLoRA (`dream-trainer-cuda.Containerfile`) | **Awaiting reports** (`--hardware cuda`) |
| **Linux + AMD discrete RDNA3/4 GPU** | 24–32+ GB VRAM | `llama.cpp` Vulkan / ROCm | ROCm QLoRA | **Planned** |
| **Apple Silicon (macOS)** | 64–128 GB unified | Local desktop + external `llama-server` / Ollama / LM Studio (LaunchAgent onboarding) | Planned (MLX / PyTorch MPS) | **Dev / Sandbox** |
| **Any macOS or Linux laptop** | 8 GB+ RAM | `mock-llm` (`pnpm demo`) | Simulated | **Dev / Sandbox** |

## Initial reference systems (AMD Strix Halo 128 GB)

Every system below uses the AMD Ryzen AI MAX+ 395 (`gfx1151`) with 128 GB unified memory and is
expected to run the Omarchy / Arch Linux / Ubuntu 26.04 LTS / Fedora 43–44 appliance installer. None
has a verified appliance report yet. One Strix Halo machine runs the Omarchy desktop install
([measured results](benchmarks.md#measured)).

| Machine | Memory | Recommended BIOS settings | Install | `ot doctor` | Dream smoke | Reports |
| --- | --- | --- | --- | --- | --- | --- |
| **GMKtec EVO-X3** | 128 GB LPDDR5X | 116.4 GiB GTT (`ttm.pages_limit=30524308`) | Omarchy desktop + supervised engines | **Passed** (1,270 tok/s / 72.8 tok/s) | **Passed** (19m 38s, LoRA hot-swap verified) | [Measured](benchmarks.md#measured) |
| **GMKtec EVO-X2** | 128 GB LPDDR5X | UMA 512 MB · Performance · TPM on | Awaiting | Awaiting | Awaiting | [Submit report](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |
| **Framework Desktop** | 128 GB LPDDR5X | UMA 512 MB · Performance · TPM on | Awaiting | Awaiting | Awaiting | [Submit report](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |
| **Minisforum MS-S1 MAX** | 128 GB LPDDR5X | UMA 512 MB · Performance · TPM on | Awaiting | Awaiting | Awaiting | [Submit report](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |
| **ASUS ROG Flow Z13 (128 GB)** | 128 GB LPDDR5X | UMA 512 MB · Performance · TPM on | Awaiting | Awaiting | Awaiting | [Submit report](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |
| **HP Z2 Mini G1a / other `gfx1151` 128 GB** | 128 GB LPDDR5X | UMA 512 MB · Performance · TPM on | Awaiting | Awaiting | Awaiting | [Submit report](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |

## Reference appliance requirements

For the full preflight checklist, kernel parameters (`amd_iommu=off`, `ttm.pages_limit`), and
step-by-step installation guide, see [docs/install.md](install.md#requirements).

- **OS:** Omarchy, Arch Linux, Ubuntu 26.04 LTS (primary), or Fedora 43/44 (`systemd >= 256`, Podman Quadlet health support). See [docs/omarchy.md](omarchy.md) for Omarchy-specific setup.
- **Kernel:** 6.18.4+ (`CONFIG_HSA_AMD_SVM=y`), `linux-firmware` != `20251125`
- **BIOS:** UMA frame buffer set to **512 MB** (so shared GTT memory stays flexible), Performance cTDP (~85 W sustained), TPM enabled for vault key sealing
- **Storage:** 300 GB free under `/var/lib/opentruffle` (models, Dream checkpoint, adapters, backups) + 40 GB for container images

## How to add your hardware to this matrix

Whether your machine is a Strix Halo mini-PC, a Linux GPU rig, or an Apple Silicon workstation:

1. Check preflight without modifying your system:
   ```sh
   sudo bash deploy/install.sh preflight
   ```
2. On an installed box, collect diagnostics and benchmarks:
   ```sh
   sudo -u opentruffle ot doctor --json
   pnpm test:hw
   ```
3. Open a **[Hardware report](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml)**
   with your hardware model, BIOS/OS/kernel versions, `doctor.json`, and `benchmark.json` (redact
   hostnames, LAN IPs, or Tailscale names first — never post credentials or vault files).

Verified reports — including failures, BIOS quirks, and thermal limits — are added directly to the
tables above and to [docs/benchmarks.md](benchmarks.md).
