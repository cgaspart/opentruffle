<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="">
</p>

<h1 align="center">opentruffle</h1>

<p align="center">
  <strong>A private, always-on personal AI that runs on one machine you own.</strong>
</p>

<p align="center">
  <a href="#try-it-on-a-laptop">Try the demo</a> ·
  <a href="docs/features.md">Features</a> ·
  <a href="docs/status.md">Status</a> ·
  <a href="docs/install.md">Install</a> ·
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/privacy.md">Privacy</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/home-dark.webp">
  <img src="docs/screenshots/home-light.webp" alt="The Home feed: cards the assistant wrote on its own, with a morning briefing, a dinner reservation, a one-tap coffee order, a delivery tracker and a watchlist.">
</picture>

opentruffle is an open-source (AGPL-3.0) stack for a personal AI appliance. It gives you a local
assistant with long-term memory, a Home feed it fills on its own, a map of everything it knows,
apps and tools over MCP, voice, and nightly on-device training ("Dream") that fine-tunes the
model on what it learned that day. It targets AMD Ryzen AI Max+ 395 (Strix Halo) machines with
128 GB of unified memory. You use it from your phone and desktop as an installable web app, over
your own Tailscale network or the LAN.

> [!WARNING]
> **Pre-release, and it has never run on the hardware it targets.** Every feature is built and
> covered by automated tests, but those tests run against a scripted fake model and fake
> hardware. Nothing has been verified on a Strix Halo machine or with the real model, and no
> release has been published. You can run all of it on a laptop today, with the fake model
> ([below](#try-it-on-a-laptop)). [docs/status.md](docs/status.md) says exactly what is tested,
> what is not built and where it falls short. If you own the hardware, a
> [hardware report](CONTRIBUTING.md#reporting-results-from-real-hardware) is the most useful
> thing you can contribute.

opentruffle is an independent project: an open alternative to Deepshard's Truffle One, designed
from what Deepshard has published about that product. Nothing here was measured against it. See
the [trademark note](#license-and-trademarks).

## A look around

<table>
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
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/map-dark.webp">
        <img src="docs/screenshots/map-light.webp" alt="The context map: mail, documents, chats and images clustered into labelled islands such as Lisbon Trip and Kitchen Renovation.">
      </picture>
      <p><strong>Map.</strong> Everything it knows, clustered into labelled islands you can zoom
      into, search, and ask questions of.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dream-dark.webp">
        <img src="docs/screenshots/dream-light.webp" alt="The Dream view: one orb per night of training, with the active night marked and a note on what was learned.">
      </picture>
      <p><strong>Dream.</strong> Each night it turns the day's corrections into lessons and
      trains an adapter. A night is kept only if it passes the evaluation gate, and you can roll
      back to any earlier one.</p>
    </td>
    <td width="50%" valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/memory-dark.webp">
        <img src="docs/screenshots/memory-light.webp" alt="Settings, Memory: a list of what the assistant remembers, each entry with its source, tags, date, and Edit and Forget buttons.">
      </picture>
      <p><strong>Memory.</strong> What it knows about you is a list you can read, search, edit
      and forget. Edits keep the earlier version as history.</p>
    </td>
  </tr>
</table>

It is built phone-first:

<p align="center">
  <img src="docs/screenshots/phone-home.webp" width="24%" alt="Home on a phone, dark theme.">
  <img src="docs/screenshots/phone-convo.webp" width="24%" alt="A conversation on a phone, dark theme.">
  <img src="docs/screenshots/phone-map.webp" width="24%" alt="The context map on a phone, dark theme.">
  <img src="docs/screenshots/phone-dream.webp" width="24%" alt="The Dream view on a phone, dark theme.">
</p>

The screenshots are from the demo box described below: a fictional person's data and a scripted
model, not a real model's output.

## What it does

- **Conversation.** One Main thread with lossless compaction (old turns are summarised and can be
  expanded back), side chats, streaming replies, attachments and vision, full-text search, and
  long-context jobs for material too big for one context.
- **Home feed.** Connected apps feed a proactive pipeline that writes cards: briefings, live
  trackers, tables, events, one-tap actions and approvals. Scheduled prompts and built-in
  automations (morning briefing, meeting prep, weekly review) run on their own.
- **Memory.** A profile, memories and behavioural insights written by a background reflector,
  retrieved by keyword, vector, entity graph and time, with history kept for every change.
  Content that arrives from mail, chat or the web cannot overwrite what you said yourself.
- **Context map.** Documents, conversations, people, projects, images and tables projected and
  clustered into a zoomable map with stable, labelled clusters.
- **Dream.** Nightly QLoRA training on the day's lessons in a container with no network, with
  evaluation-gated promotion and rollback.
- **Apps and tools.** Apps are MCP servers in rootless Podman containers. Built-in connectors
  cover mail (IMAP, Gmail), calendar and contacts (CalDAV, Google), feeds, files, chat services
  and more. There is a Python SDK and a template for writing your own, a browser the assistant
  can drive, and a sandbox for tools it writes itself.
- **Permissions.** A new box starts **read-only**: the assistant can look, not act. You raise
  that per connection. Payments, installs and anything done in a run nobody is watching wait for
  your approval.
- **Voice and meetings.** Speech to text and text to speech on the CPU, and meeting notes from a
  recording.
- **Clients and APIs.** An installable PWA with Web Push, the `ot` command line client, an
  OpenAI-compatible API at `/v1`, and an MCP server at `/mcp` so coding agents can use the box.

The full inventory, with the path of the code behind each item, is in
[docs/features.md](docs/features.md).

## Try it on a laptop

You need no GPU and no model. The demo runs the real server, with every package wired together,
against a scripted fake model, on macOS or Linux. It needs Node.js 22.18 or newer and pnpm 10.

```sh
git clone https://github.com/cgaspart/opentruffle.git
cd opentruffle
corepack enable
pnpm install
pnpm build
pnpm --filter @opentruffle/devworld stack
```

After about 30 seconds it prints `ready: http://127.0.0.1:7480`. Open that address and sign in
with the passphrase **`devworld e2e passphrase`**.

The box is seeded with a fictional persona, Maya Lindqvist, a product designer in Brooklyn whose
assistant is called Juniper: 90 days of mail, chat, calendar events, images and documents,
memories, side chats, two past Dream nights and a set of Home cards. Things to try:

- On **Home**, tap **Order it** on the coffee card. It is a payment, so it waits for approval.
- In **Convo**, ask `What was the restaurant Sam recommended?`, then `Yes, book it`, then
  `Please uninstall the old weather app`.
- On the **Map**, ask `Which restaurant did Sam recommend?`
- In **Dream**, open the older night and roll back to it.
- In **Settings → Memory**, edit a memory and turn on History.

The answers to those are scripted, and any other message is echoed back: this shows that the
plumbing works, not how good a real model is. Hardware and the outside world are faked too (the
engine supervisor, the trainer, speech, Podman, systemd, Tailscale, the network). The box lives
in a temporary directory that is removed when you stop the stack.

`pnpm dev` starts an empty box with hot reload instead.
[docs/development.md](docs/development.md) covers both, plus working on the PWA against a fake
backend, pointing it at a real `llama-server`, and every test tier.

## Project status

- **Built and tested without hardware.** About 2,800 unit and integration tests, Playwright
  suites for each view, and end-to-end journeys against the real server run on macOS and Linux.
  The installer is tested in Ubuntu 26.04 and Fedora 44 containers with stubbed Podman and
  systemd.
- **Not verified on a Strix Halo machine.** The real model's quality and speed, the memory
  budget, a real install, a real Dream night and the air-gap firewall rules on a real box are all
  untested. Every speed and memory figure in this repository was published by someone else. They
  are targets, not measurements of this code.
- **Nothing is published.** There is no signed release, container image or app catalog. The
  release pipeline has never completed, and two engine version pins need work before it can.

[docs/status.md](docs/status.md) has the full table, the features that are planned but not
built, and the known limits. Read it before you rely on opentruffle for anything that matters.

## Running it for real

|         | Requirement                                                                                                                                           |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Machine | AMD Ryzen AI MAX (Strix Halo, gfx1151), x86_64. The reference is the Ryzen AI Max+ 395.                                                               |
| Memory  | 128 GB unified memory (at least 120 GiB usable).                                                                                                      |
| Storage | 300 GB free for models, adapters and backups, plus 40 GB for container images.                                                                        |
| OS      | Ubuntu 26.04 LTS (primary) or Fedora 43/44, kernel 6.18.4 or newer, systemd 256 or newer.                                                             |
| Network | Internet for the install (packages, images, about 55 GB of models, or about 170 GB with the Dream checkpoint). Afterwards it can run in air-gap mode. |

The installer turns a fresh Ubuntu or Fedora install into the appliance: it sets kernel
parameters, installs the engines and containers as systemd units, downloads the models and ends
with a health check. Because no release is published, installing today means building a signed
release from your own fork first. [docs/install.md](docs/install.md) walks through that, and
covers profiles, remote access, air-gap mode, updates, backups and troubleshooting.

Two things to know before you install:

- **Finish the first-run setup straight away.** Until a passphrase is set, anyone who can reach
  the box on your network can claim it, and the LAN listener is on by default.
- **Only run an `install.sh` you built or trust.** It runs as root and carries the key it
  verifies the release with, so verify the script itself first, as the install guide shows.

## How it works

One Node.js process, **core**, holds every module and a single SQLite database. Model engines,
apps and helpers run as rootless Podman containers that only core can reach. A few root helpers,
started through polkit, do what the service user may not (firewall rules, mDNS, updates, reset).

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

- **Contracts first.** Every API body, event, card, schedule and module interface is a zod schema
  or TypeScript interface in [`packages/shared`](packages/shared/src).
- **One composition root.** Each package exports a `create<X>(deps)` factory; only
  [`packages/server/src/core.ts`](packages/server/src/core.ts) wires them together.
- **Everything that touches hardware is replaceable.** The GPU, Podman and systemd sit behind
  interfaces with fakes, which is how the whole system runs and is tested on a laptop.

[docs/architecture.md](docs/architecture.md) follows a message from the browser to an answer,
and covers the memory pipeline, the Dream state machine and the security model.

## Privacy

- **No telemetry.** No analytics, usage statistics or crash reports are sent to this project or
  to anyone else.
- **Models run on the box.** Conversations, memory, embeddings, speech and Dream training are
  computed locally. A prompt reaches a hosted model only through the frontier handoff, which is
  off by default.
- **A fresh install is not silent, though.** Before you connect any account, the assistant can
  search the web and fetch pages, the morning briefing runs daily, links you type are fetched for
  a preview, and opening the app catalog asks GitHub for its index.
- **Air-gap mode** drops everything the service sends to the internet, including DNS. The local
  network stays reachable.

[docs/privacy.md](docs/privacy.md) lists every outbound connection the software can make, what
starts it, whether it is on by default and whether air-gap mode stops it.

## Documentation

| Document                                     | What it covers                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [docs/features.md](docs/features.md)         | What the code does, area by area, with the path of the code that does it                   |
| [docs/status.md](docs/status.md)             | What is tested and how, what is not built, and the known limits                            |
| [docs/development.md](docs/development.md)   | Running it on a laptop, the repository layout, every command and test tier                 |
| [docs/install.md](docs/install.md)           | Installing and operating a box: profiles, remote access, air-gap, updates, backups         |
| [docs/user-guide.md](docs/user-guide.md)     | Using it day to day, view by view                                                          |
| [docs/architecture.md](docs/architecture.md) | How it works inside                                                                        |
| [docs/privacy.md](docs/privacy.md)           | What leaves the box and when, and where data is stored                                     |
| [docs/app-sdk.md](docs/app-sdk.md)           | Writing an app: the manifest, the runtime contract, the Python SDK                         |
| [docs/design-spec.md](docs/design-spec.md)   | The design the project was built from. Where it differs from the code, the code is right.  |
| [docs/research/](docs/research)              | Dated design notes on engines, models and memory. Not maintained; all figures are others'. |

## Contributing

Contributions are welcome. Reports from people with Strix Halo hardware are worth the most:
`ot doctor` output, benchmark numbers, install logs and Dream smoke-test results.
[CONTRIBUTING.md](CONTRIBUTING.md) has the setup, the checks to run before a pull request, the
package boundary rules and how to test without the hardware. Participation is covered by the
[code of conduct](CODE_OF_CONDUCT.md).

To report a vulnerability, follow [SECURITY.md](SECURITY.md). Please do not open a public issue
for one.

## License and trademarks

[GNU Affero General Public License v3.0 (`AGPL-3.0-only`)](LICENSE). Commercial licensing is
available for organizations that want to use or modify opentruffle without the copyleft
obligations of the AGPL; contact the repository owner. What a release redistributes and what a
box downloads from third parties is listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md);
each item keeps its own license. In particular, models are downloaded at install time and are not
covered by this license: check each model's card before you redistribute anything you build with
it.

opentruffle is an independent project. It is not affiliated with, endorsed by or sponsored by
Deepshard. "Truffle", "Symphony", "Radiance" and "Conductor" are Deepshard's trademarks; this
repository uses them only to refer to Deepshard's products. The software carries none of
Deepshard's branding, and you name the assistant yourself during onboarding.
