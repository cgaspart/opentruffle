# Roadmap

This roadmap tracks opentruffle from its first release (`v0.1.0`, full v1 feature set
implemented, desktop install verified on one machine) to verified hardware releases, real Dream benchmarks, and
broader platform support. For exact test coverage and known limitations, see
[docs/status.md](status.md).

```mermaid
flowchart LR
  m1["v0.1 · Hardware Proof ✓<br/>Engine pins fixed<br/>Strix Halo on Omarchy<br/>First signed release"]
  m2["v0.2 · Dream Proof & Reach<br/>7-Night Dream experiment<br/>Verified hardware matrix<br/>64 GB & CUDA profiles"]
  m3["v1.0 · Daily Appliance<br/>Rebase Dreams (L22)<br/>Signed App Catalog<br/>iMessage, WA & tray app"]
  m4["v2.0 · Next-Gen<br/>Attention-masked Dream<br/>Native iOS widgets<br/>Unified inbox"]

  m1 --> m2 --> m3 --> m4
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

## Milestone 2 — `v0.2.0`: Dream proof & broader hardware (Current focus)

Goal: prove nightly on-device learning publicly and expand beyond 128 GB Strix Halo.

- [ ] **Appliance verification**: complete a clean install on Ubuntu 26.04 LTS / Fedora 44, pass all
  of `pnpm test:hw`, LoRA hot-swap, air-gap firewall checks, and `ot dream doctor`.
- [ ] **Publish the 7-Night Dream Personalization Experiment** ([docs/benchmarks.md](benchmarks.md)):
  open code, eval scores with RAG off, power draw, and before/after demo video.
- [ ] **Populate the public Hardware Compatibility Matrix** ([docs/hardware.md](hardware.md)) with
  verified community hardware reports and benchmarks.
- [ ] **Media & iOS audio polish**: check/package `ffmpeg` in the installer for video captioning and
  iOS Safari MP4 dictation; add disk-space pre-checks before Dream nights.
- [ ] **Broader hardware profiles**: add 64 GB Strix Halo profile, Linux NVIDIA CUDA profile
  (24–48+ GB VRAM), and improved Apple Silicon external-engine onboarding.

## Milestone 3 — `v1.0.0`: Daily-driver appliance & app ecosystem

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

## Milestone 4 — `v2.0.0`: Next-gen Dream & native clients

- [ ] **Experimental attention-masked Dream training (`L17`)** so scored completion tokens cannot
  copy teacher hints verbatim.
- [ ] **Native iOS Home & Lock Screen widgets (`D5`)**.
- [ ] **Unified inbox view (`H14`)** and **timed Home card set rotation (`H16`)**.
- [ ] **Meeting-join assistant (`A21`)**.

---

Want to help shape or build a milestone? Join [GitHub Discussions](https://github.com/cgaspart/opentruffle/discussions)
or pick up an open [`good first issue`](https://github.com/cgaspart/opentruffle/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
