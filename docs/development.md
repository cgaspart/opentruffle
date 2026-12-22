# Development

This document is for people who work on the code. It covers what to install, the four ways to run
opentruffle on a laptop without the target hardware, the layout of the repository, every command,
the test tiers and their environment variables, and what CI runs. The rules for pull requests
(which checks a change needs, package boundaries, how to report hardware results) are in
[CONTRIBUTING.md](../CONTRIBUTING.md) and are not repeated here.

You need no Strix Halo machine, no GPU and no model for any of this. To install on a real box, see
[install.md](install.md).

## Prerequisites

Everything below runs on macOS or Linux.

| Tool | Version | Needed for |
| --- | --- | --- |
| Node.js | 22.18 or newer. `.nvmrc` pins 26.14.0, the version a box runs. | Everything. `pnpm dev` itself starts on 22.12, but the devworld stack and the PWA's fake backends are TypeScript files that Node runs directly, which needs 22.18. |
| pnpm | 10 (`mise x pnpm@10.34.9 -- pnpm` on Omarchy, `npx pnpm@10.34.9`, or `corepack enable` on Node 22–24; Node 25+ no longer bundles `corepack`) | Everything |
| Python with [uv](https://docs.astral.sh/uv/) | 3.14 (`python/dream-trainer/.python-version`) | The Dream trainer tests only |
| Docker, and rootless Podman on Linux | Current | The container tier and the deploy checks only |
| Playwright browsers | `pnpm exec playwright install chromium webkit` | The end-to-end suites only |

```sh
git clone <your fork or this repository> opentruffle
cd opentruffle
pnpm install
```

## Running the project

There are four ways to run it, depending on what you want to see.

| You want | Run | Opens at |
| --- | --- | --- |
| The whole stack, empty, with hot reload | `pnpm dev` | `http://localhost:5173` |
| A box that looks lived in | `pnpm build`, then `pnpm --filter @opentruffle/devworld stack` | `http://127.0.0.1:7480` |
| The PWA alone against a fake backend | `pnpm --filter @opentruffle/web dev:mock` and `pnpm --filter @opentruffle/web dev` | `http://localhost:5173` |
| A real model | Your own `llama-server` and config (not routinely tested) | `http://localhost:5173` |

### `pnpm dev`: an empty box on mock engines

```sh
pnpm dev
```

The first run builds the server, `mock-llm` and their workspace dependencies, then starts three
processes and prefixes their logs with `[mock-llm]`, `[core]` and `[web]`
(`packages/server/scripts/dev.mjs`):

| Process | Address | What it is |
| --- | --- | --- |
| `mock-llm` | `http://127.0.0.1:7301` | A stand-in for llama-server: chat, embeddings, slots, LoRA endpoints |
| `core` | `http://127.0.0.1:7300` | The real server, with `dev = true`, `engines.supervisor = "none"` and the LAN listener off |
| `web` | `http://localhost:5173` | Vite with hot reload; proxies `/api` and `/v1` to core |

Open the address Vite prints (<http://localhost:5173>, or the next free port if 5173 is taken).
The box starts empty: onboarding asks for a passphrase and walks you through the setup. Replies
come from [`mock-llm`](../packages/mock-llm): the scenarios in
[`packages/mock-llm/scenarios`](../packages/mock-llm/scenarios) script tool calls, triage, memory
writes, cards, map labels and Dream lessons, and any other message is echoed back.

Data lives in `.data/dev/` (git-ignored); delete it to start over. `pnpm dev` rewrites
`.data/dev/opentruffle.toml` on every run, so edits to that file do not last. Ctrl-C stops all
three processes; if one exits, the others are stopped too.

| Variable | Default | Effect |
| --- | --- | --- |
| `OT_DATA_DIR` | `.data/dev` | Where the box's data and its config file live |
| `OT_PORT` | `7300` | Core's port |
| `MOCK_PORT` | `7301` | `mock-llm`'s port |
| `OT_DEV_SKIP_BUILD` | unset | `1` skips the build on later runs |
| `OT_LOG_LEVEL` | `info` | Core's log level |
| `OT_TRUSTED_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173` | Extra origins core accepts for browser requests |

What to expect in development mode:

- **Self-authored tools** run as local Python processes without isolation (the log warns about
  this). On a box they run in the sandbox container.
- **Voice** needs the three sherpa-onnx models. Until they are present, core logs
  `speech models missing` and voice is unavailable. To try it, download the archives listed in
  [`packages/speech/src/models.ts`](../packages/speech/src/models.ts) and extract them into
  `.data/dev/models/speech/`.
- **The browser, container apps and Dream training** need Podman (and, for training, the GPU).
  Apps can still run as local processes.
- **Tailscale, air-gap, updates and factory reset** need systemd, Tailscale and the root helpers
  of an installed box, so on a laptop those switches fail or do nothing. A restore through core
  is applied only when you start core again.
- **This is a real core, so it makes real connections**: web search has no SearXNG to talk to
  unless you run one, but link previews, `web_fetch` and the app catalog request go out
  ([privacy.md](privacy.md)). In development mode the catalog index is accepted without a
  signature.
- **Vite refuses a second dev server for the same project.** If `pnpm dev` is running and you
  start `pnpm --filter @opentruffle/web dev` again, Vite 8 stops with "Found another Vite dev
  process for this project". Pass `--bypass-lock` to the second one if you really want both.

### The devworld demo: a seeded box

`pnpm dev` does not seed any data. For a box that looks lived in, run the devworld stack, the
same one the cross-view end-to-end suite uses:

```sh
pnpm build                                   # the stack serves the built PWA
pnpm --filter @opentruffle/devworld stack    # = node packages/devworld/e2e/stack.ts
```

It generates a fictional persona, **Maya Lindqvist** (a product designer in Brooklyn whose
assistant is called Juniper), from a fixed seed: 90 days of mail, Slack, calendar events, images
and documents, memories and a profile, side chats, evening conversations with corrections, two
past Dream nights, and Home cards (a morning briefing, the coffee order at Tucán with "Order it",
dinner at The Pergola, a countertop delivery tracker, a watchlist table, training tiles and a
kitchen mood board). The people and businesses in it are invented. When seeding is done, the
stack prints `ready: http://127.0.0.1:7480 (control http://127.0.0.1:7481)`.

Open <http://127.0.0.1:7480> and sign in with the passphrase **`devworld e2e passphrase`**. That
passphrase is public, so never expose this stack beyond your own machine.

The stack runs the real server with every package composed, against `mock-llm` loaded with the
persona's scripted answers. Only what needs hardware or the outside world is faked: the engine
supervisor, the Dream trainer (it always promotes), speech, the sandbox (self-authored tools
fail), Podman, systemd and Tailscale. It has no outside network: every connection except to
loopback is refused, so web search, link previews, the catalog and update checks fail as they
would offline.

- To work on the UI with hot reload against the seeded box, start Vite next to it:
  `OT_API_URL=http://127.0.0.1:7480 pnpm --filter @opentruffle/web dev`, then open the Vite
  address.
- To see onboarding on top of the seeded world, reset the box to its never-set-up copy:
  `curl -X POST -d '{"box":"fresh"}' http://127.0.0.1:7481/reset` (`{"box":"ready"}` goes back).
- The box lives in a temporary directory that is deleted when the stack stops (Ctrl-C).

| Variable | Default | Effect |
| --- | --- | --- |
| `E2E_PORT` | `7480` | The port the browser uses |
| `E2E_CONTROL_PORT` | `7481` | The control server (`/state`, `/reset`, `/push`) |
| `E2E_DAYS` | `90` | Days of history to generate |
| `E2E_SEED` | `1` | The seed; the same seed gives the same world |
| `E2E_DATA_DIR` | a temporary directory | Keep the box somewhere else. The stack seeds it again on every start. |
| `E2E_LOG_LEVEL` | `warn` | How much of the core log reaches the terminal. All of it is in `core.log` in the data directory. |

### UI work without the backend

```sh
pnpm --filter @opentruffle/web dev:mock    # a fake backend with its own seeded data, port 7300
pnpm --filter @opentruffle/web dev         # in a second terminal
```

`MOCK_PORT` moves the fake backend; set `OT_API_URL` for Vite to match. The fake lives in
`packages/web/test/mock`: a plain Node HTTP server that answers the API with its own seed data and
uses none of the server packages. Its sign-in passphrase is `correct horse battery staple`. The
PWA's per-view Playwright suites run against fakes of this kind.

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
docs/                  Features, status, privacy, development, install, user guide, architecture, app SDK, agent skills, llms.txt, design spec, research notes
```

How the packages depend on each other, and the rule that only `packages/server/src/core.ts` wires
them together, is in [architecture.md](architecture.md#2-packages-and-the-composition-root).

## Commands

All of these run from the repository root.

| Command | What it does |
| --- | --- |
| `pnpm dev` | The full stack on mock engines, empty ([above](#pnpm-dev-an-empty-box-on-mock-engines)) |
| `pnpm --filter @opentruffle/devworld stack` | The real server seeded with the devworld, serving the built PWA on port 7480 (after `pnpm build`) |
| `pnpm build` | Build every package, including the PWA |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm lint` / `pnpm lint:fix` | Biome lint and format check / fix what it can. Biome skips `docs/` but checks the Markdown files at the root. |
| `pnpm format` | Biome format only |
| `pnpm test` | Every package's Vitest suite, integration suites included. Sources are resolved directly, so no build is needed. |
| `pnpm test:watch` | Vitest in watch mode |
| `pnpm test:int` | Only the integration suites (server, proactive, sandbox and messaging connectors, composed with `mock-llm`) |
| `pnpm exec vitest run --project <package>` | One package's tests. The project name is the folder name under `packages/` (`agent`, `server`, `web`, ...). |
| `pnpm --filter @opentruffle/<package> typecheck` | Typecheck one package |
| `pnpm --filter @opentruffle/web test:e2e` | The PWA's main Playwright suite against its fake backend. Also `test:e2e:home`, `test:e2e:map`, `test:e2e:dream` and `test:e2e:settings`. |
| `pnpm test:e2e` | Builds, then runs the cross-view Playwright journeys in `tests/e2e` against the devworld stack |
| `pnpm test:containers` | The container tier (needs rootless Podman and Docker) |
| `OT_ENGINE_URL=http://127.0.0.1:8080 pnpm test:real` | The inference contract suite against a real OpenAI-compatible server (add `OT_EMBED_URL` for embeddings) |
| `pnpm test:hw` | The hardware tier, on an installed Strix Halo box ([install.md](install.md#for-developers)) |
| `cd python/dream-trainer && uv run ruff check . && uv run pytest` | Dream trainer lint and tests, on CPU |
| `deploy/test/run.sh all` | The deploy checks: shellcheck, bats in Ubuntu and Fedora containers, `--dry-run` installs, engine-flag checks (needs Docker). One part at a time: `lint`, `bats`, `dry-run`, `flags` ([install.md](install.md#for-developers)). |

Which of these a pull request must pass is in
[CONTRIBUTING.md](../CONTRIBUTING.md#checks-before-a-pull-request).

## Tests

No test needs a GPU or a model. The tiers differ in what else they need.

### Unit and integration tests

`pnpm test` runs one Vitest project per folder under `packages/` (`vitest.config.ts`), against
in-memory SQLite with sqlite-vec and `mock-llm`. Integration suites (`*integration*`) compose
several packages with the real server and are part of the same run.

- **The first run downloads a small model.** The speech tests fetch a 332 KB voice-activity model
  (TEN-VAD) from a GitHub release into `~/.cache/opentruffle-test-models/` when it is missing.
  Set `OT_SPEECH_OFFLINE=1` to prevent the download; the speech tests that need a real model are
  then skipped. `OT_SPEECH_DOWNLOAD=1` also fetches the speech-recognition and text-to-speech
  models (about 1 GB) so the full speech suite runs. `OT_SPEECH_MODELS_DIR` changes the location.
- **The web package's unit tests run in Node without a DOM.** They cover logic, stores and pure
  rendering helpers. What a browser does with the result, including what the Markdown sanitiser
  lets into the page, is covered by the Playwright suites.

### PWA suites per view

Five Playwright suites in `packages/web` drive the built PWA against a fake backend. Each builds
`dist/app` first, starts its own fake on its own port, and runs a desktop Chromium project plus an
iPhone 15 project for tests tagged `@mobile`.

| Command (in `packages/web`, or with `pnpm --filter @opentruffle/web`) | Covers | Port variable (default) |
| --- | --- | --- |
| `pnpm test:e2e` | Shell, Convo, sign-in, voice input | `E2E_PORT` (7391) |
| `pnpm test:e2e:settings` | Settings and onboarding | `E2E_SETTINGS_PORT` (7392) |
| `pnpm test:e2e:dream` | Dream | `E2E_DREAM_PORT` (7393) |
| `pnpm test:e2e:map` | Map | `E2E_MAP_PORT` (7461) |
| `pnpm test:e2e:home` | Home, with screenshot comparisons | `E2E_HOME_PORT` (47613) |

- `E2E_SKIP_BUILD=1` reuses an existing `dist/app` instead of building.
- **Do not run two of them at once without it.** Each run builds into the same `dist/app`, and
  Vite refuses a second build of the same project while one is running. Build once, then start
  the suites with `E2E_SKIP_BUILD=1` and give each its own `--output <dir>`, because they also
  share `test-results/`.
- **Home screenshots are per platform.** The baselines under
  `packages/web/test/home/e2e/__screenshots__/` carry the platform in their name. After an
  intended visual change, update them with `pnpm test:e2e:home -- --update-snapshots`.
- **Map screenshots need a wait.** The Map suite runs Chromium with software WebGL (SwiftShader),
  which is slow: the first frame took about 4 seconds on the laptop this was checked on. A
  screenshot taken straight after navigation shows an empty canvas.
- **These suites are not in CI.** Run them yourself when you touch the PWA.

### Cross-view journeys

`pnpm test:e2e` builds the workspace, starts the devworld stack and runs the journeys in
`tests/e2e` (`playwright.config.ts`): project `e2e-chromium` runs every journey, and
`e2e-iphone` (WebKit with an iPhone 15 profile) runs the ones tagged `@mobile`. It needs
`pnpm exec playwright install chromium webkit` once, and Node 22.18 or newer. Pass Playwright
arguments after the command, for example `pnpm test:e2e --project e2e-iphone`.

### README screenshots

The pictures in the README are captured from the devworld demo by
`scripts/readme-screenshots.mjs`. After a visual change, build, start a fresh demo stack and run
it from the repository root:

```sh
pnpm build
pnpm --filter @opentruffle/devworld stack        # in another terminal
node scripts/readme-screenshots.mjs
```

It writes `docs/screenshots/*.webp` when `cwebp` is installed (`brew install webp`, or the `webp`
package on Linux) and keeps the PNG captures in `test-results/readme-screenshots/`. Use a fresh
stack each time: the script sends three messages in Convo, and the Map lays itself out
differently on every start, so two runs never produce identical Map pictures.

### Container tier

`pnpm test:containers` sets `OT_CONTAINER_TESTS=1` and runs the tests that start real containers:
the Podman runner with a real app image reached through the MCP relay, the sandbox and browser
images, the app template, and the mail and calendar connectors against GreenMail and Radicale.
Without `OT_CONTAINER_TESTS=1` these tests are skipped, so `pnpm test` never starts a container.
The tier needs Linux with rootless Podman, and Docker for the GreenMail and Radicale images.

### Real engine and hardware tiers

- `pnpm test:real` runs the inference contract suite (`packages/inference/test/contract.ts`)
  against the server at `OT_ENGINE_URL`, and embeddings against `OT_EMBED_URL` when set. It is
  the same suite `mock-llm` passes in `pnpm test`, which is what keeps the mock from drifting.
- `pnpm test:hw` (`deploy/test/hw.sh`) runs on an installed Strix Halo box. The
  [hardware checks](install.md#for-developers) stop the engines temporarily. See the
  [measurements](benchmarks.md#measured) and [desktop command](benchmarks.md#how-to-collect-reproducible-hardware-benchmarks).
  For a read-only check of the running service, use `ot dream status --local` as its owner.

### Dream trainer

```sh
cd python/dream-trainer
uv sync
uv run ruff check .
uv run pytest
```

The tests run on CPU with a tiny random model. They check the loss against golden values, run a
3-step training, save an adapter and convert it to GGUF.

### Deploy checks

`deploy/test/run.sh` runs shellcheck, the bats suite and `install.sh --dry-run` in Ubuntu 26.04,
Fedora 44 and Arch Linux containers, and the engine-flag comparison between the installer and
`packages/inference`. It auto-detects Docker or rootless Podman (override with `CONTAINER_ENGINE`).
The parts are listed in [install.md](install.md#for-developers).

### Running an app by hand

When you start an app built with the Python SDK outside opentruffle, set
`OT_MCP_HOST=127.0.0.1`. The SDK's own default listens on every interface, and without
`OT_APP_TOKEN` the server has no authentication. Under opentruffle the runners set both
([app-sdk.md](app-sdk.md)).

## Continuous integration

Three workflows in `.github/workflows/`:

- **`ci.yml`** runs on pushes to `main` and on pull requests:
  - `check`: lint, typecheck, build and `pnpm test`, on Ubuntu and macOS, each with Node 22 and
    Node 26.14.0;
  - `e2e`: `pnpm test:e2e`, with Chromium and WebKit on Ubuntu and the WebKit project on macOS;
  - `containers`: build, then `pnpm test:containers` under rootless Podman on Ubuntu;
  - `dream-trainer`: `uv sync --locked`, `ruff check` and `pytest` on CPU.
- **`images.yml`** builds the container images and runs the deploy checks.
- **`release.yml`** builds, pins and signs a release when a `v*` tag is pushed. It has not
  produced a release yet ([status.md](status.md#releases-and-installation)).

CI does not run the PWA's per-view suites, `pnpm test:real` or `pnpm test:hw`.

## Environment variables

The variables that matter during development, in one place. A box's own settings live in
`opentruffle.toml` and are described in [install.md](install.md).

| Variable | Used by | Effect |
| --- | --- | --- |
| `OT_CONFIG` | core | Path of the config file to load |
| `OT_TRUSTED_ORIGINS` | core | Comma-separated extra origins accepted for browser requests |
| `OT_DATA_DIR`, `OT_PORT`, `MOCK_PORT`, `OT_DEV_SKIP_BUILD`, `OT_LOG_LEVEL` | `pnpm dev` | See [`pnpm dev`](#pnpm-dev-an-empty-box-on-mock-engines) |
| `OT_API_URL` | Vite (`packages/web`) | The backend that `/api` and `/v1` are proxied to (default `http://127.0.0.1:7300`) |
| `MOCK_PORT`, `MOCK_STATIC`, `MOCK_TOKEN_MS` | the PWA's fake backends | Port (default 7300), serve the built `dist/app` as well, and the delay between streamed tokens |
| `E2E_PORT`, `E2E_CONTROL_PORT`, `E2E_DAYS`, `E2E_SEED`, `E2E_DATA_DIR`, `E2E_LOG_LEVEL` | the devworld stack and `pnpm test:e2e` | See [the devworld demo](#the-devworld-demo-a-seeded-box) |
| `E2E_PORT`, `E2E_SETTINGS_PORT`, `E2E_DREAM_PORT`, `E2E_MAP_PORT`, `E2E_HOME_PORT`, `E2E_SKIP_BUILD` | the PWA's per-view suites | See [PWA suites per view](#pwa-suites-per-view). `E2E_PORT` means a different port there (7391) than for the devworld stack (7480). |
| `OT_CONTAINER_TESTS` | Vitest | `1` enables the container tier |
| `OT_SPEECH_OFFLINE`, `OT_SPEECH_DOWNLOAD`, `OT_SPEECH_MODELS_DIR` | the speech tests | See [Unit and integration tests](#unit-and-integration-tests) |
| `OT_ENGINE_URL`, `OT_EMBED_URL` | `pnpm test:real` | The real model server to test against |
| `OT_HW_DREAM`, `OT_HW_PERF_TOLERANCE` | `pnpm test:hw` | Skip the Dream smoke test (`0`), and the allowed slowdown in percent (default 10) |
| `OT_DREAM_VERIFY_SKIPS` | core | Set to `1` during [unattended hardware verification](install.md#verify-an-unattended-window) to check the trainer on eligible scheduled skips. Off by default. |
| `OT_MCP_HOST`, `OT_APP_TOKEN` | apps built with the Python SDK | The address the app's MCP server listens on, and the token it requires |
