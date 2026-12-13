# opentruffle architecture

This document explains how opentruffle is put together: the processes on the box, the packages in
the repository, how a message becomes an answer, how memory and Dream work, and how the system
is secured and tested. The [design spec](design-spec.md) records the design the project was built
from and the reasons for its decisions. Where either document and the code differ, the code and
the contracts in [`packages/shared`](../packages/shared/src) are right. For what each feature does
see [features.md](features.md), for what is tested and what is not see [status.md](status.md), and
for every outbound connection see [privacy.md](privacy.md).

- [1. Processes on the box](#1-processes-on-the-box)
- [2. Packages and the composition root](#2-packages-and-the-composition-root)
- [3. Storage](#3-storage)
- [4. From a message to an answer](#4-from-a-message-to-an-answer)
- [5. Memory](#5-memory)
- [6. Home: the proactive pipeline](#6-home-the-proactive-pipeline)
- [7. Apps, tools and permissions](#7-apps-tools-and-permissions)
- [8. Map](#8-map)
- [9. Dream](#9-dream)
- [10. Inference and engine profiles](#10-inference-and-engine-profiles)
- [11. Clients and APIs](#11-clients-and-apis)
- [12. Security and privacy](#12-security-and-privacy)
- [13. Operations](#13-operations)
- [14. Testing without the hardware](#14-testing-without-the-hardware)

## 1. Processes on the box

```mermaid
flowchart TB
  subgraph root["root"]
    tsd["tailscaled<br/>serve :443 → 127.0.0.1:7300"]
    helpers["opentruffle-airgap, -airgap-status,<br/>-lan-mdns, -update, -reset@<br/>(started through polkit)"]
    nft["nftables table<br/>inet opentruffle_airgap"]
  end
  subgraph user["user opentruffle (rootless Podman, systemd --user)"]
    core["opentruffle-core.service<br/>Node · 127.0.0.1:7300 · LAN :7443"]
    eng["opentruffle-engines.service<br/>(starts the recorded chat engine at boot)"]
    q1["ot-llm-core :7301"]
    q2["ot-llm-embed :7302"]
    q3["ot-llm-rerank :7307"]
    q4["ot-gufo :7303"]
    q5["ot-searxng :7304"]
    q6["ot-browser :7305 / :7306"]
    od["on demand: dream-trainer,<br/>ot-sandbox, app containers"]
  end
  tsd --> core
  core -->|"systemctl (user)"| q1
  core --> q2
  core --> q4
  core -->|libpod socket| od
  core -->|polkit| helpers
  helpers --> nft
  eng --> q1
  eng --> q3
  eng --> q4
```

- **Core** (`packages/server`, started by `opentruffle-core.service`) is one Node process that
  holds every module. It serves the API, Server-Sent Events, the built PWA, the OpenAI-compatible
  `/v1` API and the MCP server on `127.0.0.1:7300`. It also serves HTTPS on `:7443` for the LAN
  when the installer's certificate exists. When the mDNS helper reissues that certificate for new
  addresses, core swaps it in without a restart: the helper asks over the control socket
  (`POST /tls/reload`), and core also watches the files every 30 seconds
  (`packages/server/src/listen.ts`).
- **Engines** run as Podman Quadlets under the `opentruffle` user, bound to loopback only, because
  llama-server and Gufo have no meaningful authentication. Core's engine supervisor starts and
  stops them with `systemctl --user` and writes each engine's command line to
  `/var/lib/opentruffle/engines/<unit>.env` before each start.
- **Containers** started on demand: the Dream trainer, the sandbox for self-authored tools, and
  app containers on the `ot-apps` Podman network. Core reaches them through the Podman (libpod)
  API socket.
- **Root helpers** do the few things the service user cannot: load and unload the air-gap
  nftables rules, follow LAN address changes for mDNS and the certificate, apply updates and
  factory resets. A polkit rule lets the `opentruffle` user start exactly these units.
- **A control socket** (`<data>/run/control.sock`, HTTP over a Unix socket that only the service
  user and root can open) lets `install.sh` and `ot` ask the running core to switch profiles,
  toggle air-gap, reload the TLS certificate and operate Dream (`packages/server/src/control.ts`).
  The socket exposes just four Dream operations. Status reads leave the idle clock alone, and the
  running core serialises manual starts, scheduled starts and smoke tests.

Ports, paths and units are listed in [install.md](install.md#what-gets-installed-where) and in
`PORTS`, `PATHS` and `DATA_SUBDIRS` in
[`packages/shared/src/config.ts`](../packages/shared/src/config.ts).

## 2. Packages and the composition root

The repository is a pnpm workspace. Each package under `packages/` has one job:

| Layer | Packages |
| --- | --- |
| Contracts | `shared`: zod schemas for every API body, event, card, schedule, memory row, app manifest and Dream file; the module interfaces (`interfaces.ts`); constants (`config.ts`) |
| Runtime | `kernel` (event bus, job queue, clock, logger, config loader, settings), `db` (SQLite, sqlite-vec, migration runner) |
| Engines | `inference` (chat, embedding and rerank clients, supervisor, profiles, model registry, frontier providers), `mock-llm` |
| Domain | `agent`, `memory`, `proactive`, `apps`, `connectors`, `browser`, `sandbox`, `speech`, `map`, `dream`, `notify`, `ambient` |
| Surfaces | `server` (HTTP, auth, composition), `cli` (`ot`), `web` (the PWA) |
| Testing | `devworld` (the seeded demo persona and the end-to-end stack, see [section 14](#14-testing-without-the-hardware)) |

```mermaid
flowchart LR
  shared["shared<br/>(contracts)"]
  kernel["kernel"]
  db["db"]
  domain["agent · memory · proactive · apps · connectors<br/>browser · sandbox · speech · map · dream<br/>notify · ambient · inference"]
  server["server<br/>core.ts = composition root"]
  web["web"]
  cli["cli"]
  kernel --> shared
  db --> shared
  domain --> shared
  domain --> kernel
  server --> domain
  server --> db
  web --> shared
  cli --> shared
```

Three rules keep the packages independent:

1. **Every domain package exports a factory**, `create<X>(deps)`, plus its HTTP routes and its
   `ToolProvider`. The dependencies it needs from other packages are typed by interfaces in
   `shared` (`AgentApi`, `Retriever`, `MemoryApi`, `CardStore`, `Notifier`, `Supervisor` and so
   on), never by another package's internals.
2. **Only [`packages/server/src/core.ts`](../packages/server/src/core.ts) knows every package.**
   It builds the kernel and the engines, then each domain package with its real factory,
   registers every `ToolProvider` on the agent, registers the job handlers, and refuses to start if
   a job type has no handler. Late-bound dependencies (the agent needs `apps`, `apps` needs the
   proactive scheduler) are passed as getters.
3. **Migrations are partitioned.** Each package owns a number range (`MIGRATION_RANGES`: agent
   0100–0199, memory 0200–0299 and so on), and the runner refuses files outside a package's range.

## 3. Storage

Everything lives under `/var/lib/opentruffle` (mode 0700, owned by `opentruffle`):

- **One SQLite database** (`db/opentruffle.sqlite`, WAL mode) holds conversations, runs, memory,
  cards, schedules, jobs, apps, map coordinates, Dream nights, lessons, adapters, the audit log
  and the persisted event log. FTS5 provides keyword search and sqlite-vec provides 1024-dimension
  vector search, both in the same file.
- **A content-addressed blob store** (`blobs/sha256/…`) holds attachments, thumbnails and audio.
- **Models, adapters and Dream work directories** sit next to it (`models/`, `adapters/<id>/`,
  `dream/<night>/`). Every adapter is kept on disk.
- **The vault** (`vault/vault.age`) is an age-encrypted file for credentials and tokens. Its key
  comes from `systemd-creds` (sealed to the TPM when there is one) and reaches core through
  `LoadCredentialEncrypted=`.

The **kernel's job queue** is a table in the same database: jobs carry a lease, retries with
backoff, priorities and dedupe keys, so background work (embedding, reflection, triage, map
rebuilds, backups) survives restarts. The **event bus** persists events to the `events` table and
replays them to SSE clients that reconnect with `Last-Event-ID`. Streaming `node.delta` frames
carry a sequence number but are not persisted.

## 4. From a message to an answer

```mermaid
sequenceDiagram
  participant P as PWA
  participant S as server (Hono)
  participant A as agent RunManager
  participant C as ContextAssembler
  participant E as llama-server (slot)
  participant G as PermissionGate
  participant T as Tool provider
  P->>S: POST /api/threads/0/messages {text, mode}
  S->>A: send(): user node, enqueue run
  S-->>P: 202 {node_id, run_id}
  loop each step (max 40 steps, 10 minutes)
    A->>C: build(thread, step)
    C-->>A: messages + run_steps.manifest
    A->>E: chat(messages, tools, slot)
    E-->>A: thinking / text / tool_call deltas
    A-->>P: SSE node.delta, node.created
    A->>G: check(tool call)
    alt allow
      G-->>A: allow
      A->>T: execute
      T-->>A: tool_result node
    else needs approval
      G-->>A: approve
      A-->>P: approval.created (and push)
      Note over A: run parks as interaction_required until you decide
    else deny
      G-->>A: deny (read only)
    end
  end
  A-->>P: run.status ok
  A->>A: enqueue memory.reflect (debounced)
```

- **Runs and slots** (`packages/agent/src/run-manager.ts`, `slots.ts`): one active run per
  thread. The core engine has four slots: Main uses slot 0, Bulletin slot 1, side and card threads
  share slot 2 (saved and restored per thread), and background workers use slot 3. Messages sent
  with `mode: steer` are injected before the next step; `mode: queue` messages start a new run
  afterwards. An interrupt aborts the engine request. When the engine restarts mid-run the run
  ends as `fence_lost` and is retried once.
- **The agent loop** is [pi](https://www.npmjs.com/package/@earendil-works/pi-agent-core)
  (`pi-agent-core` and `pi-ai`), wrapped behind the `AgentRuntime` interface in
  `packages/agent/src/runtime/` so it can be replaced.
- **Context assembly** (`context.ts`) orders the prompt from most to least stable so llama.cpp's
  prefix cache keeps working: the system prompt (versioned in `prompt_versions`), custom
  instructions and profile, global insights, thread and situational insights, compaction
  summaries, recent nodes, a "since your last turn" digest from other contexts, and finally
  retrieved memories and history, which are placed *after* the newest user message. Each step's
  manifest records exactly what went in, which lets Dream rebuild the prompt later.
- **A fixed toolset per thread kind.** Changing the `tools` array would invalidate the prefix
  cache. App tools are reached through two meta-tools: `tools_find` searches the tool index and
  `app_call` validates the arguments and calls the tool. The most used tools are inlined when a
  thread is created.
- **Compaction** (`compaction.ts`, Layer 1): when a thread's context passes 96K tokens (slots hold
  131K), the oldest unsummarised turns (about 40K tokens) become a summary node with
  `covers_from`/`covers_to` and node anchors. Nothing is deleted: `history_expand` and
  `history_read` bring the originals back. Summaries are themselves summarised past 16K tokens.
- **Prompts for the user** (`user-actions.ts`): when a tool needs something only you can do
  (finish an app's setup, sign in again), it returns a `user_action`. The agent turns the action
  chip into a node with `pending_user_response` set, which the PWA renders with the matching
  button. Apps reports the end of an install session, a reconnect or a removal back through the
  composition root, and the node settles.
- **Long-context jobs** (`long-jobs.ts`, the `long_context_job` tool, `/api/long-jobs`): material
  too large to read piecewise (whole documents, a thread's raw history) is gathered and sent to
  the core model in one request, and the answer is posted back into the asking thread as a
  context node, with a push. A job that fits one slot runs on the worker slot. A larger one
  restarts `ot-llm-core` in long-context mode (`packages/inference/src/long-context.ts`: a 1M
  context for the job plus the other slots' usual share, `--kv-unified`, about 24 GB of extra KV
  cache that the supervisor admits), after running turns finish, and restores the normal launch
  afterwards; a marker file restores it if core dies mid-job. One job runs at a time, jobs wait
  while Dream holds the engines, and the long mode needs a llama.cpp profile (`standard` or
  `lean`). Jobs are rows in `long_jobs`, so they survive a restart.

## 5. Memory

`packages/memory` implements Layer 2 of the learning system.

**Indexing.** Messages (user, assistant, and tool results over 200 characters), context items,
memories, entity summaries, extracted documents and image and video captions are split into
512-token chunks with 64 tokens of overlap, stored in `chunks` and `chunks_fts`, and embedded in
batches by a `memory.embed` job.

**Captions** (`captions.ts`, `video.ts`): a low-priority job on slot 3 captions each image
attachment with the core model's vision. A video is captioned from four keyframes, and its audio
track is transcribed when speech-to-text is available; the whole transcript is indexed so a
half-remembered line finds the clip, and the first keyframe becomes its poster. Keyframes and
audio are extracted with `ffmpeg` from `PATH`, which the installer does not install.

**Retrieval** (`retrieve.ts`, `graph.ts`, `temporal.ts`, `rerank.ts`):

```mermaid
flowchart LR
  q["query"] --> l1["FTS5 BM25<br/>top 50"]
  q --> l2["sqlite-vec cosine<br/>top 50"]
  q --> l3["entity graph<br/>1–2 hops, top 30"]
  q --> l4["temporal filter<br/>as_of / from / to"]
  l1 --> f["RRF fusion (k=60)<br/>× kind, trust and recency weights"]
  l2 --> f
  l3 --> f
  l4 --> f
  f --> r["cross-encoder rerank<br/>top 40 (optional, 1.5 s timeout)"]
  r --> m["MMR (λ=0.7)<br/>pack into 2.5K tokens"]
```

If the reranker is off or does not answer in time, retrieval keeps the fused ranking.

**Writing** (`reflector.ts`, `entities.ts`, `writer.ts`): after a run, a debounced reflector job
reads the new messages and returns JSON with profile entries, memories, entity relations, insight
operations and corrections. The writes follow three rules:

- **Add-only, bi-temporal history.** An update never overwrites text. It closes the old row
  (`valid_to`, `superseded_by`) and inserts a new one, so point-in-time questions work.
- **Canonical entities.** Names and aliases are normalised and matched before an entity is
  created, so "Sam", "Samantha" and "Sam K." become one person.
- **Trust boundaries** (`trust.ts`). Each write carries the trust of its source: `user`, `agent`
  or `external` (mail, chat, web). External content cannot overwrite or retire what the user
  stated.

Every insight change is logged in `insight_changes` with its cause, which is what Dream learns
from. Corrections trigger a sweeper that supersedes stale facts, and a weekly review (Sunday
02:00) retires superseded entries, merges duplicate entities and proposes automations.

## 6. Home: the proactive pipeline

`packages/proactive` turns background context into cards:

1. **Ingest** (`ingest.ts`): connector cycles, container apps' JSONL output, `POST /api/apps/context`
   and webhooks become `context_items`, deduplicated by external id, and are indexed for retrieval.
2. **Triage** (`triage.ts`): every 2 minutes (immediately for high and urgent items), a
   structured-output pass on slot 3 labels up to 20 items as noise, memory, card, act or notify.
3. **Bulletin** (`bulletin.ts`): items worth surfacing become context in the Bulletin thread (−1),
   and a proactive run writes cards with `home_card_upsert`, notifies you or calls app tools.
   Proactive writes need your approval unless the connection allows them.
4. **Curation** (`cards/score.ts`, `cards/curate.ts`): hourly and on change, cards are scored by
   priority, urgency, engagement and insight match, expired, and capped at 12. Live cards
   (`cards/live.ts`) re-poll a tool until they finish.

The **scheduler** (`scheduler.ts`, croner) keeps one timer per schedule, rebuilt from SQLite at
boot. Missed ticks after sleep are coalesced into one run, runs never overlap, and an optional
script gate can skip a run without calling the model. System automations (morning briefing,
meeting prep, weekly review, map rebuilds, backups, update checks, card curation) are ordinary
schedules owned by `system`.

The **morning briefing** (`briefing.ts`, `feeds.ts`) reads the calendar, runs web searches and
calls `feeds_recent` on every connection of the built-in "RSS & Atom feeds" app
(`packages/connectors/src/feeds`: RSS 2.0 and 1.0, Atom, JSON Feed, autodiscovery, conditional
requests). The same app's hourly cycle ingests new posts, so triage can surface them between
briefings. **Meeting prep** (`meeting-prep.ts`) writes an event card before meetings with
attendees, with a "Join to take notes" link that opens the PWA's one-tap meeting start.

## 7. Apps, tools and permissions

**Apps** (`packages/apps`) are described by an `opentruffle.app.yaml` manifest (see
[app-sdk.md](app-sdk.md)):

- A **foreground** part is an MCP server (streamable HTTP). Its tools are listed at install and
  stored in `tool_index` as `<app>.<connection>.<tool>`.
- A **background** part is a cycle command run on a schedule that prints JSONL (`context`,
  `auth_failure`, `log`). Three consecutive auth failures mark the connection as needing
  sign-in, create a card and send a push.
- **Runners**: rootless Podman (`runners/podman.ts`; read-only root filesystem, `/data` volume,
  512 MiB memory, 256 pids, images over 200 MiB refused) or a local process
  (`runners/process.ts`). Remote MCP servers connect directly with OAuth (`oauth.ts`:
  protected-resource and authorization-server metadata, RFC 9207 issuer checks, PKCE, client
  metadata documents or DCR).
- **Built-in connectors** (`packages/connectors`) implement the same `BuiltinApp` interface
  in-process, without a container.
- **Sources and redeploys** (`installer.ts`, `bundle-upload.ts`, `redeploy.ts`): an app installs
  from the catalog, a git URL, an OCI image, a remote MCP URL, a local directory on the box, or a
  bundle that `ot apps deploy` packs and uploads (`POST /api/apps/bundles`) when core runs on
  another machine. An installed app can be redeployed in place (`POST /api/apps/update`): the
  manifests are compared, the update is refused with the reasons when it needs install answers
  the connections never gave, and a failed swap rolls back. Connections, secrets, schedules and
  data stay.
- **Removal keeps data** (`purge.ts`): uninstalling an app or removing a connection leaves what
  it brought in (context items, the nodes and cards made from them, Map items) until you delete
  it explicitly (`DELETE /api/connections/:id/data`, `DELETE /api/apps/:id/data`).

**Every tool call passes the permission gate** (`packages/agent/src/tools/gate.ts`):

```
effective = connection.permission == 'default' ? global_permission : connection.permission
isWrite   = not readOnlyHint, or destructiveHint, or an always-write tool (payments, send, purchase, delete)
read                                     → allow
write and effective = read_only          → deny
write from a proactive or scheduled run
  without allow_proactive_writes         → ask for approval (applies to mutating built-in and app tools)
write and effective = read_write         → allow (payment tools ask unless under the auto-pay limit)
write and effective = auto_review        → a reviewer pass on slot 3 allows or escalates to approval
```

Every decision goes to `audit_log`. A rejected approval becomes a reflector signal, so insights
learn what you do not want.

**Browser and sandbox.** `packages/browser` drives agent-browser with Chromium in the
`ot-browser` container, configured with rootless Podman host-gateway isolation
(`pasta:--no-map-gw`, `--no-hosts`) so browser workloads cannot reach host loopback services
(`127.0.0.1:7300..7307`). Each site gets a persistent profile, and you sign in yourself through
noVNC: the viewer page at `/api/browser/vnc` launches a headed session only on a CSRF-protected
`POST /api/browser/vnc/start` request that mints a short-lived, single-use, profile-bound
WebSocket token. Signing in is not a licence to browse: once a profile holds a sign-in, the
browser tools only open sites you granted for that profile (`site-grants.ts`, Settings → Browser,
stored on the host side outside the container-writable `/profiles` volume); profiles nobody
signed in to browse anonymously. Browser tools classify each call (`Tool.classify`): purchase
actions are checked before navigation roles and count as payments for the gate, submits are
destructive, and following links or filling fields are ordinary writes. `packages/sandbox` runs
self-authored Python tools (`tools/<name>/tool.py`) in a throwaway container with a read-only
root, a `noexec` tmpfs, no capabilities, a 60 s timeout and 1 GB of memory. The container has
outbound network access through `pasta:--no-map-gw` with `--no-hosts`, so it can reach the
internet but not the host's loopback services; in air-gap mode, and for the syntax check that
runs when a tool is created, it is started with `--network none` instead
(`packages/sandbox/src/runner.ts`). Tools reach other tools only through an `ot.call_tool` RPC
bridge restricted to an explicit capability allowlist (with shared recursive call budgets across
nested `tool_run` calls), going back through the permission gate and never seeing raw
credentials.

## 8. Map

`packages/map` builds the context map:

- **Items** are documents, conversations, memories, entities, events and images. Each item's
  vector is the mean of its chunk embeddings.
- **Projection** (`project.ts`, a worker thread) runs UMAP with a fixed seed on up to 40K
  sampled items and places the rest by their nearest projected neighbours. Each rebuild starts
  from the previous coordinates so the layout stays put.
- **Clusters** (`cluster.ts`) come from recursive spherical k-means (k from 4 to 12 by silhouette,
  depth at most 3). `stable-ids.ts` matches clusters across rebuilds with the Hungarian algorithm
  so ids and labels survive.
- **Labels** (`label.ts`) are written by the core model for new or changed clusters only.
- **Query** (`query.ts`) embeds the question, highlights the nearest items and the densest
  cluster, and starts an agent run that answers with citations.
- **Projects and mood boards** (`projects.ts`, `moodboards.ts`): `project_create` gathers the
  items closest to one sentence and files them into a project entity after you confirm.
  `moodboard_create` collects the saved images that fit a description (by caption, from matching
  conversations and threads, and from the project), keeps one board per project or title, and
  shows it as a Map item and a `moodboard` Home card. Both are also in the Map's Create panel.
- **Rich items** (`tables.ts`): CSV, TSV and pipe-table documents get a table preview, and images,
  videos and boards carry their media so the constellation can draw them.

The map is rebuilt incrementally every 6 hours and fully at night. The `now` view clusters the
last 7 days separately.

## 9. Dream

Dream is Layer 3: nightly consolidation of the day's lessons into the model's weights. The
orchestrator (`packages/dream/src/orchestrator.ts`) is a state machine with one row per night:

```mermaid
stateDiagram-v2
  [*] --> scheduled
  scheduled --> generating: in window, idle 45 min, enabled
  generating --> skipped: under 40 lessons or 50K scored tokens
  generating --> awaiting_review: review before dreaming is on
  generating --> training
  awaiting_review --> training: next night, approved lessons
  training --> evaluating: adapter exported to GGUF
  evaluating --> promoted: gate passes
  evaluating --> rejected: a metric regressed
  training --> aborted: Wake
  generating --> failed
  training --> failed
  evaluating --> failed
```

1. **Data generation** (`moments.ts`, `datagen.ts`, a run on slot 3 in the System thread): for each
   new insight change, find the assistant completion that caused it, write a general lesson
   (intent, preference, voice, tool use, recovery or grounding) and find up to 8 other moments
   where it applies.
2. **Lint** (`lint.ts`): reject lessons with more than 15% 6-gram overlap with the original answer,
   lessons that mention facts that first appear after the moment, and lessons over 600
   characters.
3. **Export** (`export.ts`): rebuild the exact prompts from the run-step manifests. The student
   sees the insights as of the moment; the teacher sees the new insights plus the lesson.
4. **Training** (`trainer-client.ts` → `python/dream-trainer`): core stops the chat and embedding
   engines and runs the trainer container. The trainer computes the teacher's top-64
   log-probabilities with the active adapter, then trains a rank-16 QLoRA adapter (attention,
   Gated DeltaNet projections and the shared expert; routed experts frozen) with a
   disagreement-weighted mix of forward and reverse KL, anchor replay and a deadline set by the
   duration setting. It then runs 15 likelihood evals against the best adapter and exports GGUF.
5. **Evaluation and gate** (`evalgen.ts`, `gate.ts`): core restarts with both adapters, runs
   IFEval and function-calling generation evals, and decides with a paired bootstrap. A
   candidate is rejected if any metric regresses beyond max(2·SE, δ), and promoted only if a
   personalization metric improves beyond 2·SE.
6. **Promotion** (`adapters.ts`, `summary.ts`, `palette.ts`): the candidate becomes `active`, the
   old one `previous` (switchable instantly through LoRA scales), and older ones `retired` but
   kept. The core model writes a first-person summary, and the orb's colour mixes the lesson
   categories into the parent's palette.

The trainer's container interface (config, dataset and stdout protocol) is defined in
`packages/shared/src/dream.ts` and mirrored as pydantic models in `python/dream-trainer`.

Dream runs only under the llama.cpp profiles (`standard` and `lean`), because Gufo cannot serve
LoRA adapters. Unmanaged engines and failed install-time checks restrict Dream to insights.
The supervisor records which engines must come back before it stops them. Failed starts are
retried under the same exclusive lock. A managed core must list the candidate at the numeric
adapter ID that per-request scales will select. Missing or contradictory evidence prevents
promotion. During evaluation the trainer checks the time before each model call and drops any
unfinished metric pair so export can finish before morning.

For [unattended hardware verification](install.md#verify-an-unattended-window), a scheduled
window with insufficient data can use the normal doctor while keeping the real night skipped.
Diagnostic data never enter the lesson pool or the adapter registry.

## 10. Inference and engine profiles

`packages/inference` holds:

- **Engine clients** for the OpenAI-compatible chat API (streaming thinking, text and tool-call
  deltas; JSON-schema output), embeddings with Harrier's query instruction, and reranking.
- **The supervisor** (`supervisor.ts`), which writes launch environments (including the LoRA
  arguments), starts and stops units, waits for health, applies adapter scales after a restart and
  refuses to load engines beyond the memory budget.
- **Profiles** (`profiles.ts`): `standard` (llama.cpp Vulkan, Qwen4-35B-A3B UD-Q6_K_XL, reranker
  on), `lean` (UD-Q4_K_XL, no reranker), `turbo` (Gufo on ROCm, Qwen4-35B-A3B) and `max` (Gufo,
  Qwen3.8-Flash-Next, Dream off). A switch checks the model files and memory, swaps engines and
  rolls back on failure.
- **The model registry** (`registry.ts`): resolves Hugging Face revisions to commits, downloads
  with resume, verifies sha256 and writes `models/manifest.json` (`ot models pull`).
- **Frontier providers** (`frontier.ts`): the optional `ask_frontier` tool for Anthropic or
  OpenAI, off by default and blocked in air-gap mode.

The same command lines are generated by the supervisor and by the installer
(`deploy/lib/engines.sh`). `deploy/test/run.sh flags` checks the two against each other and against
`packages/shared/src/config.ts`.

## 11. Clients and APIs

| Surface | Where | Auth |
| --- | --- | --- |
| HTTP API under `/api` (zod schemas in `shared/src/api.ts`) | each package's `http.ts`, mounted by `server/src/app.ts` | Session cookie or API key with scope `api` |
| Server-Sent Events, `GET /api/events` | `server/src/sse.ts` | Same; `Last-Event-ID` replays from the event log |
| OpenAI-compatible `/v1` and `/if2/v1` | `server/src/openai.ts` (proxies to the active engine) | API key, scope `infer` |
| MCP server `/mcp` (streamable HTTP, stateless) | `server/src/mcp.ts` | API key, scope `mcp` |
| iOS Shortcuts `/api/shortcuts/*` | `server/src/shortcuts.ts` | API key, scope `shortcuts` |
| PWA | `packages/web`, served by `server/src/static.ts` | Session cookie |
| CLI | `packages/cli` (`ot`) | API key stored by `ot login` (scopes `api`, `admin`, `infer` and `mcp` by default) |

The **PWA** is React 19 with Vite, Tailwind 4, TanStack Router and Query, Zustand, Motion and
sigma.js. One SSE connection feeds a normalised event store that patches the query caches. The
service worker precaches the app shell, never caches `/api`, and handles Declarative Web Push
payloads, which also work on iOS without a service worker.

## 12. Security and privacy

- **Authentication** (`server/src/auth`): a passphrase hashed with argon2id, passkeys
  (WebAuthn with user verification required), 10 single-use recovery codes, sliding sessions in
  an HttpOnly cookie, and API keys with scopes (`infer`, `mcp`, `shortcuts`, `api`, `admin`).
  Cookie-authenticated writes must come from the PWA's own origin. Requests are rate limited per
  client, with a tight budget on the sign-in routes. Being on the tailnet is not enough: every
  request is authenticated. All privileged routes listed in `CREDENTIAL_ROUTE_KEYS`
  (`packages/shared/src/api.ts`) — credentials and auth (passphrase, passkeys, recovery codes,
  API keys, devices, vault secrets), box posture (`PUT /settings`, air-gap, remote access,
  permissions, browser profiles and site grants), app and sandbox lifecycle (install, update,
  bundles, uninstall, data purge, self-authored tool management), engine/Dream/long-job controls
  (model profile, Dream doctor/run/wake/settings, adapter activation/reset, long jobs), and
  operations (updates, backups, exports, restore, logs, factory reset) — require a browser
  session or an `admin`-scoped key, never a plain `api` key.
- **LAN trust bootstrap.** The LAN CA is name-constrained to `.local` names, `localhost` and
  private addresses. `GET /api/system/lan/ca.crt` serves it without a sign-in, but clients never
  trust it for having downloaded it: they pin it by its SHA-256 fingerprint, which Settings →
  Remote access shows and `ot status` prints on the box. `ot login --ca-fingerprint` (or
  `--fetch-ca` with a confirmation on the terminal) keeps only that one certificate.
- **Loopback only and host-gateway isolation.** Engines, SearXNG and the browser listen on
  `127.0.0.1` only. Engine, browser and sandbox containers disable rootless Podman's host-gateway
  loopback mapping (`pasta:--no-map-gw`, `--no-hosts`) so container workloads cannot reach host
  `127.0.0.1:7300..7307` via `host.containers.internal`. App containers run on the `ot-apps`
  Podman network. On Linux their MCP port is not published: core relays it from the rootless
  network namespace through a Unix socket, fronted by a 127.0.0.1 proxy that only forwards
  requests carrying the connection's app token. Where no rootless namespace exists (a remote
  Podman client) the port is published on a random loopback port instead, still guarded by the
  app token. Core is the only way in from outside.
- **Secrets** live in the age-encrypted vault, whose key is sealed with `systemd-creds`. App
  containers get their secrets as environment variables at start, and self-authored tools never
  get them.
- **No telemetry.** Nothing is reported to the project. Core contacts the project's own
  addresses in two cases: the release check, which is off by default, and the app catalog index,
  which is fetched whenever the catalog is listed. Other outbound connections (web search, link
  previews, connectors, push) are listed with their triggers in [privacy.md](privacy.md).
- **Air-gap mode** loads an nftables table that drops every packet the `opentruffle` UID sends
  outside loopback, RFC 1918, link-local and IPv6 ULA ranges. Rootless Podman runs under that UID,
  so engines and containers are covered. DNS and Tailscale's address range are dropped before
  those ranges are accepted. Core also disables web search, the frontier handoff, the app catalog,
  update checks and remote MCP connectors, and takes Tailscale down. A marker file is the single
  source of truth, so the rule survives reboots. The local network stays reachable
  ([privacy.md](privacy.md#air-gap-mode)).
- **Signed releases.** Release tarballs, manifests and the bootstrap `install.sh` are signed with
  minisign. Images are pinned by digest and Node by sha256. The app catalog index is also
  verified with minisign.

## 13. Operations

- **Updates** (`packages/server/src/updates.ts`): the daily release check is opt-in and never
  runs in air-gap mode; "Check now" asks even when daily checks are off. A newer release is
  downloaded and staged in the background with a "Downloading" Home card and a push, and "apply"
  starts `opentruffle-update.service` through polkit, which verifies the minisign signature as
  root, swaps the release and rolls back on failure. The outcome (`updates/last-result.json`)
  shows in Settings → System and `ot update status`.
- **Backups and restore** (`backup.ts`, `restore.ts`): a nightly `VACUUM INTO` snapshot plus an
  archive of adapters and the vault, 7 of each kept. Core cannot replace the database it has
  open, so `POST /api/system/restore` checks the snapshot (`PRAGMA quick_check`), stages it and
  exits; systemd starts core again, and the staged copy is swapped in before the database opens.
  The previous database is kept as `opentruffle.sqlite.pre-restore-<ts>`, and the outcome is
  served as `last_restore` so `ot restore` can confirm it took. With core down, `ot restore` does
  the same swap on the box itself.
- **Device status** (`system.ts`): engine health, free space under the data directory
  (`GET /api/system/storage`; low under 50 GiB, critical under 5 GiB, the same thresholds as
  `ot doctor`), and task-completion latency (p50, p90 and p99 of the finished runs of the last
  7 days per trigger), in Settings → System and `ot status`.
- **Remote access**: core runs `tailscale up` and `tailscale serve` for the owner's switch. A
  first sign-in that finishes after the switch answered is picked up by the status poll and a
  30-second reconcile (also at boot), which puts `serve` in place.

## 14. Testing without the hardware

No part of the test suite needs a Strix Halo box. Everything hardware-bound sits behind an
interface with a fake:

| Real thing | Stand-in for tests and development |
| --- | --- |
| llama-server, Gufo | `mock-llm`: the same HTTP shapes (chat with tool-call and reasoning deltas, JSON-schema output, embeddings, slots, LoRA adapters, metrics), YAML scenarios, deterministic feature-hashed embeddings so similar texts really are similar, fault injection (`X-Mock-Fault`), and a record mode that captures scenarios from a real engine |
| systemd units | `FakeSupervisor` and an injectable `systemctl` runner |
| Dream trainer | `FakeTrainer` (writes a stub adapter and metrics with a chosen gate outcome); the real trainer is tested on CPU with a tiny random model |
| Podman | The process runner for apps and the sandbox; container tests are opt-in |
| Speech models | A fake speech engine; sherpa-onnx itself runs on the CPU, so it also runs on macOS |
| Time | The kernel's fake `Clock` for schedulers, debouncing, expiry and Dream windows |
| External services | undici `MockAgent` fixtures; GreenMail and Radicale in the container tier |
| Push services | A local mock endpoint that decrypts the payload with the subscription keys |

The inference contract suite (`packages/inference/test/contract.ts`) runs the same assertions
against `mock-llm` in CI and against a real llama-server when `OT_ENGINE_URL` is set, so the mock
cannot drift from the engine unnoticed.

The cross-view end-to-end suite (`tests/e2e`, `pnpm test:e2e`) runs Playwright against the real
server with every package composed, `mock-llm` and the built PWA. The box is seeded with the
devworld (`packages/devworld`): a deterministic persona with months of email, Slack, calendar,
chats, memories, Home cards, media and two past Dream nights, generated from a fixed seed. Desktop
Chromium runs every journey and WebKit with an iPhone profile runs the ones tagged `@mobile`.

The same stack (`packages/devworld/e2e/stack.ts`) doubles as a demo:
`pnpm --filter @opentruffle/devworld stack` serves the seeded box on port 7480 (see
[development.md](development.md#the-devworld-demo-a-seeded-box)). The commands, ports and
environment variables of every test tier are in [development.md](development.md#tests).

Hardware verification runs with `pnpm test:hw` (`deploy/test/hw.sh`). It checks performance
baselines, the memory budget, LoRA serving, Dream training and recovery. The
[measurements](benchmarks.md#measured) cover one Strix Halo desktop.
