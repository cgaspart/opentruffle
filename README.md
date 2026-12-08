<img src="assets/icon.svg" width="64" height="64" alt="">

# opentruffle

**A private, always-on personal AI that runs entirely on one AMD Strix Halo machine.**

opentruffle is an open-source (MIT) stack for a personal AI appliance. It gives you a local
assistant with long-term memory, a proactive Home feed, a map of everything it knows, apps and
tools over MCP, voice, and nightly on-device learning ("Dream") that fine-tunes the model on what
it learned that day. It targets AMD Ryzen AI Max+ 395 machines with 128 GB of unified memory. You
use it from your phone and desktop as an installable PWA, over your own Tailscale network or the
LAN.

It is an open, self-installable equivalent of Deepshard's Truffle One, built from open models and
open components. It runs entirely on your own hardware with zero telemetry: nothing leaves the box
unless you turn it on.

> **Trademark note.** opentruffle is an independent project and is not affiliated with or endorsed
> by Deepshard. "Truffle", "Symphony", "Radiance" and "Conductor" are Deepshard's trademarks. The
> software uses none of Deepshard's branding or logos. You name the assistant during onboarding;
> until then it is called "opentruffle".

---

- [Project status](#project-status)
- [Features](#features)
- [Architecture](#architecture)
- [Hardware requirements](#hardware-requirements)
- [Quickstart: laptop development (macOS or Linux, no GPU)](#quickstart-laptop-development-macos-or-linux-no-gpu)
- [Quickstart: install on a Strix Halo box](#quickstart-install-on-a-strix-halo-box)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Project status

**Pre-release (0.0.0).** Every v1 module in the [design spec](docs/superpowers/specs/2026-12-08-opentruffle-design.md)
is implemented and covered by tests, except the demo-world generator and the cross-view
end-to-end suite (see [Not built yet](#not-built-yet)). Before you rely on it, know these
limits:

- **Nothing is published yet.** There is no signed release, no published container image and no
  app catalog index. To install on a box today you build a release from your own fork (see the
  [install quickstart](#quickstart-install-on-a-strix-halo-box)).
- **It has not run on Strix Halo hardware.** The project was developed on machines without a
  Strix Halo GPU. Anything that needs the GPU, Podman or systemd sits behind an injectable runner
  and is tested with fakes. The table below shows what is tested and what still needs a real box.

| Area                                                                          | Tested with                                                                                                                  | Not yet verified on hardware                                                                            |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Agent, memory, proactive, map, apps, connectors, notify, ambient, server, CLI | Vitest unit and integration tests against in-memory SQLite + sqlite-vec and [`mock-llm`](packages/mock-llm)                  | Behaviour with the real Qwen4-35B-A3B (tool-calling quality, latency)                                   |
| Inference clients and supervisor                                              | A contract suite that runs against `mock-llm`; the same suite runs against a real `llama-server` when `OT_ENGINE_URL` is set | llama.cpp Vulkan and Gufo/ROCm launch flags, prefill and decode speed, the memory budget, LoRA hot-swap |
| Dream orchestrator                                                            | `FakeSupervisor` and `FakeTrainer` state-machine tests, lint and gate maths                                                  | A full nightly run                                                                                      |
| Dream trainer (Python)                                                        | `uv run pytest` on CPU with a tiny random Qwen-MoE-shaped model: loss golden values, a 3-step train, save and GGUF convert   | QLoRA on gfx1151 with ROCm (bitsandbytes, flash-linear-attention), the 2–6 h time budget                |
| Speech                                                                        | sherpa-onnx on CPU (macOS and Linux) with small WAV fixtures                                                                 | None (it is CPU-only)                                                                                   |
| Installer and operations                                                      | shellcheck, bats, and `install.sh --dry-run` in Ubuntu 26.04 and Fedora 44 containers                                        | A real install: kernel parameters, Quadlets, `ot doctor`, air-gap rules, updates and rollback           |
| PWA                                                                           | Vitest component tests and Playwright suites per view against a fake backend                                                 | Install to Home Screen and Web Push on a real iPhone                                                    |

The speed and memory figures in this README and in the spec come from published benchmarks of
these engines and models. They are targets, not measurements of this code.

## Features

Every item below exists in the code on `main`. Paths point at where it lives.

### Conversation (`packages/agent`, `packages/web/src/views/convo`)

- **One continuous Main thread** that never resets. Lossless compaction (LCM) summarises old
  turns, and the model can expand any summary back into the original messages
  (`history_search`, `history_read`, `history_expand`).
- **Side chats** that branch off any message, plus hidden Bulletin (proactive) and System
  (maintenance) contexts that can message each other.
- **Streaming replies** over SSE, with thinking summaries and tool calls shown collapsed above the
  answer. Messages sent while a reply is running are either **queued** or used to **steer** it.
  You can interrupt a reply.
- **Approvals** inline and by push notification when a tool wants to write.
- **Attachments and vision**: paste images and files. PDF and DOCX files are extracted to text, and
  images go to the model's vision projector.
- **Full-text search** across conversations with highlighted matches, citations with a Sources
  chip, link previews, quoted replies, and drafts that survive navigation.

### Home feed (`packages/proactive`, `packages/web/src/views/home`)

- A **proactive pipeline**: apps feed context items, a triage pass labels them, and a Bulletin run
  writes cards, notifies you or acts (writes need your approval by default).
- **Typed cards**: text, media, now-playing player, live tracker, table, event, tiles, one-tap
  action, approval, link and mood board. **Live cards** re-poll a tool. Cards expire, and an
  hourly curation pass keeps at most 12.
- **Ask any card**: each card opens its own thread seeded with its context.
- **Built-in automations**: morning briefing (08:30 by default), meeting prep before calendar
  events, a weekly review that also proposes automations for repeated manual work, research on
  each new connection, and reminders. You can add your own scheduled prompts with interval,
  time-of-day, once and cron schedules, daily windows, allowed days and script gates.

### Memory (`packages/memory`)

- A **user profile, memories and behavioural insights**, written by a background reflector after
  conversations. Every insight change is recorded with its cause.
- **Four-way retrieval**: FTS5 keyword search, sqlite-vec semantic search, an entity-graph hop and
  a temporal filter, fused with RRF. An optional cross-encoder reranker refines the result, and
  MMR keeps it diverse.
- **Bi-temporal, add-only history**: updates supersede old facts instead of overwriting them, so
  "what did I think in March?" works.
- **Trust boundaries**: content from email, chat or the web cannot overwrite what you told it
  yourself.
- A correction sweeper, a weekly review, and full editing in **Settings → Memory**.

### Context map (`packages/map`, `packages/web/src/views/map`)

- Everything it knows (documents, conversations, memories, people, projects, events) projected
  with UMAP and clustered into labelled islands with recursive k-means. Cluster identities stay
  stable from one rebuild to the next.
- A sigma.js WebGL canvas with a breadcrumb, a leaf-level constellation of real items, an
  **All time / Now** toggle, search, and an **Ask** bar that highlights matches, flies the camera
  there and answers with citations.
- `project_create` gathers related items into a project from one sentence.

### Dream: nightly learning (`packages/dream`, `python/dream-trainer`)

- When you have been idle inside the night window, the system mines **lessons** from the day's
  insight changes, lints them (no copied answers, no facts from the future), and trains a
  **QLoRA adapter** on the core model by self-distillation in a ROCm PyTorch container.
- **Eval-gated promotion**: 15 likelihood evals, IFEval and function-calling evals, and three
  personalization metrics, compared by paired bootstrap. A candidate is promoted only if it
  improves personalization and nothing regresses beyond noise.
- **Every adapter is kept.** Roll back to any night or reset to the base model. You can reject
  lessons, or review them before each Dream. The Dream gallery shows one orb per night, coloured
  by what it learned, with a first-person summary.
- **Insights-only fallback**: if the install-time smoke test (`ot dream doctor`) fails, Dream still
  curates insights but does not update weights, and the UI says so.

### Apps and tools (`packages/apps`, `packages/connectors`, `packages/browser`, `packages/sandbox`)

- **Apps are MCP servers.** Foreground tools use streamable HTTP; background cycles emit JSONL
  context on a schedule. Apps run as rootless Podman containers (512 MiB memory limit, 200 MiB
  image limit) or as local processes. Remote MCP servers connect with OAuth discovery, PKCE and a
  DCR fallback.
- **The agent can reach every tool** through `tools_find` and `app_call`, without per-thread
  allowlists. That keeps the prompt prefix stable, so llama.cpp's prefix cache stays warm.
- **Per-connection permissions**: Read only (the default), Read and write, or Auto review, where
  a reviewer pass follows your notes. Payment tools ask for approval even under Read and write,
  unless you set an auto-pay limit.
- **Built-in connectors**: Gmail and Google Calendar (with Contacts), IMAP/SMTP, CalDAV/CardDAV,
  Slack, Telegram, Discord, Spotify, Notion and GitHub (remote MCP), Home Assistant, Files and
  Obsidian folders, Alpha Vantage, arXiv and the Internet Archive. Web search uses SearXNG by
  default, or Brave or Exa with a key.
- A **local browser** (agent-browser, Chromium, noVNC) with a persistent profile per site. You
  sign in yourself through noVNC, and site skills cover a few common flows.
- **Self-authored tools**: the assistant can write a Python tool (with your approval) that runs in
  a sandbox container and composes existing tools through the permission gate.
- An **app SDK** for Python, an app template, and `ot apps create/validate/deploy`
  ([docs/app-sdk.md](docs/app-sdk.md)).
- An optional **frontier handoff** (`ask_frontier`, Anthropic or OpenAI key). It is off by
  default, asks before each use, and is blocked in air-gap mode.

### Voice and meetings (`packages/speech`)

- Speech-to-text with Parakeet-TDT-0.6B-v3, voice activity detection with TEN-VAD, and
  text-to-speech with Kokoro-82M. All three run on the CPU with sherpa-onnx, so they never compete
  with the LLM for the GPU.
- Dictation in the composer, optional spoken replies, and **meeting notes** from the microphone
  or from a shared browser tab (`getDisplayMedia`), with a transcript and summary.

### Clients and APIs (`packages/web`, `packages/server`, `packages/cli`)

- An **installable PWA** for iOS, macOS, Windows and Linux, with Web Push in the Declarative Web
  Push format, a `+` quick menu and onboarding.
- **Sign-in** with a passphrase (argon2id), passkeys (WebAuthn) and 10 recovery codes, plus
  scoped API keys.
- An **OpenAI-compatible API**: `/v1/models`, `/v1/chat/completions` and `/v1/embeddings`
  (also at `/if2/v1/*`).
- An **MCP server** at `/mcp` so Claude Code, Codex and other agents can talk to the box
  (`convo_send`, `convo_history`, `memory_search`, `memory_write`, `home_cards`,
  `schedule_create`).
- **iOS Shortcuts** endpoints (`/api/shortcuts/ask`, `/api/shortcuts/summary`).
- The **`ot` CLI**: a conversation REPL and one-shot JSON with stable exit codes, apps, models,
  doctor, profiles, air-gap, backups, updates. [Agent skills](docs/agent-skills/README.md) and
  [`llms.txt`](docs/llms.txt) are included for coding agents.

### Privacy and operations (`deploy/`, `packages/server`, `packages/notify`, `packages/ambient`)

- **Zero telemetry.** The only optional outbound call is the daily update check, which is off
  until you turn it on.
- **Air-gap mode**: nftables drops every packet the `opentruffle` user sends to anything other
  than loopback and private ranges. Containers are included. A verify panel shows the drop
  counters and runs a test connection.
- A **credential vault** sealed with `systemd-creds` (TPM2 when present).
- **Remote access** through `tailscale serve` (Headscale works too), or the LAN at
  `https://opentruffle.local:7443` with a name-constrained local CA.
- **Engine profiles**: `standard` (llama.cpp Vulkan, Q6), `lean` (Q4, no reranker), `turbo`
  (Gufo, faster prefill, Dream adapters inactive) and `max` (Gufo with Qwen3.8-Flash-Next,
  Dream off). Switching rolls back if the new engines fail.
- **Signed updates** with automatic rollback, nightly backups (the last 7 are kept), factory reset,
  and `ot doctor` (engine health, benchmark, tool-call canary, KV memory check).
- Notifications by Web Push, a Telegram bot or ntfy, with quiet hours. **Ambient light** (WLED or
  a Home Assistant light) shows whether the assistant is idle, thinking, needs attention or is
  dreaming.

### Not built yet

- Planned for v1.x or later (spec §1): a Tauri tray app, iMessage (BlueBubbles) and WhatsApp
  bridges, OpenRGB lighting, importing Truffle app manifests, scaffolding apps from Convo,
  "rebase dreams" onto a new base model, native iOS widgets, and a bot that joins online meetings.
- The curated app catalog (`opentruffle/apps`) has no published index yet, so the App Store is
  empty. Installing from a local directory, a git URL, an OCI image or a remote MCP URL works.

## Architecture

One Node.js process, **core**, holds every module and a single SQLite database. Model engines,
apps and helpers run as rootless Podman containers that only core can reach. A few root helpers
handle what the service user may not do itself (nftables, mDNS, updates, reset), started through
polkit.

```mermaid
flowchart LR
  subgraph clients["Clients"]
    pwa["PWA<br/>(iPhone, desktop)"]
    cli["ot CLI"]
    agents["Coding agents<br/>and OpenAI clients"]
  end

  subgraph box["Strix Halo box"]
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
      rr["ot-llm-rerank :7307<br/>mxbai-rerank (optional)"]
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

The rules that keep this maintainable:

- **Contracts first.** Every API body, event, card, schedule, Dream file and module interface is
  a zod schema or TypeScript interface in [`packages/shared`](packages/shared/src). The Python
  trainer mirrors the Dream contract and a test checks that the two match.
- **One composition root.** Each domain package exports a `create<X>(deps)` factory, its HTTP
  routes and its tools. Only [`packages/server/src/core.ts`](packages/server/src/core.ts) wires
  them together; packages talk to each other only through interfaces in `shared`.
- **A stable prompt prefix.** Each thread kind has a fixed toolset and recall is appended after
  the user message, so llama.cpp's prefix cache survives across turns.
- **Engines are replaceable and fakeable.** Everything that touches the GPU, Podman or systemd
  goes through an interface with a fake for tests.

The full picture (request lifecycle, memory pipeline, Dream state machine, security model) is in
[docs/architecture.md](docs/architecture.md).

## Hardware requirements

|         | Requirement                                                                                                                                                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine | AMD Ryzen AI MAX (Strix Halo, gfx1151), x86_64. The reference is the Ryzen AI Max+ 395.                                                                                                        |
| Memory  | 128 GB unified memory (at least 120 GiB usable). About 74–79 GB is resident in the `standard` profile; the installer raises the GPU's GTT limit to 112 GiB.                                    |
| Storage | 300 GB free for `/var/lib/opentruffle`: models (core model 52 GB, the Dream training checkpoint about 114 GB) plus adapters and backups. 40 GB for `/home` (container images).                 |
| BIOS    | UMA frame buffer at the minimum (512 MB), performance power mode (85 W sustained is the reference). TPM recommended.                                                                           |
| OS      | Ubuntu 26.04 LTS (primary) or Fedora 43/44. Kernel 6.18.4 or newer (or an Ubuntu HWE/OEM kernel listed in [install.md](docs/install.md)), systemd 256 or newer. Ubuntu 24.04 is not supported. |
| Network | Internet for the install (packages, images, models). Afterwards it can run fully air-gapped.                                                                                                   |

For development you need none of this: see the next section.

## Quickstart: laptop development (macOS or Linux, no GPU)

`pnpm dev` runs the whole stack with [`mock-llm`](packages/mock-llm) standing in for the model
engines. Replies are scripted: unmatched messages are echoed back, and the scenarios in
[`packages/mock-llm/scenarios`](packages/mock-llm/scenarios) script tool calls, triage, memory
writes, cards, map labels and Dream lessons.

**Prerequisites:** Node.js 22.12 or newer (`.nvmrc` pins 26.14.0, the production version) and
pnpm 10 (`corepack enable`). Python and uv are needed only for the Dream trainer tests, and
Docker only for the container and deploy tests.

```sh
git clone <your fork or this repository> opentruffle
cd opentruffle
pnpm install
pnpm dev
```

The first run builds the server and its dependencies, then starts three processes:

| Process    | Address                 | What it is                                                 |
| ---------- | ----------------------- | ---------------------------------------------------------- |
| `mock-llm` | `http://127.0.0.1:7301` | Fake llama-server: chat, embeddings, slots, LoRA endpoints |
| `core`     | `http://127.0.0.1:7300` | The real server, with `engines.supervisor = "none"`        |
| `web`      | `http://localhost:5173` | Vite with hot reload; proxies `/api` and `/v1` to core     |

Open <http://localhost:5173>. Onboarding asks for a passphrase (at least 10 characters) and walks
you through the setup. Data lives in `.data/dev/` (git-ignored); delete it to start over. Set
`OT_DEV_SKIP_BUILD=1` to skip the build on later runs, and `OT_DATA_DIR`, `OT_PORT` or
`MOCK_PORT` to move things.

What to expect in dev mode:

- **Self-authored tools** run as local Python processes without isolation (the log warns about
  this). In production they run in the sandbox container.
- **Voice** needs the three sherpa-onnx models. Until they are present, core logs
  `speech models missing` and voice is unavailable. To try it, download the archives listed in
  [`packages/speech/src/models.ts`](packages/speech/src/models.ts) and extract them into
  `.data/dev/models/speech/`.
- **The browser, container apps and Dream training** need Podman (and, for training, the GPU).
  Apps can still run as local processes.

**UI work without the backend:** `pnpm --filter @opentruffle/web dev:mock` starts a fake backend
with seeded data on port 7300; run `pnpm --filter @opentruffle/web dev` next to it.

**A real model on your laptop** (not routinely tested): run `llama-server` with a small
tool-calling GGUF on one port and an embedding model with 1024-dimension output (for example
`harrier-oss-v1-0.6b`) on another. Then write your own config and start core and the web app
yourself, because `pnpm dev` rewrites its config on every run:

```toml
# my-dev.toml
data_dir = "/absolute/path/to/.data/real"
dev = true

[lan]
enabled = false

[engines]
supervisor = "none"
core_url = "http://127.0.0.1:8080"
embed_url = "http://127.0.0.1:8081"
```

```sh
pnpm build
OT_CONFIG=$PWD/my-dev.toml OT_TRUSTED_ORIGINS=http://localhost:5173 node packages/server/dist/main.js
pnpm --filter @opentruffle/web dev   # in a second terminal
```

## Quickstart: install on a Strix Halo box

The installer turns a fresh Ubuntu 26.04 or Fedora 44 install into the appliance. It is
idempotent and resumable. [docs/install.md](docs/install.md) covers every step, option, path and
troubleshooting entry; this is the short version.

1. **BIOS:** set the UMA frame buffer to 512 MB and the power mode to performance. Enable the
   TPM if you have one.
2. **Get a signed release.** No official release has been published yet, so build one from your
   fork. Create a minisign key pair (`minisign -G -W`), store the secret key as the repository
   secret `MINISIGN_SECRET_KEY` and the public key line as the repository variable
   `MINISIGN_PUBLIC_KEY`, then push a tag such as `v0.1.0`. The
   [release workflow](.github/workflows/release.yml) builds the engine, browser, sandbox and
   trainer images, pushes them to your GitHub Container Registry, and publishes a signed tarball
   and an `install.sh` with your key stamped in. GHCR makes newly created packages private, and
   the installer pulls the images without registry credentials, so once the workflow finishes
   make each `ghcr.io/<you>/*` package public (package settings → Change visibility). Otherwise
   the image pulls fail with "unauthorized".
3. **Check the machine** without changing anything:

   ```sh
   curl -fsSLO https://github.com/<you>/opentruffle/releases/latest/download/install.sh
   sudo OT_GITHUB_REPO=<you>/opentruffle bash install.sh preflight
   ```

4. **Install.** The first run sets kernel parameters and exits with code 10. Reboot, then run the
   same command again and it continues where it stopped. It downloads about 55 GB of models, or
   about 170 GB with the Dream checkpoint (`--no-dream` skips it).

   ```sh
   sudo OT_GITHUB_REPO=<you>/opentruffle bash install.sh             # standard profile
   sudo OT_GITHUB_REPO=<you>/opentruffle bash install.sh --dry-run   # see every change first
   ```

5. **Onboard.** The installer finishes with `ot doctor` and prints the onboarding URLs and a QR
   code: `http://127.0.0.1:7300` on the box, or `https://opentruffle.local:7443` on the LAN
   after you trust the local CA. Onboarding sets up your account, connects apps, enables
   Tailscale for HTTPS from anywhere, and installs the PWA.

After the install, `ot status`, `ot doctor` and `sudo install.sh status` show the state of the box.
On a fork, the installer records `OT_GITHUB_REPO` as `[updates] repo` in `opentruffle.toml`, so
both `sudo install.sh update` and the in-app update check follow your fork's releases.
The [user guide](docs/user-guide.md) covers day-to-day use.

## Repository layout

```
packages/
  shared/        Contracts: zod schemas for the API, events, cards, memory, apps, Dream; interfaces; constants
  kernel/        Event bus, SQLite job queue, clock, logger, config loader, settings repo
  db/            SQLite + sqlite-vec, migration runner, 0001_init.sql
  inference/     Chat, embedding and rerank clients; engine supervisor; profiles; model downloader; frontier providers
  mock-llm/      llama-server-compatible mock with YAML scenarios, deterministic embeddings, faults, record mode
  agent/         Threads, nodes, runs, context assembly, compaction, tools, permission gate (pi agent runtime)
  memory/        Chunk index, 4-way retrieval, reflector, entities, sweeper, weekly review
  proactive/     Ingest, triage, Bulletin runs, cards, scheduler, automations, reminders, briefing
  apps/          Manifests, catalog, installer steps, Podman and process runners, MCP clients, OAuth, vault
  connectors/    Built-in apps (Google, IMAP, CalDAV, Slack, Telegram, Discord, Spotify, ...) and web search/fetch
  browser/       agent-browser wrapper, site profiles, noVNC login, browser tools
  sandbox/       Self-authored Python tools and their RPC bridge
  speech/        sherpa-onnx speech-to-text, text-to-speech and VAD in a worker; meetings
  map/           Map items, UMAP projection, clustering, labels, map query
  dream/         Orchestrator state machine, lesson generation, lint, export, eval gate, adapters
  notify/        Web Push (VAPID), Telegram, ntfy, quiet-hours policy
  ambient/       WLED and Home Assistant light states
  server/        Composition root, auth, SSE, static PWA, /v1, /mcp, system routes, updates, backups
  cli/           The `ot` command line
  web/           React 19 PWA (Vite, Tailwind 4, TanStack Router and Query, Motion, sigma.js)
  devworld/      Seeded demo persona (Sam) and the stack launcher for the cross-view E2E suite
python/dream-trainer/  ot_dream: QLoRA self-distillation, likelihood evals, GGUF export (PyTorch, PEFT)
sdk/python/            opentruffle_app: Python SDK for apps
templates/app-python/  App template used by `ot apps create`
skills/sites/          Browser site skills (SKILL.md)
deploy/                install.sh and lib/*.sh, Quadlets, systemd units, nftables, polkit, Containerfiles, engine env files, tests
evals/, scripts/       Eval pack manifest and builder for Dream's likelihood evals
docs/                  User guide, architecture, install, app SDK, agent skills, llms.txt, research notes, design spec
```

## Development

| Command                                                 | What it does                                                                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm dev`                                              | The full stack on mock engines (see above)                                                                                                                                     |
| `pnpm test`                                             | Every package's Vitest suite (sources resolved directly, no build needed)                                                                                                      |
| `pnpm typecheck`                                        | `tsc --noEmit` in every package                                                                                                                                                |
| `pnpm build`                                            | Build every package, including the PWA                                                                                                                                         |
| `pnpm lint` / `pnpm lint:fix`                           | Biome lint and format check / auto-fix                                                                                                                                         |
| `pnpm --filter @opentruffle/server test:int`            | The server integration suite (all modules + mock-llm)                                                                                                                          |
| `pnpm --filter @opentruffle/web test:e2e`               | Playwright suites for the PWA (also `test:e2e:home`, `:map`, `:dream`, `:settings`)                                                                                            |
| `pnpm test:e2e`                                         | Builds, then runs the cross-view Playwright journeys in `tests/e2e` against the real server seeded with the devworld (run `pnpm exec playwright install chromium webkit` once) |
| `pnpm --filter @opentruffle/connectors test:containers` | Connector tests against containerised mail and calendar servers (needs Docker)                                                                                                 |
| `OT_ENGINE_URL=http://127.0.0.1:7301 pnpm test`         | Also runs the inference contract suite against a real llama-server                                                                                                             |
| `cd python/dream-trainer && uv run pytest`              | Dream trainer tests on CPU                                                                                                                                                     |
| `deploy/test/run.sh all`                                | shellcheck, bats in Ubuntu and Fedora containers, `--dry-run` installs, engine-flag checks (needs Docker)                                                                      |

CI (`.github/workflows/ci.yml`) runs lint, typecheck, build and tests on Ubuntu and macOS with
Node 22 and 26. `images.yml` builds the container images and runs the deploy tests;
`release.yml` builds, pins and signs releases.

## Documentation

| Document                                                                          | For                                                                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [docs/user-guide.md](docs/user-guide.md)                                          | Using the assistant day to day: onboarding, Convo, Home, Map, Memory, Dream, apps, privacy                                         |
| [docs/install.md](docs/install.md)                                                | Installing and operating a box: requirements, installer steps, profiles, remote access, air-gap, updates, backups, troubleshooting |
| [docs/architecture.md](docs/architecture.md)                                      | How it works inside: modules, request lifecycle, memory, Dream, security, testing                                                  |
| [docs/app-sdk.md](docs/app-sdk.md)                                                | Building apps: manifest, runtime contract, Python SDK, OAuth, catalog                                                              |
| [docs/agent-skills/](docs/agent-skills/README.md), [docs/llms.txt](docs/llms.txt) | Driving a box from Claude Code, Codex or scripts                                                                                   |
| [Design spec](docs/superpowers/specs/2026-12-08-opentruffle-design.md)            | The source of truth for behaviour, with the decisions and their reasons                                                            |
| [docs/research/](docs/research)                                                   | Background research on engines, models, memory and the feature set                                                                 |

## Contributing

Contributions are welcome, and reports from people with Strix Halo hardware are especially
valuable: `ot doctor` output, benchmark numbers, Dream smoke-test results and install logs.

- **Start from the spec.** [The design spec](docs/superpowers/specs/2026-12-08-opentruffle-design.md)
  is the source of truth for behaviour. Where it and `packages/shared` differ, the shared
  contracts win. Propose contract changes in their own small pull request.
- **Respect package boundaries.** A package may import `shared` and `kernel`, and other packages
  only through the interfaces in `shared`. Only `packages/server/src/core.ts` wires packages
  together. Migrations go in your package's reserved number range (`MIGRATION_RANGES` in
  `packages/shared/src/config.ts`).
- **Test without hardware.** Put anything that needs the GPU, Podman, systemd or the network
  behind an injectable runner and test it with a fake or with `mock-llm`. Use the fake clock for
  anything time-based.
- **Before you open a pull request**, run `pnpm lint`, `pnpm typecheck`, `pnpm build` and
  `pnpm test`, plus `uv run pytest` if you touched the trainer and `deploy/test/run.sh` if you
  touched `deploy/`.
- **Keep the privacy promise.** No telemetry, no new outbound calls that are on by default, and
  everything internet-facing must be disabled in air-gap mode.
- **Pin versions.** Dependencies use exact versions. Engines and container images are pinned per
  release.

## License

[MIT](LICENSE). The models are downloaded at install time and keep their own licenses:
Qwen4-35B-A3B and mxbai-rerank-large-v2 are Apache-2.0, harrier-oss-v1-0.6b is MIT, and the
`max` profile's Qwen3.8-Flash-Next has a separate, non-Apache license. Check each model's card
before you redistribute anything you build with it.
