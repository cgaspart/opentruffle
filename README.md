<p align="center">
  <img src="assets/icon.svg" width="84" height="84" alt="opentruffle logo">
</p>

<h1 align="center">opentruffle</h1>

<p align="center">
  <strong>Your private, always-on AI that learns while you sleep.</strong><br>
  Local memory, autonomous agents, an interactive context map, and nightly on-device fine-tuning — on hardware you own.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-5546cc?style=flat-square" alt="License: AGPL-3.0"></a>
  <a href="https://github.com/cgaspart/opentruffle/releases/latest"><img src="https://img.shields.io/github/v/release/cgaspart/opentruffle?style=flat-square&color=b8613f" alt="Latest release"></a>
  <a href="https://github.com/cgaspart/opentruffle/discussions"><img src="https://img.shields.io/badge/community-Discussions-8f7df2?style=flat-square" alt="GitHub Discussions"></a>
  <a href="https://codespaces.new/cgaspart/opentruffle?quickstart=1"><img src="https://img.shields.io/badge/sandbox-Open_in_Codespaces-1f6f5c?style=flat-square" alt="Open in GitHub Codespaces"></a>
</p>

<p align="center">
  <a href="#try-the-sandbox">Try the sandbox</a> ·
  <a href="#why-dream-is-different">Dream</a> ·
  <a href="docs/hardware.md">Hardware</a> ·
  <a href="docs/benchmarks.md">Benchmarks</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="docs/install.md">Install</a> ·
  <a href="docs/omarchy.md">Omarchy</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/privacy.md">Privacy</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/home-dark.webp">
  <img src="docs/screenshots/home-light.webp" alt="The Home feed: cards the assistant wrote on its own, with a morning briefing, a dinner reservation, a one-tap coffee order, a delivery tracker and a watchlist.">
</picture>

**opentruffle** turns a single machine on your desk or in your homelab into a private, always-on personal AI appliance. No cloud inference. No subscriptions. Everything — conversation, long-term memory, embeddings, voice, autonomous agents, and nightly model training — runs locally on your hardware and reaches your phone and desktop as an installable web app over Tailscale or your LAN.

- **Learns while you sleep (Dream).** Once you have enough lessons from your corrections, Dream trains a new adapter overnight in an offline container. It only activates the adapter if personalization improves without regressions. You can roll back in one tap.
- **100% local & private.** Zero telemetry. Models, memory, voice, and training stay on your hardware. Air-gap mode drops all outbound internet traffic at the firewall while keeping LAN access working.
- **Background agents.** Use the Home feed, persistent memory, the interactive context map and sandboxed MCP apps. For work on the host, [server tasks](docs/server-tasks.md) can run Bash and edit files as the OpenTruffle service account. By default you approve the goal once per task.
- **Built for your homelab.** Turn a compact mini-PC into a personal AI server with a phone-first PWA, `ot` CLI, OpenAI-compatible `/v1` API, and an MCP server at `/mcp` for coding agents. AMD Strix Halo (128 GB unified memory) is our initial reference hardware, with broader hardware support on the roadmap.

> [!IMPORTANT]
> **Hardware testing is still limited.** We've verified the desktop install on one 128 GB Strix Halo machine running Omarchy. A [manually started Dream run](docs/benchmarks.md#first-full-real-data-dream-night-22-december-2026) completed on real conversations. Chat recovered, and Dream kept the base model because the personalization gain was inconclusive.
>
> The full appliance installer and live air-gap rules still need hardware testing. [Check what we've tested](docs/status.md) or [try the sandbox](#try-the-sandbox) without a GPU.

## Why Dream is different

Most local AI assistants stop at retrieval (RAG) or static system prompts. **Dream** updates the model weights themselves while you sleep:

1. **Collect lessons from real use.** Corrections and behavioural insights from your day are distilled into structured lessons and filtered by a lint pass.
2. **Train offline overnight.** Inside an isolated container with no network access, `ot-dream` runs teacher-cached top-64 log-prob self-distillation with JS-gated KL loss + anchor replay using NF4 QLoRA (covering linear layers and fused routed experts).
3. **Evaluate before promoting.** Dream uses paired bootstrap tests to check for regressions and measure personalization. At least one personalization metric must improve significantly for the adapter to go live.
4. **Hot-swap & roll back.** Dream loads promoted GGUF adapters into `llama.cpp` (`standard` and `lean`) or Gufo (`turbo`). You can inspect each night and roll back to the base model.

Read the open [7-Night Dream Personalization Experiment protocol](docs/benchmarks.md#2-7-night-dream-personalization-experiment) we are using to validate Dream on real hardware without RAG.

## A look around

<table>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dream-dark.webp">
        <img src="docs/screenshots/dream-light.webp" alt="The Dream view: one orb per night of training, with the active night marked and a note on what was learned.">
      </picture>
      <p><strong>Dream.</strong> Each night it turns the day's corrections into lessons and
      trains a QLoRA adapter. A night is kept only if it passes the evaluation gate, and you can
      roll back to any earlier orb.</p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/map-dark.webp">
        <img src="docs/screenshots/map-light.webp" alt="The context map: mail, documents, chats and images clustered into labelled islands such as Lisbon Trip and Kitchen Renovation.">
      </picture>
      <p><strong>Map.</strong> Everything it knows — mail, docs, chats, images — clustered into
      labelled islands you can zoom into, search, and ask questions of.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/convo-dark.webp">
        <img src="docs/screenshots/convo-light.webp" alt="A conversation: the assistant recalls a restaurant from an old email, books a table through an app, and waits for approval before uninstalling an app.">
      </picture>
      <p><strong>Convo.</strong> One continuous thread that never resets, with side chats. Tool
      calls are shown, and anything that changes something outside the box waits for your
      approval.</p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/memory-dark.webp">
        <img src="docs/screenshots/memory-light.webp" alt="Settings, Memory: a list of what the assistant remembers, each entry with its source, tags, date, and Edit and Forget buttons.">
      </picture>
      <p><strong>Memory.</strong> Everything it knows about you in one transparent list you can
      read, search, edit, inspect by date, and forget.</p>
    </td>
  </tr>
</table>

Built phone-first as an installable PWA with Web Push:

<p align="center">
  <img src="docs/screenshots/phone-home.webp" width="24%" alt="Home on a phone, dark theme.">
  <img src="docs/screenshots/phone-convo.webp" width="24%" alt="A conversation on a phone, dark theme.">
  <img src="docs/screenshots/phone-map.webp" width="24%" alt="The context map on a phone, dark theme.">
  <img src="docs/screenshots/phone-dream.webp" width="24%" alt="The Dream view on a phone, dark theme.">
</p>

_Screenshots are captured from the synthetic sandbox below (fictional persona data and a scripted model, not a real model's output)._

## Try the sandbox

Explore the real server and full UI with **no GPU and no model download**. The synthetic sandbox seeds a complete 90-day fictional persona (**Maya Lindqvist**, a Brooklyn product designer whose assistant is **Juniper**): mail, chats, calendar events, documents, images, memories, Home cards, a populated Context Map, and two past Dream nights.

### Option 1: Launch in the browser (GitHub Codespaces)

Click **[Open in GitHub Codespaces](https://codespaces.new/cgaspart/opentruffle?quickstart=1)**, wait for the environment to build, then run `pnpm demo` and open the forwarded port `7480`.

### Option 2: Run locally on Omarchy, Linux, or macOS

Requires Node.js 22.18+ (on Omarchy, `mise` Node is auto-detected and `pnpm` 10 is resolved automatically without `corepack`):

```sh
git clone https://github.com/cgaspart/opentruffle.git
cd opentruffle
./install.sh demo
```

Or install it as a persistent local desktop service with the `ot` CLI and an **Omarchy Web App** launcher (`Super + Space`):

```sh
./install.sh
```

The quick desktop install uses scripted replies. On a 128 GB AMD Strix Halo Linux desktop,
use [`./install.sh --managed-engines`](docs/omarchy.md#install-standard-and-turbo-on-strix-halo)
to install Standard and Turbo with local inference. This downloads about 54 GB of models.

If you already have `pnpm` 10 installed directly, `pnpm install && pnpm demo` works as well.

After ~30 seconds the demo prints `ready: http://127.0.0.1:7480`. Sign in with the passphrase **`devworld e2e passphrase`**.

Things to try in the sandbox:

- **Home:** tap **Order it** on the coffee card — it is a payment, so it pauses for your approval.
- **Convo:** ask `What was the restaurant Sam recommended?`, then `Yes, book it`, then `Please uninstall the old weather app`.
- **Map:** zoom into the islands and ask `Which restaurant did Sam recommend?`
- **Dream:** inspect the two past nights and roll back to an earlier orb.
- **Settings → Memory:** edit a memory and toggle **History** to inspect earlier versions.

Answers to these prompts are scripted so you can inspect the full plumbing without a GPU; the box lives in a temporary directory removed on exit. Use `pnpm dev` for an empty hot-reloading box — see [docs/development.md](docs/development.md) for pointing it at a real `llama-server`.

## What it does

- **Conversation.** One continuous Main thread with lossless compaction (old turns are summarised and expandable back to originals), side chats, streaming replies, attachments and vision, full-text search, and 1M-token long-context jobs.
- **Proactive Home feed.** Connected apps feed a triage and Bulletin pipeline that writes typed cards: briefings, live trackers, tables, events, one-tap actions, and approval requests. Scheduled prompts and built-in automations (morning briefing, meeting prep, weekly review) run autonomously.
- **Four-way memory.** Profile, memories, and behavioural insights written by a background reflector, retrieved by FTS5 keyword, sqlite-vec semantic vector, entity graph, and time — with full edit history and trust isolation so incoming mail/web content cannot overwrite what you said yourself.
- **Interactive Context Map.** Conversations, mail, documents, people, projects, and images projected and clustered into stable, labelled WebGL islands.
- **Dream (nightly fine-tuning).** Offline QLoRA self-distillation with automated evaluations, GGUF conversion, hot-swap, and instant rollback.
- **Sandboxed apps & MCP tools.** Apps run as MCP servers in rootless Podman containers. Built-in connectors cover mail (IMAP, Gmail), calendar & contacts (CalDAV, Google), RSS/Atom feeds, files, GitHub, Notion, Slack, Discord, Telegram, Home Assistant, Spotify, and more — plus a Python SDK, a controllable browser, and a sandbox for self-authored tools.
- **Permission gates.** A fresh box starts **read-only**. You grant write access per connection; payments, installs, and unattended actions require explicit approval.
- **Voice & meetings.** Local CPU speech-to-text and text-to-speech (`sherpa-onnx`), plus meeting transcription and notes.
- **Clients & APIs.** Installable PWA with Web Push, `ot` CLI (JSON mode + stable exit codes), OpenAI-compatible `/v1` API, and a streamable HTTP MCP server at `/mcp` for coding agents.

See [docs/features.md](docs/features.md) for the complete inventory with exact source paths.

## Hardware support & benchmarks

**AMD Ryzen AI MAX+ 395 (Strix Halo, 128 GB unified memory)** is our initial reference hardware — it fits a 35B MoE model, embeddings, reranker, and nightly QLoRA training inside one quiet mini-PC (~85 W sustained). It is our starting point, not the limit of what opentruffle aims to support.

| Platform                                       | Memory            | Inference                     | Nightly Dream           | Status                                  |
| ---------------------------------------------- | ----------------- | ----------------------------- | ----------------------- | --------------------------------------- |
| **AMD Strix Halo (`gfx1151`)** (GMKtec EVO-X3) | 128 GB unified    | `llama.cpp` Vulkan / Gufo     | ROCm QLoRA              | **Desktop install verified on Omarchy** |
| **AMD Strix Halo (`gfx1151`)**                 | 64 GB unified     | `lean` profile                | Disabled by default     | **Awaiting hardware reports**           |
| **Linux + NVIDIA GPU(s)**                      | 24–48+ GB VRAM    | `llama.cpp` CUDA              | CUDA QLoRA              | **Awaiting hardware reports**           |
| **Apple Silicon (macOS)**                      | 64–128 GB unified | Dev / external `llama-server` | Planned (MLX / PyTorch) | **Dev & sandbox today**                 |
| **Any macOS / Linux laptop**                   | 8 GB+ RAM         | Scripted mock LLM             | Simulated               | **Works today (`pnpm demo`)**           |

See the full **[Hardware Compatibility Matrix](docs/hardware.md)** (BIOS settings, OS/kernel requirements, tested devices table) and **[Benchmarks & 7-Night Dream Experiment](docs/benchmarks.md)** for target numbers, measurement protocols, and how to submit results from your machine.

### Installing on target hardware

> [!WARNING]
> **The appliance installer changes your kernel command line and hasn't been tested on real hardware.** It targets Omarchy, Arch Linux, Ubuntu 26.04 LTS and Fedora 43/44. Run `bash deploy/install.sh --dry-run` from a checkout to preview the changes.

To install directly from a local git checkout on Omarchy or Linux today:

```sh
git clone https://github.com/cgaspart/opentruffle.git
cd opentruffle
./install.sh preflight                 # check hardware, OS, kernel & firmware
./install.sh                           # quick user-level desktop install (+ Omarchy web app)
./install.sh appliance                 # full Strix Halo appliance install (--from-source)
```

To install the full appliance from the [latest signed release](https://github.com/cgaspart/opentruffle/releases/latest), verify the installer's signature before running it.

```sh
curl -fsSLO https://github.com/cgaspart/opentruffle/releases/latest/download/install.sh
curl -fsSLO https://github.com/cgaspart/opentruffle/releases/latest/download/install.sh.minisig
minisign -Vm install.sh -P RWQAXWOAwP1BmMHmbmhwnYgxJkhnBez2w9VmvHl4L75jYojK9i+bRM/O
sudo bash install.sh
```

> **Note:** On a desktop, use `./install.sh` from a git checkout instead: it needs no root and no kernel change — see [docs/omarchy.md](docs/omarchy.md) for Omarchy-specific setup and [docs/install.md](docs/install.md) for full appliance operations, profiles, Tailscale, air-gap mode, backups, and security notes (finish onboarding immediately after install, or pass `--no-lan`).

## Roadmap

```mermaid
flowchart LR
  v01["v0.1 · Hardware Proof ✓<br/>Engine pins fixed<br/>Strix Halo on Omarchy<br/>First signed release"]
  v02["v0.2 · Dream<br/>Real conversations tested<br/>1 of 7 training nights verified"]
  v03["v0.3 · Reach<br/>Ubuntu & Fedora appliance<br/>Public hardware matrix<br/>64 GB & CUDA profiles"]
  v10["v1.0 · Daily Appliance<br/>Rebase Dreams (L22)<br/>App catalog & iMessage/WA<br/>Desktop tray app"]
  v20["v2.0 · Next-Gen<br/>Masked Dream training<br/>Native iOS widgets<br/>Unified inbox"]

  v01 --> v02 --> v03 --> v10 --> v20
```

- [**v0.2.1**](https://github.com/cgaspart/opentruffle/releases/tag/v0.2.1) added desktop updates from Settings and opt-in Tailscale access, and improved layouts on the unfolded iPhone Duo.
- [**v0.2.2**](https://github.com/cgaspart/opentruffle/releases/tag/v0.2.2) upgraded `llama.cpp` to `b13810` and Gufo to `0.45.0`, enabled DFlash2 and Dream adapters on `turbo`, and fixed inverted rankings by switching to `Qwen3-Reranker-0.6B`.
- [**v0.2.3**](docs/releases/0.2.3.md) restores managed desktop engines after updates, adds server tasks and improves profile switching, passkeys, Dream setup and phone layouts.
- **In progress** — Verify that chat recovers after unattended runs and publish the remaining six nights of the [Dream personalization experiment](docs/benchmarks.md#2-7-night-dream-personalization-experiment).
- **Next (`v0.3`)** — Test the appliance installer on Ubuntu and Fedora and collect [hardware reports](CONTRIBUTING.md#reporting-results-from-real-hardware) for 64 GB Strix Halo and NVIDIA systems.
- **Later (`v1.0` → `v2.0`)** — Rebase Dreams onto newer base models, add a signed app catalog and build native iOS widgets.

See [docs/roadmap.md](docs/roadmap.md) and [docs/status.md](docs/status.md) for the complete milestone breakdown and known limits.

## How it works

One Node.js process (**core**) holds every domain module and a single SQLite database (`FTS5` + `sqlite-vec`). Model engines, apps, browser, sandbox, and the nightly Dream trainer run as rootless Podman containers reachable only by core. Polkit-gated root helpers handle privileged host tasks (air-gap `nftables`, mDNS, updates, factory reset).

```mermaid
flowchart LR
  subgraph clients["Clients"]
    pwa["PWA<br/>(iPhone, desktop)"]
    cli["ot CLI"]
    agents["Coding agents<br/>and OpenAI clients"]
  end

  subgraph box["Your appliance box (initial target: AMD Strix Halo)"]
    ts["tailscale serve :443"]
    lan["LAN TLS :7443<br/>(local CA)"]

    subgraph core["opentruffle-core (Node, user opentruffle) 127.0.0.1:7300"]
      http["Hono: /api, SSE, PWA,<br/>/v1, /mcp"]
      agent["agent<br/>runs, context, tools,<br/>permission gate"]
      mods["memory · proactive · map<br/>apps · connectors · browser<br/>sandbox · notify · ambient"]
      dream["dream orchestrator"]
      speech["speech<br/>(sherpa-onnx, CPU)"]
      sup["engine supervisor"]
      db[("SQLite<br/>FTS5 + sqlite-vec")]
    end

    subgraph engines["Engines (Quadlets, loopback only)"]
      llm["ot-llm-core :7301<br/>llama.cpp Vulkan<br/>Qwen4-35B-A3B + LoRA"]
      emb["ot-llm-embed :7302<br/>harrier-oss-v1-0.6b"]
      rr["ot-llm-rerank :7307<br/>Qwen3-Reranker-0.6B (optional)"]
      gufo["ot-gufo :7303<br/>(turbo / max profiles)"]
    end

    subgraph containers["Containers"]
      searx["ot-searxng :7304"]
      browser["ot-browser :7305/7306<br/>Chromium + noVNC"]
      apps["app containers<br/>(network ot-apps)"]
      sandbox["ot-sandbox<br/>(self-authored tools)"]
      trainer["dream-trainer<br/>ROCm PyTorch, nightly"]
    end

    root["root helpers<br/>air-gap nftables, mDNS,<br/>update, reset (polkit)"]
  end

  pwa --> ts
  pwa --> lan
  cli --> ts
  cli --> lan
  agents --> ts
  ts --> http
  lan --> http
  http --> agent
  agent --> mods
  agent --> llm
  mods --> emb
  mods --> rr
  agent -.->|turbo / max| gufo
  mods --> searx
  mods --> browser
  mods --> apps
  mods --> sandbox
  dream --> sup
  sup --> llm
  sup --> trainer
  core --> db
  http -.-> root
```

- **Contracts first.** Every API body, event, card, schedule, and module interface is a Zod schema or TypeScript interface in [`packages/shared`](packages/shared/src).
- **One composition root.** Each package exports a `create<X>(deps)` factory; only [`packages/server/src/core.ts`](packages/server/src/core.ts) wires them together.
- **Hardware behind interfaces.** The GPU supervisor, Dream trainer, Podman, and systemd sit behind injectable interfaces with fakes — letting the entire stack run and test on any laptop.

Read [docs/architecture.md](docs/architecture.md) for the end-to-end message flow, memory pipeline, Dream state machine, and security model.

## Privacy

- **Zero telemetry.** No analytics, usage statistics, or crash reports are ever sent.
- **Local by default.** Conversations, memory, embeddings, speech, and nightly Dream fine-tuning run on your machine. Frontier cloud handoff is strictly opt-in and off by default.
- **Explicit outbound inventory.** Out of the box, optional web search, morning briefing feeds, typed link previews, and opening the app catalog make outbound requests — every single one is documented in [docs/privacy.md](docs/privacy.md).
- **Air-gap mode.** One toggle drops all outbound internet traffic (including DNS) for the service user while keeping your LAN reachable.

## Documentation

| Document                                     | What it covers                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [docs/hardware.md](docs/hardware.md)         | Hardware compatibility matrix, BIOS/OS setup, and community hardware reports              |
| [docs/benchmarks.md](docs/benchmarks.md)     | Target baselines, reproducible benchmark guide, and the 7-Night Dream Experiment protocol |
| [docs/roadmap.md](docs/roadmap.md)           | Milestones from `v0.1` hardware validation to `v2.0`                                      |
| [docs/status.md](docs/status.md)             | What is tested and how, what is not built yet, and every known limit                      |
| [docs/features.md](docs/features.md)         | Area-by-area feature inventory with code paths                                            |
| [docs/install.md](docs/install.md)           | Installing and operating a box: profiles, Tailscale, air-gap, updates, backups            |
| [docs/omarchy.md](docs/omarchy.md)           | Omarchy Linux guide: one-command desktop install, web app launcher, Limine & UFW setup    |
| [docs/development.md](docs/development.md)   | Running on a laptop, repo layout, commands, and test tiers                                |
| [docs/user-guide.md](docs/user-guide.md)     | Using opentruffle day to day, view by view                                                |
| [docs/architecture.md](docs/architecture.md) | Internals: processes, memory pipeline, Dream state machine, security model                |
| [docs/privacy.md](docs/privacy.md)           | Complete table of outbound connections, air-gap rules, and storage locations              |
| [docs/app-sdk.md](docs/app-sdk.md)           | Building MCP apps with the manifest and Python SDK                                        |
| [docs/design-spec.md](docs/design-spec.md)   | Original design specification (where code differs, code is authoritative)                 |

## Contributing

Contributions of every kind are welcome:

- **Own target hardware?** Open a [Hardware report](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) with `ot doctor` output, benchmarks, or Dream smoke-test results.
- **Looking for a place to start?** Browse open [`good first issue`](https://github.com/cgaspart/opentruffle/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) and [`help wanted`](https://github.com/cgaspart/opentruffle/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22) issues.
- **Have ideas, setups, or questions?** Join [GitHub Discussions](https://github.com/cgaspart/opentruffle/discussions).

Read [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, PR checks, and package boundary rules, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for community expectations. To report a security vulnerability, follow [SECURITY.md](SECURITY.md) rather than opening a public issue.

## License and trademarks

[GNU Affero General Public License v3.0 (`AGPL-3.0-only`)](LICENSE). Commercial licensing is available for organizations that want to use or modify opentruffle without the copyleft obligations of the AGPL; contact the repository owner. Third-party dependencies and downloaded model notices are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md); downloaded models keep their own upstream licenses.

opentruffle is an independent open-source project initially inspired by publicly described concepts around personal AI appliances such as Deepshard's Truffle One. It is not affiliated with, endorsed by, or sponsored by Deepshard, and nothing here was measured against Deepshard's products. "Truffle", "Symphony", "Radiance" and "Conductor" are Deepshard's trademarks and appear only when referring to Deepshard's products. The software carries none of Deepshard's branding, and you name your assistant yourself during onboarding.
