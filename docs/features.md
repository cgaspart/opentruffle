# Features

This document lists what opentruffle does, area by area, with the path of the code that does it.
Every item exists in the code on `main`. It describes behaviour, not quality: nothing here has run
on Strix Halo hardware or with the real model, and [status.md](status.md) says what is tested,
what is not built and where each feature falls short. For how to use the features see the
[user guide](user-guide.md), and for how they work inside see
[architecture.md](architecture.md).

## Conversation

Code: `packages/agent`, `packages/web/src/views/convo`.

- **One continuous Main thread** that never resets. When the context fills up, the oldest turns
  are summarised (the thresholds scale with the engine's context size and count Chinese, Japanese
  and Korean text correctly). Nothing is deleted: the model can search the history and expand any
  summary back into the original messages (`history_search`, `history_read`, `history_expand`).
- **Side chats** that branch off any message, plus hidden Bulletin (proactive) and System
  (maintenance) contexts that can message each other.
- **Streaming replies** over Server-Sent Events, with thinking summaries and tool calls (each with
  its app's icon) shown collapsed above the answer. A message sent while a reply is running is
  either **queued** or used to **steer** it. You can interrupt a reply.
- **Approvals** inline, by push notification and from the CLI (`ot approvals`) when a tool call
  needs your decision (see [Permissions and approvals](#permissions-and-approvals)). When an app
  needs setup or a new sign-in, the conversation shows the step inline (open the sign-in page,
  continue setup, reconnect) and the run picks up when it is done.
- **Attachments and vision**: paste images, videos and files. PDF and DOCX files are extracted to
  text, images go to the model's vision projector, and videos are captioned from keyframes and
  their transcript so they can be found by description later (video needs `ffmpeg` on the box).
- **Long-context jobs** (`long_context_job`, `packages/agent/src/long-jobs.ts`,
  `packages/inference/src/long-context.ts`): a question about material too large for one
  conversation slot (a book, a bundle of contracts, months of a thread) runs as a background job.
  Beyond one slot, core restarts the model once in a 1M-token long-context mode for that job and
  posts the answer back into the conversation. Settings → System lists the jobs.
- **Full-text search** across conversations with highlighted matches, citations with a Sources
  chip, quoted replies, and drafts that survive navigation.
- **Link previews** for links you type: core fetches the page for its title and description.
  Links the assistant writes are not fetched, and a reply never loads remote content: a remote
  image is shown as a link.
- **A restart does not lose a run.** A run cut off mid-way is retried once, and a run that was
  waiting starts after the restart. A tool call that had already started is reported to the retry
  as possibly done, so it is not repeated blindly.
- **The live connection repairs itself**: the PWA reconnects after 45 seconds of silence, and at
  once when it returns from 30 seconds or more in the background.

## Home feed

Code: `packages/proactive`, `packages/web/src/views/home`.

- A **proactive pipeline**: apps feed context items, a triage pass labels them, and a Bulletin run
  writes cards, notifies you or proposes an action. Bulletin runs are unattended, so anything
  they want to write through an app needs your approval or is refused, as
  [Permissions and approvals](#permissions-and-approvals) describes.
- **Typed cards**: text, media, now-playing player, live tracker, table, event, tiles, one-tap
  action, approval, link and mood board. **Live cards** re-poll a tool. Cards expire, an hourly
  curation pass keeps at most 12, and an expired card never takes one of those places.
- **Ask any card**: each card opens its own thread seeded with its context.
- **Built-in automations**: a morning briefing (08:30 by default, on by default) from the
  calendar, web search and your RSS, Atom and JSON feeds (the built-in "RSS & Atom feeds" app,
  managed from Settings → Schedules → Morning briefing); meeting prep before calendar events,
  with a "Join to take notes" button that starts meeting notes in one tap; a weekly review that
  also proposes automations for repeated manual work; research on each new connection; and
  reminders.
- **Your own schedules**: prompts on an interval, at times of day, once or by cron expression,
  with daily windows, allowed days and a gate tool that can skip a run without calling the model.

## Memory

Code: `packages/memory`.

- A **user profile, memories and behavioural insights**, written by a background reflector after
  conversations. Every insight change is recorded with its cause.
- **Four-way retrieval**: FTS5 keyword search, sqlite-vec semantic search, an entity-graph hop and
  a temporal filter, fused with reciprocal rank fusion. An optional cross-encoder reranker refines
  the result, and MMR keeps it diverse.
- **Add-only history with two time axes**: an update supersedes the old fact instead of
  overwriting it, so "what did I think in March?" works, and Settings → Memory can show what was
  true on any date.
- A correction sweeper, a weekly review, and full editing in Settings → Memory.

### The trust rule

Each memory write carries the trust of its source: you, the assistant, or outside content (mail,
chat, web pages, app results). **Content that arrives without you cannot overwrite or retire what
you said** (`packages/memory/src/trust.ts`).

The rule has a limit. It stops background ingestion from changing your memories. It does not stop
the assistant from saving, during a conversation with you, something it read in outside content:
a memory written in a run you started carries the assistant's trust even when the run had a web
page or an email in its context.

Outside content is also marked when it reaches the model. Recall, digests and other context are
placed in blocks that the system prompt describes as background written by the system, not as you
speaking, and text inside a block cannot close the block to pose as something you typed
(`packages/agent/src/context.ts`). This lowers the risk of a hostile email steering the
assistant; it does not remove it.

### Forgetting

Deleting a memory in Settings → Memory removes it and its earlier versions at once from the
memory store, the full-text and vector indexes, the entity links, the entity summaries written
from it, and the Map.

It does not reach:

- the conversation the memory came from, which stays in your history;
- **Dream lessons** already written from that conversation, and the lesson text stored beside
  each adapter;
- **trained adapters**. What an adapter learned cannot be removed from it. Resetting to the base
  model is the only way to drop it.

Deleting an insight retires it: it is no longer used, and its text stays in the insight history.

## Context map

Code: `packages/map`, `packages/web/src/views/map`.

- Everything the assistant knows (documents, conversations, memories, people, projects, events,
  images, videos and tables) projected with UMAP and clustered into labelled islands with
  recursive k-means. Cluster identities stay stable from one rebuild to the next.
- A sigma.js WebGL canvas with a breadcrumb, a leaf-level constellation of real items (images,
  video posters, tables, mood-board collages), an **All time / Now** toggle, search, and an
  **Ask** bar that highlights matches, moves the camera there and answers with citations. The
  canvas needs WebGL 2; without it the view shows a plain fallback.
- **Create on the Map**: "Start a project" gathers related items into a project from one sentence
  (`project_create`), and "Mood board" builds a board from the saved images that fit a
  description (`moodboard_create`, also a Home card).

## Dream

Code: `packages/dream`, `python/dream-trainer`.

- **Nightly learning.** When you have been idle inside the night window, the system writes
  **lessons** from the day's insight changes and lints them. Training requires at least 40 eligible
  lessons and 50,000 scored tokens. If either minimum is missed, history shows a skipped night
  with both counts and the lessons carry over. Once eligible, the system trains a QLoRA adapter
  on the core model by self-distillation in a ROCm PyTorch container.
- **The trainer runs without a network.** Its container is started with `--network none`, with
  the base model and the eval pack mounted read-only (`packages/dream/src/trainer-client.ts`).
- **Lesson lint** rejects lessons that copy the original answer (6-gram overlap), lessons that
  mention names or numbers that first appear after the moment they teach, and overlong lessons.
  It is a filter, not a guarantee: a paraphrase or a lowercase fact passes.
- **The promotion gate.** A candidate adapter is compared with the active one on 15 likelihood
  evals (from an eval pack the release ships and the installer verifies), IFEval and
  function-calling evals, and three personalization metrics, by paired bootstrap. It is promoted
  only when a personalization metric improves beyond twice its standard error and no capability
  or safety metric regresses beyond noise. A missing, non-finite or too-small result rejects the
  candidate (`packages/dream/src/gate.ts`).
- **Every adapter is kept.** Roll back to any night or reset to the base model. You can reject
  lessons, or review them before each Dream; a monthly consolidation night trains rejected
  lessons back out. The Dream gallery shows one orb per night, coloured by what it learned, with
  a first-person summary.
- **What stays on disk.** A night's training dataset, teacher cache and checkpoint are deleted
  when the night ends. Each adapter directory keeps the text of the lessons it was trained on.
- **Insights-only fallback**: if the install-time smoke test (`ot dream doctor`) fails or the eval
  pack is missing, Dream still curates insights but does not update weights, and the UI says why.
  Weight updates also need the `standard` or `lean` profile and engines the service can stop and
  restart. The service owner can [check the mode and run Dream locally](install.md#verify-dream-locally).

## Apps and tools

Code: `packages/apps`, `packages/connectors`, `packages/browser`, `packages/sandbox`.

- **Apps are MCP servers.** Foreground tools use streamable HTTP; background cycles print JSONL
  context on a schedule. Apps run as rootless Podman containers (read-only root filesystem, no
  capabilities, 512 MiB memory and 256 processes, images over 200 MiB refused) whose MCP port is
  never published (core relays it), or as local processes. An app from a git URL or an upload
  always runs in a container outside development mode; without Podman it is refused, not run on
  the host. Remote MCP servers connect with OAuth discovery, PKCE, client metadata documents
  (when the box has a public URL) and a DCR fallback.
- **The agent can reach every tool** through `tools_find` and `app_call`, without per-thread
  allowlists. That keeps the prompt prefix stable, so llama.cpp's prefix cache stays warm.
- **Built-in connectors**: Gmail and Google Calendar (with Contacts), IMAP/SMTP, CalDAV/CardDAV,
  Slack, Telegram, Discord, Spotify, Notion and GitHub (remote MCP), Home Assistant, Files and
  Obsidian folders, Alpha Vantage, arXiv, the Internet Archive, RSS & Atom feeds, Mercury
  (business banking, API token) and eBay (search, developer keyset). Home Assistant and Files
  work in air-gap mode; the others need the internet. Web search uses a local SearXNG by default,
  or Brave or Exa with a key.
- A **local browser** (agent-browser, Chromium, noVNC) in a container, with a persistent profile
  per site and no route to the box's loopback services. You sign in yourself through noVNC, and
  a profile you signed in with may only browse the sites you allowed (Settings → Browser).
  Bundled site skills cover a few flows (Robinhood, Kalshi, Booking.com, Uber, Uber Eats, Erewhon,
  AMC). They are marked **Unofficial**, and they drive real signed-in accounts, some of them
  financial.
- **Self-authored tools**: the assistant can write a Python tool, and creating one always needs
  your approval. A tool runs in a throwaway container with a read-only root filesystem, no
  capabilities, a 60-second limit, 1 GB of memory and one CPU. **The container has outbound
  network access unless air-gap mode is on**; it cannot reach the box's loopback services. A tool
  reaches other tools only through `ot.call_tool`, which allows a fixed list of built-ins
  (`web_search`, `web_fetch`, `memory_search`, `skill_read`, `tools_find`, `tool_run`) and your
  installed app tools, each through the permission gate, and it never receives credentials. One
  run may make at most 100 tool calls, send 5 notifications and emit 50 context items
  (`packages/sandbox/src/runner.ts`, `rpc.ts`). Settings → Tools lists the tools with their code.
- An **app SDK** for Python, an app template, and `ot apps create`, `validate` and `deploy`
  ([app-sdk.md](app-sdk.md)). An installed app can be **redeployed in place**
  (`ot apps deploy --update`, or Update in Settings → Apps), keeping its accounts, answers,
  secrets, schedules and data. A local folder is uploaded when core runs on another machine.
- **App updates**: container apps installed from the catalog or from an image tag are checked
  daily and updated without asking.
- An optional **frontier handoff** (`ask_frontier`, Anthropic or OpenAI key). It is off by
  default, asks before each use by default, and is blocked in air-gap mode.

## Permissions and approvals

Every tool call passes one gate (`evaluateGate` in `packages/agent/src/tools/gate.ts`), and every
decision is written to the audit log.

**The permission levels.** A new install starts with the global permission **Read only**. Each
connection follows the global setting until you give it its own: Read only, Read and write, or
Auto review.

**The rules, in the order the gate applies them:**

1. Installing or uninstalling an app and creating a self-authored tool always need your approval.
   So does each frontier handoff unless you changed that, and a long-context job started from a
   card.
2. A call that only reads is allowed.
3. A write is **refused**, not offered for approval, when the permission in effect is Read only.
4. **In a run nobody is watching, every remaining write needs your approval.** That covers
   Bulletin and other proactive runs, schedules, meeting notes and other worker runs, and Dream.
   For an app's tools you can lift this per connection with "Act on its own initiative". For
   built-in tools you cannot. Two things are exempt so the Home feed works: writing or removing a
   Home card, and sending you a notification.
5. A payment needs your approval even under Read and write, unless you set an auto-pay limit and
   the amount is under it.
6. Under Read and write, other writes run without asking. Under Auto review, a reviewer pass
   reads your notes for that connection and either allows the write or passes it to you.

**What counts as a write.** For an app's tool: anything not marked read-only, anything marked
destructive, and anything whose name contains "pay", "send", "purchase", "delete", "order" or
"transfer". For a built-in tool in a conversation with you: only a destructive call or a payment.
So in a conversation the assistant can save a memory or create a reminder or a schedule without
asking. In an unattended run those same built-in tools fall under rule 4.

**In the box browser** the gate classifies each action. Buttons and form submits are destructive
writes and are refused under Read only. In a conversation, following links, typing and choosing
from dropdowns are not gated; in an unattended run they fall under rule 4. Opening a page is a
read. A payment is recognised by the button's name, which is a heuristic with gaps: see
[status.md](status.md#apps-the-browser-and-payments).

**Approvals** appear inline in the conversation, as a Home card and as a push notification, and
can be answered from the CLI. A rejected approval becomes a signal for the reflector, so the
assistant learns what you do not want.

**Server tasks with sub-agents** (off by default in **Settings → Permissions → Server tasks**) let
the assistant delegate machine tasks — verified model downloads, Tailscale setup, scoped project
file edits/checks, named package installs and explicit host commands — to background sub-agents
behind a local host boundary. Only signed-in browser sessions and `admin` API keys can create,
approve, cancel or undo server tasks (MCP, Shortcuts, private chats and plain API keys cannot).
Routine authorized work (such as managed model downloads within your storage budget or edits inside
approved project folders) runs with zero extra prompts; new system changes ask once per task and
show a single progress card in Convo (`server_task_start`, `server_task_status`, `server_task_stop`
and `ot tasks`). See [server-tasks.md](server-tasks.md).

## Voice and meetings

Code: `packages/speech`.

- Speech-to-text with Parakeet-TDT-0.6B-v3, voice activity detection with TEN-VAD, and
  text-to-speech with Kokoro-82M. All three run on the CPU with sherpa-onnx, so they do not
  compete with the model for the GPU, and audio is not sent off the box.
- Dictation in the composer, optional spoken replies, and **meeting notes** from the microphone
  or from a shared browser tab (`getDisplayMedia`), with a live transcript and a summary.
- Meeting recordings are kept as attachments. The app cannot delete them yet.

## Clients and APIs

Code: `packages/web`, `packages/server`, `packages/cli`.

- An **installable PWA** for iOS, macOS, Windows and Linux, with Web Push in the Declarative Web
  Push format, a `+` quick menu and onboarding. It updates itself through its service worker,
  separately from box updates.
- An **OpenAI-compatible API**: `/v1/models`, `/v1/chat/completions` and `/v1/embeddings`
  (also at `/if2/v1/*`), served by the local engines.
- An **MCP server** at `/mcp` so Claude Code, Codex and other agents can talk to the box
  (`convo_send`, `convo_history`, `memory_search`, `memory_write`, `home_cards`,
  `schedule_create`).
- **iOS Shortcuts** endpoints (`/api/shortcuts/ask`, `/api/shortcuts/summary`).
- The **`ot` CLI**: a conversation REPL and one-shot JSON with stable exit codes, approvals,
  `ot infer` (the model directly, with image input), apps and connections, models, doctor,
  profiles, air-gap, remote access, backups and restore, updates, keys and devices.
  [Agent skills](agent-skills/README.md) and [`llms.txt`](llms.txt) are included for coding
  agents; `ot load all` installs them into Claude Code or Codex, and Settings → Coding agents
  shows the commands for your box.

## Sign-in and devices

Code: `packages/server/src/auth`, `packages/server/src/routes/auth.ts`.

- **Sign-in** with a passphrase (hashed with argon2id), passkeys (WebAuthn) and 10 single-use
  recovery codes. Recovery codes and API keys are shown once. Stored credentials for services can
  be replaced or removed but never read back.
- **Sessions** last 30 days and extend with use. Changing credentials or security settings needs
  a sign-in within the last 10 minutes.
- **Scoped API keys.** `infer`, `mcp` and `shortcuts` are limited to their endpoints. `api`
  covers the app's own routes, including approving tool calls. `admin` is needed for credentials,
  settings, secrets, apps, permissions, profiles, Dream controls, updates, backup, restore, logs
  and factory reset (`CREDENTIAL_ROUTE_KEYS` in `packages/shared/src/api.ts`).
- **Signing out takes effect at once.** Signing out, removing a device, changing the passphrase,
  using a recovery code or revoking an API key ends that device's live streams, and any box-browser
  sign-in window it has open, within seconds and stops its push notifications. Notifications have to be turned on
  again after signing back in.
- **Restore keeps revocations.** After a restore through core, devices, API keys and passkeys
  revoked since the backup stay revoked. The passphrase and recovery codes go back to what they
  were at the time of the backup ([install.md](install.md#restore) has the exceptions).
- **Adding a device.** The pairing QR code contains only the box's address. Signing in on the new
  device still needs the passphrase or a passkey. A new CLI client trusts the box's LAN
  certificate by its SHA-256 fingerprint (`ot login --ca-fingerprint` or `--fetch-ca`).
- **Sign-in attempts** are limited to 10 a minute per client address. There is no lockout.

## Privacy and operations

Code: `deploy/`, `packages/server`, `packages/notify`, `packages/ambient`.

- **No telemetry.** Nothing is reported to the project. The box does make outbound connections,
  some of them on a fresh install (web search, the morning briefing, link previews, the app
  catalog index); [privacy.md](privacy.md) lists every one and what starts it.
- **Air-gap mode**: nftables drops every packet the `opentruffle` user sends to anything other
  than loopback and private ranges, including DNS. Containers are included. The local network
  stays reachable. Turning it on also turns off remote access. A verify panel shows the drop
  counters and runs a test connection.
- A **credential vault** encrypted with age, its key sealed with `systemd-creds` (to the TPM when
  there is one).
- **Remote access** through `tailscale serve` (Headscale works too), or the LAN at
  `https://opentruffle.local:7443` with a name-constrained local CA. Settings → Remote access
  offers the CA for download with its fingerprint, and core reloads a reissued LAN certificate
  without a restart.
- **Engine profiles**: `standard` (llama.cpp Vulkan, Q6), `lean` (Q4, no reranker), `turbo`
  (Gufo, Dream adapters inactive) and `max` (Gufo with Qwen3.8-Flash-Next, Dream off). Switching
  rolls back if the new engines fail.
- **Signed updates** with automatic rollback: "Check now", a background download with a Home
  card and a push, and the last outcome in Settings → System and `ot update status`. Updates
  only move forward on their own.
- **Backups and restore**: a nightly backup of the database, the adapters and the vault (the last
  7 are kept), restore from a backup (`ot restore`, through core when it is reachable), factory
  reset, and a data export. Backups are not encrypted and stay on the same disk
  ([install.md](install.md#backups)).
- **`ot doctor`**: engine health, a benchmark, a tool-call canary and a KV memory check.
- **Device status** in Settings → System and `ot status`: engines, free disk space, and how long
  finished tasks took (p50, p90 and p99 per trigger over the last 7 days).
- **Removing an app or account keeps what it brought in** until you choose Delete data
  (`ot apps forget`, `ot connections forget`).
- **Notifications** by Web Push, a Telegram bot or ntfy, with quiet hours. **Ambient light**
  (WLED or a Home Assistant light) shows whether the assistant is idle, thinking, needs attention
  or is dreaming.
