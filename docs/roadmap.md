# Roadmap

This roadmap tracks opentruffle from its first release (`v0.1.0`, full v1 feature set
implemented, desktop install verified on one machine) to verified hardware releases, real Dream benchmarks, and
broader platform support. For exact test coverage and known limitations, see
[docs/status.md](status.md).

```mermaid
flowchart LR
  m1["v0.1 · Hardware Proof ✓<br/>Engine pins fixed<br/>Strix Halo on Omarchy<br/>First signed release"]
  m2["v0.2 · Dream Works ✓<br/>Qwen4 NF4 + 18-metric gate<br/>Wake/resume & eval caches<br/>First real Night 1 verified"]
  m3["v0.3 · Reach<br/>Appliance on Ubuntu & Fedora<br/>Verified hardware matrix<br/>64 GB & CUDA profiles"]
  m4["v1.0 · Daily Appliance<br/>Rebase Dreams (L22)<br/>Signed App Catalog<br/>iMessage, WA & tray app"]
  m5["v2.0 · Next-Gen<br/>Attention-masked Dream<br/>Native iOS widgets<br/>Unified inbox"]

  m1 --> m2 --> m3 --> m4 --> m5
```

## Milestone 1 — `v0.1.0`: Hardware proof & first signed release (Released 11 December 2026)

Goal: a signed release, and a verified install on real AMD Strix Halo 128 GB hardware running
Omarchy.

- [x] **Fix `llama.cpp` engine pin** (`deploy/engines/versions.env`, `packages/inference`): moved
  from `b9658` to `b13146`, and from `--no-mmap` to `--load-mode`.
- [x] **Fix Gufo engine image pin** (`deploy/containers/gufo.Containerfile`,
  `deploy/engines/gufo.env`): align release asset format and CLI flags with upstream Linux builds.
- [x] **Pin speech & reranker digests** so every downloaded model artifact is verified by recorded
  SHA-256 rather than floating tags.
- [x] **Real Strix Halo verification on Omarchy**: desktop install, `ot doctor`, the engine contract
  suite, voice, web search and the browser ([benchmarks.md](benchmarks.md#measured)).
- [x] **Publish [`v0.1.0`](https://github.com/cgaspart/opentruffle/releases/tag/v0.1.0)**: public GHCR container images, minisign-verified `install.sh`,
  release tarball, and the release signing public key in the repository.

## Milestone 2 — `v0.2.0`: Dream works (Released 22 December 2026)

Goal: Dream runs end-to-end on real conversations on a real Strix Halo desktop with full 18-metric
gating and clean engine recovery, setting up the 7-night personalization experiment.

- [x] **1. Load Qwen4.** The trainer pins `transformers` 5.27.1 and uses the fast tokenizer in
  `tokenizer-compat/` when necessary. The CPU suite trains a tiny Qwen4 model.
- [x] **2. One real run.** Run the trainer's smoke test on the hardware. *Done when five training
  steps and the GGUF export succeed, with time and peak memory recorded.* Passed on GMKtec EVO-X3
  (19m 38s, 5 steps @ 8K tokens, 161.8 s/step, 15.83 GiB NF4 + 40.08 GiB 16-bit, 51.71 MiB GGUF
  adapter served live with `POST /lora-adapters` hot-swap; [benchmarks.md](benchmarks.md#measured)).
- [x] **3. End-to-end real-data Dream night & recovery.** Supervised desktop engine stop/start,
  10 GiB free-disk pre-check ([#5](https://github.com/cgaspart/opentruffle/issues/5)), wake-on-user-activity
  with checkpoint + eval-cache resume, batched causal likelihood evals, 4K chunked prefill for
  16K needle evals, persistent base/adapter eval caching, and a full 18-metric real-conversation
  night verified on GMKtec EVO-X3 (22 December 2026: 51 real lessons, 7 steps, 5h 08m total, 0
  regressions, 8 capability/generation metrics improved including `hermes_fc` +7.0 pt, fail-closed
  gate verdict, chat & embeddings restored; [benchmarks.md](benchmarks.md#first-full-real-data-dream-night-22-december-2026)).
- [ ] **4. Full 7-Night Dream Personalization Experiment (1 of 7 nights verified).** Continue
  unattended nightly Dream runs on real conversations and publish the full 7-night curve in
  [benchmarks.md](benchmarks.md#2-7-night-dream-personalization-experiment).

A night trains only with at least 40 lessons and 50,000 scored tokens, so seven training nights can
take longer than a week. Dream adapters work with `llama.cpp` (`standard` and `lean`) and, since
[`v0.2.2`](https://github.com/cgaspart/opentruffle/releases/tag/v0.2.2), Gufo (`turbo`).
The `max` profile uses a different base model and cannot load these adapters.

## Milestone 3 — `v0.3.0`: Reach

Goal: expand beyond one 128 GB Strix Halo desktop.

- [ ] **Appliance verification**: complete a clean install on Ubuntu 26.04 LTS / Fedora 44, pass all
  of `pnpm test:hw`, LoRA hot-swap, air-gap firewall checks, and `ot dream doctor`.
- [ ] **Populate the public Hardware Compatibility Matrix** ([docs/hardware.md](hardware.md)) with
  verified community hardware reports and benchmarks.
- [ ] **Media & iOS audio polish**: check/package `ffmpeg` in the installer for video captioning and
  iOS Safari MP4 dictation.
- [ ] **Broader hardware testing** — Verify the 64 GB Strix Halo and Linux NVIDIA CUDA
  (24–48+ GB VRAM) profiles on hardware and improve Apple Silicon external-engine onboarding.

## Milestone 4 — `v1.0.0`: Daily-driver appliance & app ecosystem

Goal: polish daily reliability, backups, and third-party app distribution.

- [ ] **Signed App Store catalog** so Settings → Apps ships with audited community connectors out of
  the box.
- [ ] **Rebase Dreams (`L22`)**: replay the stored lesson archive to distil into newer base models
  when upgrading checkpoints.
- [ ] **Messaging connectors (`A23`)**: iMessage (BlueBubbles bridge) and WhatsApp (Baileys).
- [ ] **Assistant-authored apps (`A14`)** and **Truffle One manifest import shim (`A26`)**.
- [ ] **Desktop tray app (`D2`)**: lightweight Tauri tray client with global quick-ask hotkey.
- [ ] **UX & operations upgrades**: inline draft editing on approval cards (`H15`), streaming
  partial dictation transcripts (`C7`), encrypted off-box backup targets, OpenRGB support (`O7`).

## Milestone 5 — `v2.0.0`: Next-gen Dream & native clients

- [ ] **Experimental attention-masked Dream training (`L17`)** so scored completion tokens cannot
  copy teacher hints verbatim.
- [ ] **Native iOS Home & Lock Screen widgets (`D5`)**.
- [ ] **Unified inbox view (`H14`)** and **timed Home card set rotation (`H16`)**.
- [ ] **Meeting-join assistant (`A21`)**.

---

Want to help shape or build a milestone? Join [GitHub Discussions](https://github.com/cgaspart/opentruffle/discussions)
or pick up an open [`good first issue`](https://github.com/cgaspart/opentruffle/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
