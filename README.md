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
- [Not built yet](#not-built-yet)
- [Known limits](#known-limits)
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

**Pre-release (0.0.0).** Every feature the
[design spec](docs/superpowers/specs/2026-12-08-opentruffle-design.md) marks for v1 is
implemented and covered by tests. That includes the devworld demo generator
([`packages/devworld`](packages/devworld)) and the cross-view end-to-end suite
([`tests/e2e`](tests/e2e), `pnpm test:e2e`). What the spec leaves for later is listed under
[Not built yet](#not-built-yet), and the gaps in what exists under [Known limits](#known-limits).
Before you rely on it, know these two things:

- **Nothing is published yet.** There is no signed release, no published container image and no
  app catalog index. To install on a box today you build a release from your own fork (see the
  [install quickstart](#quickstart-install-on-a-strix-halo-box)).
- **It has not run on Strix Halo hardware.** The project was developed on machines without a
  Strix Halo GPU. Anything that needs the GPU, Podman or systemd sits behind an injectable runner
  and is tested with fakes. The table below shows what is tested and what still needs a real box.

| Area                                                                          | Tested with                                                                                                                                                                         | Not yet verified on hardware                                                                                                                         |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent, memory, proactive, map, apps, connectors, notify, ambient, server, CLI | Vitest unit and integration tests against in-memory SQLite + sqlite-vec and [`mock-llm`](packages/mock-llm)                                                                         | Behaviour with the real Qwen4-35B-A3B: tool-calling quality, latency, and the quality of triage, reflection, Map labels and Dream lessons            |
| Inference clients and supervisor                                              | A contract suite that runs against `mock-llm`; the same suite runs against any real OpenAI-compatible server with `pnpm test:real`                                                  | llama.cpp Vulkan and Gufo/ROCm launch flags, prefill and decode speed, the memory budget, LoRA hot-swap, the restart into 1M-token long-context mode |
| Dream orchestrator                                                            | `FakeSupervisor` and `FakeTrainer` state-machine tests, lint and gate maths                                                                                                         | A full nightly run                                                                                                                                   |
| Dream trainer (Python)                                                        | `uv run pytest` on CPU with a tiny random Qwen-MoE-shaped model: loss golden values, a 3-step train, save and GGUF convert                                                          | QLoRA on gfx1151 with ROCm (bitsandbytes, flash-linear-attention), the 2–6 h time budget                                                             |
| Speech                                                                        | sherpa-onnx on CPU (macOS and Linux) with small WAV fixtures                                                                                                                        | None (it is CPU-only)                                                                                                                                |
| App, sandbox and browser containers                                           | `pnpm test:containers` under rootless Podman on Linux CI: an app image reached through the MCP relay, the sandbox and browser images, the app template, GreenMail and Radicale      | The containers under the installed Quadlets and the air-gap rules                                                                                    |
| Installer and operations                                                      | shellcheck, bats, and `install.sh --dry-run` in Ubuntu 26.04 and Fedora 44 containers                                                                                               | A real install: kernel parameters, Quadlets, `ot doctor`, air-gap rules, LAN mDNS and certificate reissue, updates and rollback                      |
| PWA                                                                           | Vitest component tests, Playwright suites per view against a fake backend, and the cross-view journeys against the real server (desktop Chromium, WebKit with an iPhone 15 profile) | Install to Home Screen and Web Push on a real iPhone                                                                                                 |

`pnpm test:hw` ([`deploy/test/hw.sh`](deploy/test/hw.sh)) is the hardware tier: on an installed
box it runs the engine contract suite, `ot doctor`, a speed comparison against the install-time
baseline, a LoRA hot-swap and the Dream smoke test. It has not been run on a real box yet.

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
- **Streaming replies** over SSE, with thinking summaries and tool calls (each with its app's
  icon) shown collapsed above the answer. Messages sent while a reply is running are either
  **queued** or used to **steer** it. You can interrupt a reply.
- **Approvals** inline, by push notification and from the CLI (`ot approvals`) when a tool wants
  to write. When an app needs setup or a new sign-in, the conversation shows the step inline
  (open the sign-in page, continue setup, reconnect) and the run picks up when it is done.
- **Attachments and vision**: paste images, videos and files. PDF and DOCX files are extracted to
  text, images go to the model's vision projector, and videos are captioned from keyframes and
  their transcript so they can be found by description later.
- **Long-context jobs** (`long_context_job`, `packages/agent/src/long-jobs.ts`,
  `packages/inference/src/long-context.ts`): a question about material too large for a 131K
  conversation slot (a book, a bundle of contracts, months of a thread) runs as a background job.
  Beyond one slot, core restarts the model once with its native 1M-token context for that job and
  posts the answer back into the conversation. **Settings → System** lists the jobs.
- **Full-text search** across conversations with highlighted matches, citations with a Sources
  chip, link previews, quoted replies, and drafts that survive navigation.

### Home feed (`packages/proactive`, `packages/web/src/views/home`)

- A **proactive pipeline**: apps feed context items, a triage pass labels them, and a Bulletin run
  writes cards, notifies you or acts (writes need your approval by default).
- **Typed cards**: text, media, now-playing player, live tracker, table, event, tiles, one-tap
  action, approval, link and mood board. **Live cards** re-poll a tool. Cards expire, and an
  hourly curation pass keeps at most 12.
- **Ask any card**: each card opens its own thread seeded with its context.
- **Built-in automations**: a morning briefing (08:30 by default) from the calendar, web search
  and your **RSS, Atom and JSON feeds** (the built-in "RSS & Atom feeds" app, managed from
  Settings → Schedules → Morning briefing); meeting prep before calendar events, with a
  "Join to take notes" button that starts meeting notes in one tap; a weekly review that also
  proposes automations for repeated manual work; research on each new connection; and reminders.
  You can add your own scheduled prompts with interval, time-of-day, once and cron schedules,
  daily windows, allowed days and script gates.

### Memory (`packages/memory`)

- A **user profile, memories and behavioural insights**, written by a background reflector after
  conversations. Every insight change is recorded with its cause.
- **Four-way retrieval**: FTS5 keyword search, sqlite-vec semantic search, an entity-graph hop and
  a temporal filter, fused with RRF. An optional cross-encoder reranker refines the result, and
  MMR keeps it diverse.
- **Bi-temporal, add-only history**: updates supersede old facts instead of overwriting them, so
  "what did I think in March?" works, and Settings → Memory can show what was true on any date.
- **Trust boundaries**: content from email, chat or the web cannot overwrite what you told it
  yourself.
- A correction sweeper, a weekly review, and full editing in **Settings → Memory**.

### Context map (`packages/map`, `packages/web/src/views/map`)

- Everything it knows (documents, conversations, memories, people, projects, events, images,
  videos and tables) projected with UMAP and clustered into labelled islands with recursive
  k-means. Cluster identities stay stable from one rebuild to the next.
- A sigma.js WebGL canvas with a breadcrumb, a leaf-level constellation of real items (images,
  video posters, spreadsheet-like tables, mood-board collages), an **All time / Now** toggle,
  search, and an **Ask** bar that highlights matches, flies the camera there and answers with
  citations.
- **Create on the Map**: "Start a project" gathers related items into a project from one sentence
  (`project_create`), and "Mood board" builds a board from the saved images that fit a
  description (`moodboard_create`, also a Home card).

### Dream: nightly learning (`packages/dream`, `python/dream-trainer`)

- When you have been idle inside the night window, the system mines **lessons** from the day's
  insight changes, lints them (no copied answers, no facts from the future), and trains a
  **QLoRA adapter** on the core model by self-distillation in a ROCm PyTorch container.
- **Eval-gated promotion**: 15 likelihood evals (from an eval pack the release ships and the
  installer verifies), IFEval and function-calling evals, and three personalization metrics,
  compared by paired bootstrap. A candidate is promoted only if it improves personalization and
  nothing regresses beyond noise.
- **Every adapter is kept.** Roll back to any night or reset to the base model. You can reject
  lessons, or review them before each Dream; a monthly consolidation night trains rejected
  lessons back out. The Dream gallery shows one orb per night, coloured by what it learned, with
  a first-person summary.
- **Insights-only fallback**: if the install-time smoke test (`ot dream doctor`) fails or the eval
  pack is missing, Dream still curates insights but does not update weights, and the UI says why.

### Apps and tools (`packages/apps`, `packages/connectors`, `packages/browser`, `packages/sandbox`)

- **Apps are MCP servers.** Foreground tools use streamable HTTP; background cycles emit JSONL
  context on a schedule. Apps run as rootless Podman containers (512 MiB memory limit, 200 MiB
  image limit) whose MCP port is never published (core relays it), or as local processes. Remote
  MCP servers connect with OAuth discovery, PKCE, client metadata documents (when the box has a
  public URL) and a DCR fallback.
- **The agent can reach every tool** through `tools_find` and `app_call`, without per-thread
  allowlists. That keeps the prompt prefix stable, so llama.cpp's prefix cache stays warm.
- **Per-connection permissions**: Read only (the default), Read and write, or Auto review, where
  a reviewer pass follows your notes. Mutating built-in and app tools require approval during
  proactive or scheduled runs unless explicitly allowed, and payment tools ask for approval even
  under Read and write unless you set an auto-pay limit.
- **Built-in connectors**: Gmail and Google Calendar (with Contacts), IMAP/SMTP, CalDAV/CardDAV,
  Slack, Telegram, Discord, Spotify, Notion and GitHub (remote MCP), Home Assistant, Files and
  Obsidian folders, Alpha Vantage, arXiv, the Internet Archive, RSS & Atom feeds, Mercury
  (business banking, API token) and eBay (search, developer keyset). Web search uses SearXNG by
  default, or Brave or Exa with a key.
- A **local browser** (agent-browser, Chromium, noVNC) with a persistent profile per site,
  isolated from host loopback services (`pasta:--no-map-gw`, `--no-hosts`). You sign in yourself
  through noVNC (launched via CSRF-protected `POST /api/browser/vnc/start` with short-lived,
  profile-bound tokens), and a profile you signed in with may only browse the sites you allowed
  (**Settings → Browser**, stored outside container-writable profile volumes). Bundled site skills
  cover a few flows (Robinhood, Kalshi, Booking.com, Uber, Uber Eats, Erewhon, AMC); they are
  marked **Unofficial**.
- **Self-authored tools**: the assistant can write a Python tool (with your approval) that runs in
  a `--network none` sandbox container (isolated from host loopback via `pasta:--no-map-gw`) and
  reaches only an explicit capability allowlist of tools via `ot.call_tool` through the permission
  gate. **Settings → Tools** lists them with their code and the skills it can read.
- An **app SDK** for Python, an app template, and `ot apps create/validate/deploy`
  ([docs/app-sdk.md](docs/app-sdk.md)). An installed app can be **redeployed in place**
  (`ot apps deploy --update`, or **Update** in Settings → Apps), keeping its accounts, answers,
  secrets, schedules and data. A local folder is uploaded when core runs on another machine.
- An optional **frontier handoff** (`ask_frontier`, Anthropic or OpenAI key). It is off by
  default, asks before each use, and is blocked in air-gap mode.

### Voice and meetings (`packages/speech`)

- Speech-to-text with Parakeet-TDT-0.6B-v3, voice activity detection with TEN-VAD, and
  text-to-speech with Kokoro-82M. All three run on the CPU with sherpa-onnx, so they never compete
  with the LLM for the GPU.
- Dictation in the composer, optional spoken replies, and **meeting notes** from the microphone
  or from a shared browser tab (`getDisplayMedia`), with a live transcript and a summary.

### Clients and APIs (`packages/web`, `packages/server`, `packages/cli`)

- An **installable PWA** for iOS, macOS, Windows and Linux, with Web Push in the Declarative Web
  Push format, a `+` quick menu and onboarding. It updates itself through its service worker,
  separately from box updates.
- **Sign-in** with a passphrase (argon2id), passkeys (WebAuthn) and 10 recovery codes, plus
  scoped API keys (`CREDENTIAL_ROUTE_KEYS` gates credentials, security posture, apps, permissions,
  profiles, Dream, updates, exports, restore, logs and factory reset to browser sessions or
  `admin`-scoped keys).
- An **OpenAI-compatible API**: `/v1/models`, `/v1/chat/completions` and `/v1/embeddings`
  (also at `/if2/v1/*`).
- An **MCP server** at `/mcp` so Claude Code, Codex and other agents can talk to the box
  (`convo_send`, `convo_history`, `memory_search`, `memory_write`, `home_cards`,
  `schedule_create`).
- **iOS Shortcuts** endpoints (`/api/shortcuts/ask`, `/api/shortcuts/summary`).
- The **`ot` CLI**: a conversation REPL and one-shot JSON with stable exit codes, approvals,
  `ot infer` (the model directly, with image input), apps and connections, models, doctor,
  profiles, air-gap, remote access, backups and restore, updates, keys and devices. A new client
  trusts the box's LAN certificate by its SHA-256 fingerprint (`ot login --ca-fingerprint` or
  `--fetch-ca`). [Agent skills](docs/agent-skills/README.md) and [`llms.txt`](docs/llms.txt) are
  included for coding agents; `ot load all` installs them into Claude Code or Codex, and
  **Settings → Coding agents** shows the commands for your box.

### Privacy and operations (`deploy/`, `packages/server`, `packages/notify`, `packages/ambient`)

- **Zero telemetry.** The only call opentruffle itself makes to the project is the daily release
  check, which is off until you turn it on. Apps you install contact only their own services, and
  container images are pulled only when you explicitly install or update an app.
- **Air-gap mode**: nftables drops every packet the `opentruffle` user sends to anything other
  than loopback and private ranges. Containers are included. A verify panel shows the drop
  counters and runs a test connection.
- A **credential vault** sealed with `systemd-creds` (TPM2 when present).
- **Remote access** through `tailscale serve` (Headscale works too), or the LAN at
  `https://opentruffle.local:7443` with a name-constrained local CA. Settings → Remote access
  offers the CA for download with its fingerprint, and core reloads a reissued LAN certificate
  without a restart.
- **Engine profiles**: `standard` (llama.cpp Vulkan, Q6), `lean` (Q4, no reranker), `turbo`
  (Gufo, faster prefill, Dream adapters inactive) and `max` (Gufo with Qwen3.8-Flash-Next,
  Dream off). Switching rolls back if the new engines fail.
- **Signed updates** with automatic rollback ("Check now", background download with a Home card
  and a push, the last outcome in Settings → System and `ot update status`), nightly backups (the
  last 7 are kept), restore from a backup (`ot restore`, through core when it is reachable),
  factory reset, and `ot doctor` (engine health, benchmark, tool-call canary, KV memory check).
- **Device status** in Settings → System and `ot status`: engines, free disk space, and how long
  finished tasks took (p50, p90 and p99 per trigger over the last 7 days).
- **Your data, your call**: removing an app or account keeps what it brought in until you choose
  **Delete data** (`ot apps forget`, `ot connections forget`).
- Notifications by Web Push, a Telegram bot or ntfy, with quiet hours. **Ambient light** (WLED or
  a Home Assistant light) shows whether the assistant is idle, thinking, needs attention or is
  dreaming.

## Not built yet

These are planned in the spec's feature inventory (§1) for a later release, and none of them
exists in the code:

| Spec | Feature                                                                                                                                                                        | Planned for |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------- |
| L17  | Experimental attention masking in Dream training (the teacher's lesson can see the completion; scored tokens cannot copy it)                                                   | v2          |
| L22  | "Rebase dreams": replay the stored lesson archive to distil into a newer base model. Every lesson and its teacher context are kept, so the data is there; the pipeline is not. | v1.x        |
| A14  | The assistant scaffolding and installing its own apps (self-authored Python tools cover most of this today)                                                                    | v1.x        |
| A23  | iMessage (BlueBubbles bridge) and WhatsApp (Baileys) connectors. Discord exists.                                                                                               | v1.x        |
| A26  | Importing Truffle app manifests (`truffile.yaml`)                                                                                                                              | v1.x        |
| D2   | A Tauri tray app with a global hotkey (the PWA's `+` menu has the same actions)                                                                                                | v1.x        |
| O7   | OpenRGB for on-chassis RGB lighting (WLED and Home Assistant lights work)                                                                                                      | v1.x        |
| H15  | Editing a drafted reply's text inside its approval card (you can reject it with a note, and Ask on the card revises it)                                                        | v1.x        |
| C7   | Streaming partial transcripts while you dictate (the transcript arrives when you stop)                                                                                         | v1.x        |
| D5   | Native iOS Home and Lock Screen widgets (iOS Shortcuts over `/api/shortcuts/*` work)                                                                                           | v2          |
| A21  | A bot that joins online meetings (capture a browser tab instead)                                                                                                               | v2          |
| H14  | A unified inbox view with per-chat threads (mail and chats already share one index, search, Map and triage)                                                                    | v2          |
| H16  | Timed rotation between card sets on Home (curation changes the visible set through the day)                                                                                    | v2          |
| H18  | A first-party X (Twitter) app                                                                                                                                                  | v2          |
| H13  | A first-party invoicing and bookkeeping ledger                                                                                                                                 | v2          |

Multiple boxes talking to each other (A25) is out of scope.

## Known limits

Things that exist but are incomplete, unpublished or untested in the way you might expect:

- **No release, images or app catalog are published.** The App Store in Settings → Apps is empty
  until a catalog index exists. Installing from a local folder, a git URL, an OCI image or a
  remote MCP URL works.
- **Nothing has run on Strix Halo hardware** (see [Project status](#project-status)), so the model
  quality, speed, memory budget, Dream training on ROCm and the 1M-token long-context mode are
  unverified.
- **The `turbo` and `max` profiles run Gufo**, which cannot serve LoRA adapters, so Dream's
  adapters are inactive there. Long-context jobs larger than one conversation slot also need the
  `standard` or `lean` profile.
- **Video captions and MP4 dictation need `ffmpeg` on the box's `PATH`.** Core decodes MP4/AAC
  audio, which older iOS Safari records for dictation and voice input, only through `ffmpeg`, and
  extracts video keyframes and soundtracks with it. The installer does not install it; add it
  yourself (see the [install troubleshooting](docs/install.md#troubleshooting)).
- **Meeting notes need a browser that records WebM, Ogg or WAV audio.** Browsers that only record
  MP4 audio (older iOS Safari) cannot take meeting notes. Dictation and voice input from those
  browsers need `ffmpeg` on the box, like video captions.
- **Commerce and finance services without a public API** (Uber, Robinhood, Kalshi and the like)
  work only through the unofficial site skills in the box browser, on a best-effort basis, and
  break when the site changes. Mercury and eBay have API connectors.
- **Restoring through core in development**: core applies a staged restore when it starts again,
  which systemd does on a box. Under `pnpm dev` nothing restarts it, so the restore applies at the
  next start.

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

**Prerequisites:** Node.js 22.18 or newer (`.nvmrc` pins 26.14.0, the production version) and
pnpm 10 (`corepack enable`). `pnpm dev` itself runs on 22.12, but the devworld stack (which
`pnpm test:e2e` starts) and the PWA's fake backend are TypeScript files that Node runs directly,
which needs 22.18. Python 3.14 with uv is needed only for the Dream trainer tests, and Docker or Podman only
for the container and deploy tests.

```sh
git clone <your fork or this repository> opentruffle
cd opentruffle
pnpm install
```

There are three ways to run it, depending on what you want to see.

### `pnpm dev`: the whole stack on mock engines, empty

```sh
pnpm dev
```

The first run builds the server, `mock-llm` and their workspace dependencies,
then starts three processes and prefixes their logs with `[mock-llm]`, `[core]` and `[web]`:

| Process    | Address                 | What it is                                                 |
| ---------- | ----------------------- | ---------------------------------------------------------- |
| `mock-llm` | `http://127.0.0.1:7301` | Fake llama-server: chat, embeddings, slots, LoRA endpoints |
| `core`     | `http://127.0.0.1:7300` | The real server, with `engines.supervisor = "none"`        |
| `web`      | `http://localhost:5173` | Vite with hot reload; proxies `/api` and `/v1` to core     |

Open the address Vite prints (<http://localhost:5173>, or the next free port if 5173 is taken).
The box starts empty: onboarding asks for a passphrase (at least 10 characters) and walks you
through the setup. Replies come from [`mock-llm`](packages/mock-llm): the scenarios in
[`packages/mock-llm/scenarios`](packages/mock-llm/scenarios) script tool calls, triage, memory
writes, cards, map labels and Dream lessons, and any other message is echoed back.

Data lives in `.data/dev/` (git-ignored); delete it to start over. `pnpm dev` rewrites
`.data/dev/opentruffle.toml` on every run. Set `OT_DEV_SKIP_BUILD=1` to skip the build on later
runs, `OT_DATA_DIR`, `OT_PORT` or `MOCK_PORT` to move things, and `OT_LOG_LEVEL` for more or less
logging. Ctrl-C stops all three; if one exits, the others are stopped too.

What to expect in dev mode:

- **Self-authored tools** run as local Python processes without isolation (the log warns about
  this). In production they run in the sandbox container.
- **Voice** needs the three sherpa-onnx models. Until they are present, core logs
  `speech models missing` and voice is unavailable. To try it, download the archives listed in
  [`packages/speech/src/models.ts`](packages/speech/src/models.ts) and extract them into
  `.data/dev/models/speech/`.
- **The browser, container apps and Dream training** need Podman (and, for training, the GPU).
  Apps can still run as local processes.
- **Tailscale, air-gap, updates and factory reset** need systemd, Tailscale and the root
  helpers of an installed box, so on a laptop those switches fail or do nothing.

### The devworld demo: a seeded box

`pnpm dev` does not seed any data. For a box that looks lived in, run the devworld stack, the
same one the end-to-end suite uses:

```sh
pnpm build                                   # the stack serves the built PWA
pnpm --filter @opentruffle/devworld stack    # = node packages/devworld/e2e/stack.ts
```

It generates a fictional persona, **Maya Lindqvist** (a product designer in Brooklyn whose
assistant is called Juniper), from a fixed seed: 90 days of mail, Slack, calendar events, images
and documents, memories and a profile, side chats, evening conversations with corrections, two
past Dream nights, and Home cards (a morning briefing, the coffee order with "Order it", dinner
at The Donna, a countertop delivery tracker, a watchlist table, training tiles and a kitchen
mood board). Seeding takes about 20 seconds; then it prints `ready: http://127.0.0.1:7480`.

Open <http://127.0.0.1:7480> and sign in with the passphrase **`devworld e2e passphrase`**. The
stack runs the real server with every package composed, against `mock-llm` loaded with the
persona's scripted answers. Only what needs hardware or the outside world is faked: the engine
supervisor, the Dream trainer (it always promotes), speech, the sandbox (self-authored tools
fail), Podman, systemd and Tailscale. It has no outside network: web search, link previews,
the catalog and update checks fail as they would offline.

- To work on the UI with hot reload against the seeded box, start Vite next to it:
  `OT_API_URL=http://127.0.0.1:7480 pnpm --filter @opentruffle/web dev`, then open the Vite
  address.
- To see onboarding on top of the seeded world, reset the box to its never-set-up copy:
  `curl -X POST -d '{"box":"fresh"}' http://127.0.0.1:7481/reset` (`{"box":"ready"}` goes back).
- The box lives in a temporary directory that is deleted when the stack stops (Ctrl-C). Set
  `E2E_DATA_DIR` to keep it somewhere else; the stack seeds it again on every start. `E2E_PORT`
  (7480), `E2E_CONTROL_PORT` (7481), `E2E_DAYS` (90) and `E2E_SEED` (1) change the rest, and
  `E2E_LOG_LEVEL` how much of the core log reaches the terminal (all of it is in `core.log` in
  the data directory).

### UI work without the backend

`pnpm --filter @opentruffle/web dev:mock` starts a fake backend with its own seeded data on port
7300 (`MOCK_PORT` moves it); run `pnpm --filter @opentruffle/web dev` next to it. The PWA's
per-view Playwright suites run against this fake.

### A real model on your laptop

Not routinely tested. Run `llama-server` with a small tool-calling GGUF on one port and an
embedding model with 1024-dimension output (for example `harrier-oss-v1-0.6b`) on another. Then
write your own config and start core and the web app yourself, because `pnpm dev` rewrites its
config on every run:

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

`OT_ENGINE_URL=http://127.0.0.1:8080 pnpm test:real` checks such a server against the same
engine contract suite `mock-llm` passes.

## Quickstart: install on a Strix Halo box

The installer turns a fresh Ubuntu 26.04 or Fedora 44 install into the appliance. It is
idempotent and resumable. [docs/install.md](docs/install.md) covers every step, option, path and
troubleshooting entry; this is the short version.

1. **BIOS:** set the UMA frame buffer to 512 MB and the power mode to performance. Enable the
   TPM if you have one.
2. **Get a signed release.** No official release has been published yet, so build one from your
   fork. Create a minisign key pair (`minisign -G -W`). Store the secret key as the repository
   secret `MINISIGN_SECRET_KEY`, a Hugging Face read token from an account that accepted the
   FLORES+ terms as the secret `HF_TOKEN` (the release builds Dream's eval pack with it), and the
   public key line as the repository variable `MINISIGN_PUBLIC_KEY`. Then push a tag such as
   `v0.1.0`. The [release workflow](.github/workflows/release.yml) builds the engine, browser,
   sandbox and trainer images, pushes them to your GitHub Container Registry, and publishes a
   signed tarball and an `install.sh` with your key stamped in. GHCR makes newly created packages
   private, and the installer pulls the images without registry credentials, so once the
   workflow finishes make each `ghcr.io/<you>/*` package public (package settings → Change
   visibility). Otherwise the image pulls fail with "unauthorized".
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
   after you trust the local CA (`ot status` on the box prints its fingerprint). Onboarding sets
   up your account, connects apps, enables Tailscale for HTTPS from anywhere, and installs the
   PWA.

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
  inference/     Chat, embedding and rerank clients; engine supervisor; profiles; long-context mode; model downloader; frontier providers
  mock-llm/      llama-server-compatible mock with YAML scenarios, deterministic embeddings, faults, record mode
  agent/         Threads, nodes, runs, context assembly, compaction, tools, permission gate, long jobs (pi agent runtime)
  memory/        Chunk index, 4-way retrieval, reflector, entities, sweeper, weekly review, image and video captions
  proactive/     Ingest, triage, Bulletin runs, cards, scheduler, automations, reminders, briefing, feeds
  apps/          Manifests, catalog, installer steps, redeploy, Podman and process runners, MCP clients, OAuth, vault
  connectors/    Built-in apps (Google, IMAP, CalDAV, Slack, Telegram, Discord, Spotify, feeds, ...) and web search/fetch
  browser/       agent-browser wrapper, site profiles and grants, noVNC login, browser tools
  sandbox/       Self-authored Python tools and their RPC bridge
  speech/        sherpa-onnx speech-to-text, text-to-speech and VAD in a worker; meetings
  map/           Map items, UMAP projection, clustering, labels, map query, projects and mood boards
  dream/         Orchestrator state machine, lesson generation, lint, export, eval pack, eval gate, adapters
  notify/        Web Push (VAPID), Telegram, ntfy, quiet-hours policy
  ambient/       WLED and Home Assistant light states
  server/        Composition root, auth, SSE, static PWA, /v1, /mcp, LAN TLS, control socket, system routes, updates, backups, restore
  cli/           The `ot` command line
  web/           React 19 PWA (Vite, Tailwind 4, TanStack Router and Query, Motion, sigma.js)
  devworld/      Seeded demo persona (Maya Lindqvist) and the stack the cross-view E2E suite runs against
tests/e2e/             Cross-view Playwright journeys (pnpm test:e2e)
python/dream-trainer/  ot_dream: QLoRA self-distillation, likelihood evals, GGUF export (PyTorch, PEFT)
sdk/python/            opentruffle_app: Python SDK for apps
templates/app-python/  App template used by `ot apps create`
skills/sites/          Browser site skills (SKILL.md)
deploy/                install.sh and lib/*.sh, Quadlets, systemd units, nftables, polkit, Containerfiles, engine env files, tests
evals/, scripts/       Eval pack manifest and builder for Dream's likelihood evals
docs/                  User guide, architecture, install, app SDK, agent skills, llms.txt, research notes, design spec
```

## Development

| Command                                              | What it does                                                                                                                                             |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                           | The full stack on mock engines, empty (see above)                                                                                                        |
| `pnpm --filter @opentruffle/devworld stack`          | The real server seeded with the devworld, serving the built PWA on port 7480 (after `pnpm build`)                                                        |
| `pnpm test`                                          | Every package's Vitest suite, integration suites included (sources resolved directly, no build needed)                                                   |
| `pnpm test:int`                                      | Only the integration suites (server, proactive, sandbox and messaging connectors, composed with `mock-llm`)                                              |
| `pnpm typecheck`                                     | `tsc --noEmit` in every package                                                                                                                          |
| `pnpm build`                                         | Build every package, including the PWA                                                                                                                   |
| `pnpm lint` / `pnpm lint:fix`                        | Biome lint and format check / auto-fix                                                                                                                   |
| `pnpm --filter @opentruffle/web test:e2e`            | Playwright suites for the PWA against its fake backend (also `test:e2e:home`, `:map`, `:dream`, `:settings`)                                             |
| `pnpm test:e2e`                                      | Builds, then runs the cross-view Playwright journeys in `tests/e2e` against the devworld stack (run `pnpm exec playwright install chromium webkit` once) |
| `pnpm test:containers`                               | The container tier: Podman runner, sandbox, browser, app template, GreenMail and Radicale (needs rootless Podman and Docker)                             |
| `OT_ENGINE_URL=http://127.0.0.1:8080 pnpm test:real` | The inference contract suite against a real OpenAI-compatible server (add `OT_EMBED_URL` for embeddings)                                                 |
| `pnpm test:hw`                                       | The hardware tier on an installed Strix Halo box ([install.md](docs/install.md#for-developers))                                                          |
| `cd python/dream-trainer && uv run pytest`           | Dream trainer tests on CPU                                                                                                                               |
| `deploy/test/run.sh all`                             | shellcheck, bats in Ubuntu and Fedora containers, `--dry-run` installs, engine-flag checks (needs Docker)                                                |

CI (`.github/workflows/ci.yml`) runs lint, typecheck, build and `pnpm test` on Ubuntu and macOS
with Node 22 and 26, the end-to-end journeys (Chromium and WebKit on Ubuntu, WebKit on macOS),
the container tier under rootless Podman and the Dream trainer's CPU tests. `images.yml` builds
the container images and runs the deploy tests; `release.yml` builds, pins and signs releases.

## Documentation

| Document                                                                          | For                                                                                                                                |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| [docs/user-guide.md](docs/user-guide.md)                                          | Using the assistant day to day: onboarding, Convo, Home, Map, Memory, Dream, apps, privacy                                         |
| [docs/install.md](docs/install.md)                                                | Installing and operating a box: requirements, installer steps, profiles, remote access, air-gap, updates, backups, troubleshooting |
| [docs/architecture.md](docs/architecture.md)                                      | How it works inside: modules, request lifecycle, memory, Dream, security, testing                                                  |
| [docs/app-sdk.md](docs/app-sdk.md)                                                | Building apps: manifest, runtime contract, Python SDK, OAuth, catalog                                                              |
| [docs/agent-skills/](docs/agent-skills/README.md), [docs/llms.txt](docs/llms.txt) | Driving a box from Claude Code, Codex or scripts                                                                                   |
| [Design spec](docs/superpowers/specs/2026-12-08-opentruffle-design.md)            | The source of truth for behaviour, with the decisions and their reasons                                                            |
| [docs/contracts-changelog.md](docs/contracts-changelog.md)                        | Changes to the shared contracts since the first waves                                                                              |
| [docs/research/](docs/research)                                                   | Background research on engines, models, memory and the feature set                                                                 |

## Contributing

Contributions are welcome, and reports from people with Strix Halo hardware are especially
valuable: `ot doctor` output, `pnpm test:hw` results, benchmark numbers, Dream smoke-test results
and install logs.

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
  `pnpm test`, plus `pnpm test:e2e` if you touched a user journey, `uv run pytest` if you touched
  the trainer and `deploy/test/run.sh` if you touched `deploy/`.
- **Keep the privacy promise.** No telemetry, no new outbound calls that are on by default, and
  everything internet-facing must be disabled in air-gap mode.
- **Pin versions.** Dependencies use exact versions. Engines and container images are pinned per
  release.

## License

[MIT](LICENSE). The models are downloaded at install time and keep their own licenses:
Qwen4-35B-A3B and mxbai-rerank-large-v2 are Apache-2.0, harrier-oss-v1-0.6b is MIT, and the
`max` profile's Qwen3.8-Flash-Next has a separate, non-Apache license. Check each model's card
before you redistribute anything you build with it.
