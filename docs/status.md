# Project status

This document says where opentruffle stands: what has been tested and how, what has never run on
real hardware, what is planned but not built, and the known limits of what exists. Read it before
you rely on the project for anything that matters. [features.md](features.md) lists what the code
does; this page lists how far you can trust it.

## Where the project stands

**Latest release: [`v0.2.0`](https://github.com/cgaspart/opentruffle/releases/tag/v0.2.0), 22 December
2026** (first release: [`v0.1.0`](https://github.com/cgaspart/opentruffle/releases/tag/v0.1.0), 11 December
2026). Every feature the [design spec](design-spec.md) marks for v1 is
implemented and covered by automated tests against fakes. Two facts outweigh everything else on
this page:

- **One Strix Halo box (GMKtec EVO-X3, Omarchy Linux 7.3) has verified the full runtime, Dream smoke stack, and a complete real-data Dream night.**
  Chat, memory, vision, voice, web search, browser, supervised `llama-vulkan:b13146` containers,
  `ot doctor`, `pnpm test:hw`, real Qwen4 LoRA hot-swap (`POST /lora-adapters`), `ot dream doctor`,
  and a full 18-metric real-conversation Dream night (51 lessons, 7 NF4 QLoRA steps on ROCm
  `gfx1151`, batched likelihood evals + 4K chunked `needle_16k_ll`, GGUF export, live `ifeval` &
  `hermes_fc` generation evals, fail-closed promotion gate, and engine recovery) all passed there
  ([benchmarks.md](benchmarks.md#measured)). A clean Ubuntu 26.04 / Fedora 44 bare-metal appliance
  install, nights 2–7 of the 7-night Dream personalization curve, and live air-gap rules are still
  unverified on hardware.
- **The release is signed, but its installer has not run on hardware.** The release tarball
  is signed and pins every container image by digest. The release's `install.sh`
  performs the appliance install, so it is part of what is unverified
  ([install.md](install.md#install)).

Reports from people with the hardware are the most useful contribution the project can get. See
[CONTRIBUTING.md](../CONTRIBUTING.md#reporting-results-from-real-hardware).

## What is tested

| Area | Tested with | Not yet verified on hardware |
| --- | --- | --- |
| Agent, memory, proactive, map, apps, connectors, notify, ambient, server, CLI | Vitest unit and integration tests against in-memory SQLite with sqlite-vec and [`mock-llm`](../packages/mock-llm) | Behaviour with the real Qwen4-35B-A3B: tool-calling quality, latency, and the quality of triage, reflection, Map labels and Dream lessons |
| Inference clients and supervisor | A contract suite that runs against `mock-llm` and real servers (`pnpm test:real`); `llama.cpp` Vulkan `b13810`, Gufo `0.45.0` ROCm + Qwen4 DFlash2 + Dream LoRA hot-swap/per-request `lora`, `Qwen3-Reranker-0.6B` live `/v1/rerank`, prefill/decode benchmarks, and KV memory budget verified on Strix Halo | Restart into 1M-token long-context mode; `max` profile (`Qwen3.8-Flash-Next`) on hardware |
| Dream orchestrator | State-machine tests with `FakeSupervisor` and `FakeTrainer`; lint and gate maths; real `ot dream doctor` smoke test, user wake/checkpoint resume, and a full 18-metric real-conversation night (engine stop → train → GGUF export → live `ifeval`/`hermes_fc` → fail-closed gate → recovery) verified on Strix Halo | Completing nights 2–7 and observing a real promoted adapter across the 7-night experiment |
| Dream trainer (Python) | `uv run pytest` on CPU with a tiny random Qwen4 model plus real ROCm `gfx1151` NF4 QLoRA smoke test and full Night 1 run (7 steps @ 8K tokens, budgeted round-robin teacher pass, all 15 batched likelihood suites + 4K chunked `needle_16k_ll` + personalization, persistent eval caching, GGUF LoRA export) | CUDA trainer image on NVIDIA hardware; multi-night cumulative consolidation runs |
| Speech | sherpa-onnx on CPU (macOS and Linux) with small WAV fixtures | Nothing GPU-bound (it is CPU-only); speed on the box's CPU next to a loaded GPU is unmeasured |
| App, sandbox and browser containers | `pnpm test:containers` under rootless Podman on Linux CI: an app image reached through the MCP relay, the sandbox and browser images, the app template, GreenMail and Radicale | The containers under the installed Quadlets and the air-gap rules |
| Installer and operations | shellcheck, bats, and `install.sh --dry-run` in Ubuntu 26.04 and Fedora 44 containers with stubbed Podman and systemd | A real install: kernel parameters, Quadlets, `ot doctor`, air-gap rules, LAN mDNS and certificate reissue, updates and rollback |
| PWA | Vitest unit tests (they run in Node without a DOM); Playwright suites per view against a fake backend; cross-view journeys against the real server with `mock-llm` (desktop Chromium, WebKit with an iPhone 15 profile) | Install to Home Screen and Web Push on a real iPhone |

Notes on this table:

- **What CI runs** (`.github/workflows/ci.yml`): lint, typecheck, build and `pnpm test` on Ubuntu
  and macOS with Node 22 and 26; the cross-view journeys (`pnpm test:e2e`); the container tier;
  and the Dream trainer's CPU tests. **The PWA's per-view Playwright suites are not in CI.** They
  are run by hand ([development.md](development.md#tests)).
- **The hardware tier (`pnpm test:hw`) passes on Strix Halo (Omarchy).** The engine contract suite
  (10/10), `ot doctor`, baseline perf comparison, LoRA hot-swap (`POST /lora-adapters` on a 51.7 MiB
  `qwen4exp` adapter), and `ot dream doctor` (19m 38s) all passed on a GMKtec EVO-X3. The
  [13 December follow-up](benchmarks.md#measured) also checked chat and embeddings after
  restoration. A manual start with real conversations skipped below the training thresholds.
  The simulator covers consecutive windows, recovery and the promotion gate. The hardware
  experiment still requires three unattended mornings and seven training nights. Bare-metal
  Ubuntu 26.04 and Fedora 44 appliance installs remain awaiting hardware reports.
- **`mock-llm` is a script, not a model.** Tests that pass against it show that the plumbing
  works: the right tool is called with the right arguments when the model asks for it. They say
  nothing about whether a real model asks for the right thing.

## Not built yet

These are planned in the spec's feature inventory (§1) for a later release. None of them exists
in the code.

| Spec | Feature | Planned for |
| --- | --- | --- |
| L17 | Experimental attention masking in Dream training (the teacher's lesson can see the completion; scored tokens cannot copy it) | v2 |
| L22 | "Rebase dreams": replay the stored lesson archive to distil into a newer base model. Every lesson and its teacher context are kept, so the data is there; the pipeline is not. | v1.x |
| A14 | The assistant scaffolding and installing its own apps (self-authored Python tools cover most of this today) | v1.x |
| A23 | iMessage (BlueBubbles bridge) and WhatsApp (Baileys) connectors. Discord exists. | v1.x |
| A26 | Importing app manifests written for Truffle One's SDK (`truffile.yaml`) | v1.x |
| D2 | A Tauri tray app with a global hotkey (the PWA's `+` menu has the same actions) | v1.x |
| O7 | OpenRGB for on-chassis RGB lighting (WLED and Home Assistant lights work) | v1.x |
| H15 | Editing a drafted reply's text inside its approval card (you can reject it with a note, and Ask on the card revises it) | v1.x |
| C7 | Streaming partial transcripts while you dictate (the transcript arrives when you stop) | v1.x |
| D5 | Native iOS Home and Lock Screen widgets (iOS Shortcuts over `/api/shortcuts/*` work) | v2 |
| A21 | A bot that joins online meetings (capture a browser tab instead) | v2 |
| H14 | A unified inbox view with per-chat threads (mail and chats already share one index, search, Map and triage) | v2 |
| H16 | Timed rotation between card sets on Home (curation changes the visible set through the day) | v2 |
| H18 | A first-party X (Twitter) app | v2 |
| H13 | A first-party invoicing and bookkeeping ledger | v2 |

Multiple boxes talking to each other (A25) is out of scope.

## Known limits

Things that exist but are incomplete, unpublished, untested in the way you might expect, or
weaker than a short description suggests. Each was found by reading the code or by a test; none
was found on hardware.

### Releases and installation

- **No app catalog is published.** The App Store in Settings → Apps is empty until a catalog index
  exists. Installing an app from a local folder, a git URL, an OCI image or a remote MCP URL works.
- **The defaults point at this project**: `cgaspart/opentruffle` on GitHub and `ghcr.io/cgaspart`.
  Set `OT_GITHUB_REPO=<owner>/opentruffle` when you install from a fork.
- **Gufo `turbo` (`Qwen4-35B-A3B UD-Q6_K_XL` + DFlash2 + Dream LoRA) is verified on Strix Halo**
  with Gufo `0.45.0` ([benchmarks.md](benchmarks.md#measured)); the `max` profile
  (`Qwen3.8-Flash-Next`) has not been loaded on hardware yet.
- **`install.sh` carries the key it verifies the release with.** A downloaded `install.sh` must
  itself be verified against a key you got somewhere else
  ([install.md](install.md#install)).
- **Updates only move forward on their own.** Going back to an older release takes
  `sudo install.sh update --version <v>`. Two installer commands (`update` and `reset`, for
  example) are not locked against each other, and an update interrupted by a power cut is neither
  resumed nor rolled back at the next boot.
- **The installer changes the kernel command line** (`amd_iommu=off`, `ttm.pages_limit`) after
  the preflight check, without a separate confirmation. `--dry-run` shows it first.
- **A release contains small subsets of third-party evaluation datasets.** Whether every one of
  their licences allows that redistribution has not been checked
  ([THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md#3-evaluation-data-in-a-release)).

### Security and access

[SECURITY.md](../SECURITY.md) has the threat model and how to report a vulnerability.

- **The first person to reach a fresh box owns it.** Setup is open to anyone who can reach the
  box until someone completes it, and the LAN listener (port 7443 on every interface) is on by
  default. The same is true again after a factory reset. Finish onboarding straight after
  installing, or install with `--no-lan`.
- **Sign-in attempts are limited to 10 a minute per client address, with no lockout.** Someone
  on your network with many addresses is slowed only by the cost of the passphrase hash. Use a
  long passphrase and add a passkey.
- **An API key with the `api` scope can approve tool calls.** The CLI depends on this. Treat
  such a key as able to do whatever the assistant can ask to do.
- **Approvals created outside a run do not expire.** An approval card left in the queue can still
  be approved, and will then run, however much later.
- **In a conversation, the assistant can create a schedule without an approval card.** What the
  schedule later tries to write is gated when it fires. What it reads and summarises is not.
- **Air-gap mode leaves the local network reachable** and covers only the service user. Flushing
  the whole nftables ruleset (`systemctl restart nftables` on some systems) removes its rules
  while the unit still reports active; this was read from the unit file and not tried on a box.
  See [privacy.md](privacy.md#air-gap-mode).
- **A reverse proxy in front of port 7300 must overwrite `X-Forwarded-For`, `-Host` and `-Proto`.**
  Core trusts those headers from loopback. Set `server.public_url` as well. The plain-HTTP
  loopback listener has no Host allowlist outside `/mcp`.
- **`ot login` over plain `http://` to another machine sends the passphrase unencrypted.** Use
  the `https://` address.

### Data, backups and restore

- **Backups are not encrypted and live on the same disk as the data.** They protect against a
  bad update or a mistake, not against a dead disk or a stolen one. Copy them elsewhere yourself.
- **Backups do not contain everything.** The nightly backup is the database plus an archive of
  adapters and the vault. Attachments and recordings, browser profiles, app data and
  self-authored tools are not in it.
- **Restore brings back the passphrase and recovery codes from the time of the backup.** If you
  changed the passphrase because it leaked, restoring an older backup makes the old one valid
  again. Devices, API keys and passkeys revoked since the backup stay revoked only when the
  restore runs through core; a restore done on the box with core stopped, and an update rollback,
  put the database back exactly as it was ([install.md](install.md#restore)).
- **Each restore leaves a full copy of the previous database** (`opentruffle.sqlite.pre-restore-*`)
  that is never pruned.
- **Meeting recordings are kept, and the app has no way to delete a meeting, its transcript or
  its recording.**
- **Removing an app or account keeps what it brought in** until you choose Delete data.
- **Nothing on disk is encrypted by opentruffle except the vault.** See
  [privacy.md](privacy.md#where-data-is-stored).

### Memory and Dream

- **"Forget" does not reach Dream.** Deleting a memory removes it from the memory store, the
  indexes and the Map at once. It does not delete the conversation it came from, lessons already
  written from that conversation, the lesson text stored beside each adapter, or what an adapter
  already learned. Resetting to the base model is the only way to remove what an adapter learned.
  Deleting an insight retires it; its text stays in the history.
- **The trust rule has a stated limit.** Content that arrives without you (mail, chat, web pages,
  app results) cannot overwrite what you said. It does not stop the assistant from saving, during
  a conversation with you, something it read in such content.
- **Lesson lint is a filter, not a guarantee.** It rejects verbatim copying and new capitalised
  names and numbers. A paraphrase, a lowercase fact, or text in a script without letter case
  passes.
- **Dream enforces a 10 GiB free-disk pre-check before starting a night or smoke test**, and skips
  cleanly without stopping engines when space is below that floor; however, previously kept adapters
  are still retained until you remove them.
- **The `max` profile cannot serve Dream's adapters** (its base model is `Qwen3.8-Flash-Next`, not
  `Qwen4-35B-A3B`), so adapters are inactive there. The `turbo` profile (`Gufo 0.45.0` + `Qwen4-35B-A3B`)
  now supports Dream LoRA adapters. Long-context jobs larger than one conversation slot still need
  the `standard` or `lean` profile.
- **If the model code for the base checkpoint is not built into the installed transformers
  version**, the trainer runs the code shipped inside the checkpoint directory
  (`OT_DREAM_TRUST_REMOTE_CODE`, default `auto`). It does so in the trainer container, which has
  no network.

### Apps, the browser and payments

- **Payment detection in the box browser is a list of button names.** A button whose name
  contains a word on the list ("buy", "pay", "order", "checkout", "confirm", "book", "submit",
  "transfer" and a dozen more, `PAYMENT_NAME` in `packages/browser/src/tools.ts`) counts as a
  payment and asks for approval. A button with no accessible name, a name not on the list
  ("Continue", "Send", "Yes", "Cancel"), a name in another language, or pressing Enter in a field
  does not. Under Read and write those run without a prompt.
- **Read only does not stop all browser actions.** It blocks buttons, form submits and payments.
  Opening pages, following links, typing and choosing from dropdowns run without asking.
- **The bundled site skills are unofficial and drive real signed-in accounts, some of them
  financial** (Robinhood, Kalshi, Booking.com, Uber, Uber Eats, Erewhon, AMC). They work on a
  best-effort basis, break when the site changes, and automated access may conflict with a
  site's terms of service. Nobody has checked each site's terms. Mercury and eBay have API
  connectors.
- **`network.egress` in an app manifest is not enforced per host.** An app container can reach
  any address ([app-sdk.md](app-sdk.md#1-the-manifest-opentruffleappyaml)).
- **Self-authored tools have outbound network access** unless air-gap mode is on. They cannot
  reach the box's loopback services and never receive credentials.
- **Container apps installed from an OCI tag are updated automatically** by the daily check: a
  newer image is pulled and the app restarted without asking.
- **The app catalog's protection against being served an older index is kept in memory** and is
  forgotten at a restart.
- **A Telegram bot answers anyone who finds it** unless `allowed_chats` is set.
- **Sends are not retried.** Mail and chat services give no way to make a repeated send safe, so
  when a send may or may not have gone out, the connector says so and does not try again.
- **The Python app SDK listens on all interfaces when you run an app by hand.** Set
  `OT_MCP_HOST=127.0.0.1`. Under opentruffle the runners set it for you.
- **GitHub's built-in OAuth App client ID is not registered yet.** GitHub uses OAuth Device Flow
  (`github.com/login/device`); until opentruffle ships its own classic GitHub OAuth App client ID,
  set `OT_GITHUB_OAUTH_CLIENT_ID` or paste the public Client ID of a classic GitHub OAuth App (with
  Device Flow enabled) when connecting GitHub.

### Conversation and background runs

- **A prompt the engine rejects as too long is not recovered automatically.** Compaction works
  from an estimate of the token count. If the estimate is low, the run ends with an error and the
  next one builds the same prompt.
- **The Bulletin digest replays at most 20 batches of events** from other contexts and silently
  skips older ones.
- **A restart does not lose a run, with one caveat.** A run cut off mid-way is retried once, and
  a tool call that had already started is reported to the retry as possibly done. Whether the
  action happened is then for the assistant, and you, to check.

### Voice, meetings and media

- **Video captions and MP4 dictation need `ffmpeg` on the box's `PATH`.** Core decodes MP4/AAC
  audio, which older iOS Safari records, only through `ffmpeg`, and extracts video keyframes and
  soundtracks with it. The appliance installer packages `ffmpeg` (`ffmpeg-free` on Fedora) and
  `ot doctor` checks for it; on desktop installs, install `ffmpeg` via your package manager if
  `ot doctor` warns ([install.md](install.md#troubleshooting)).
- **Meeting notes need a browser that records WebM, Ogg or WAV audio.** Browsers that only record
  MP4 audio (older iOS Safari) cannot take meeting notes.
- **The Map needs WebGL 2.** Without it the view shows a plain fallback.

### Development mode

- **Restoring through core under `pnpm dev`**: core applies a staged restore when it starts
  again, which systemd does on a box. Under `pnpm dev` nothing restarts it, so the restore
  applies at the next start.
- **In development mode, self-authored tools run as local Python processes without isolation**,
  and the app catalog index is accepted without a signature. Do not point a development core at
  data you care about.

## Where the numbers come from

The speed and memory figures in this repository's documents (the hardware requirements,
[install.md](install.md), the [design spec](design-spec.md)) come from benchmarks other people
published for these engines and models, and from arithmetic on model sizes. They are targets, not measurements of this code. The
files under [`docs/research/`](research) are dated design notes that record those sources; they
are not maintained.

The only figures measured on a box running opentruffle are the ones in
[benchmarks.md](benchmarks.md#measured), from a single machine. When someone runs
`ot doctor` and `pnpm test:hw` on real hardware, this page is where the results belong.
