# Open-source building blocks

Design notes from 2026-12-08, written while the stack was being chosen. They record why the project uses what it uses; they are not maintained, and the versions will be out of date.

Versions were checked against the npm, PyPI and GitHub release APIs on that date, and star counts and repository activity are what GitHub showed then. Some of the context comes from web articles, many of them vendor blogs, so read it as directional only. Descriptions of other projects are a reading of their public documentation on that date. Nothing here was tested by this project unless it says so.

**Recommendation: a TypeScript core on Node 26 LTS (26.14.0), with Bun 1.4.5 an optional runtime.** Most of this space is TypeScript and still very active:
- The two leading always-on agents, OpenClaw and NanoClaw, are both TypeScript.
- The pi harness and the MCP SDK v2 are TypeScript.
- So are the most capable messaging, browser and email libraries (Playwright, agent-browser, Baileys, grammY, ImapFlow).

**Lightest robust stack:**
- **Agent harness:** pi (`@earendil-works/pi-agent-core` / `pi-ai` 1.8.0, MIT), or the Vercel AI SDK (`ai` 7.1.1). The Claude Agent SDK is an optional backend.
- **HTTP server:** Hono 4.13.23.
- **Storage:** a single SQLite file holding everything:
  - Markdown-file memory, indexed with FTS5, vectors and a temporal facts table.
  - Vectors via `sqlite-vec` 0.1.9 or `@lancedb/lancedb` 0.42.1.
  - An optional embedded graph via `@ladybugdb/core` 0.23.1.
- **Scheduler:** croner 11.1.0, with durable job rows in SQLite.
- **MCP:** `@modelcontextprotocol/server` and `/client` 2.4.0, targeting spec revision 2026-07-28.
- **Notifications:** Web Push from a PWA (`web-push` 4.0.0) first; native APNs (`apns2` 14.0.0) later.
- **Remote access:** Tailscale 1.106.4, or Headscale 0.29.8 if you want to run the control server yourself.
- **Speech:** sherpa-onnx 2.0.3 (Node bindings) running Parakeet-TDT-0.6B-v3 for speech-to-text and Kokoro-82M or Pocket TTS for speech output.
- **Graph view:** sigma 4.0.6 with graphology 0.26.0.

Python is only worth adding as a sidecar if you specifically need Graphiti, Hindsight or Pipecat.

**Existing projects to build on or set yourself apart from:**
- **OpenClaw:** 396k stars, v2026.12.4. Heavy (roughly 500k lines of code, according to NanoClaw's README), with native companion apps.
- **Hermes Agent** (Nous Research): Python, v0.23.6. Its focus is a learning loop.
- **NanoClaw:** v2026.11.0. Minimal, with one container per agent.
- **nanobot** (HKUDS): Python, v0.5.0, with a web UI.
- **Coco:** a proactive observer agent built on pi.

None of these trains the model on the device overnight or ships as an appliance with its own app. That combination is what the commercial product this project is modelled on, Deepshard's Truffle One, is sold on. The open gap is a box that installs in one step, is designed for the phone first, has inspectable memory and a knowledge-graph view, and acts proactively under policy limits.

## Existing always-on personal agent projects

Deepshard's Truffle One is a closed commercial appliance. This project has not used or tested one; what it knows about it comes from Deepshard's public materials.

**Open-source projects to build on or differ from:**

1. **openclaw/openclaw** (TypeScript, MIT, about 396k stars, latest v2026.12.4 on 2026-12-07; npm `openclaw@2026.12.4`; Node 24.16+ or 26.1+).
   - Architecture: one Gateway daemon (WebSocket JSON, 127.0.0.1:18789) that owns 20+ channels (Baileys for WhatsApp, grammY for Telegram, Slack, Discord, Signal, iMessage), plus native macOS, iOS, Android and watchOS node apps.
   - Memory is plain Markdown files plus one SQLite index (FTS5 BM25 + optional sqlite-vec hybrid search, MMR ranking).
   - Background features: dreaming/consolidation, standing intents (event-triggered prospective memory) and a single GatewayScheduler with durable deadlines.
   - Run by the OpenClaw Foundation (501c3). Trade-offs for this project, as its documentation described it on that date: a very large codebase; an update check and telemetry that are on by default; tools that run on the host unless sandboxing is set up.
2. **NousResearch/hermes-agent** (Python, MIT, about 269k stars, v0.23.6 on 2026-12-02).
   - Learning loop: auto-created and self-improving skills, MEMORY.md and USER.md, FTS5 session search with LLM summaries.
   - Built-in cron that delivers to any platform; one gateway process (Telegram, Discord, Slack, WhatsApp, Signal); Desktop app; MCP; six terminal backends (local, Docker, SSH, Modal, Daytona, Vercel Sandbox).
3. **nanocoai/nanoclaw** (TypeScript, about 31k stars, v2026.11.0 on 2026-11-20).
   - Small single-process host; each agent runs in its own Docker container.
   - Uses the Claude Agent SDK by default, with Codex, OpenCode or Cursor optional.
   - A credential gateway injects keys so agents never hold them; scheduled tasks use script gates so the LLM is not woken when there is no work.
   - Philosophy: customize by forking the code. Its setup flow defaulted to creating a free account on that date.
4. **HKUDS/nanobot** (Python, about 50.6k stars, v0.5.0 on 2026-12-07; PyPI `nanobot-ai`): a lightweight Python gateway with a polished WebUI and TUI.
5. **collaborative-agents/coco** (TypeScript, v0.2.0, Nov 2026): a proactive desktop agent. An always-on Observer agent watches your screen context and an Execution agent built on pi acts. The closest of these to learning from the user's activity.
6. Others:
   - aspasskiy/GoGogot: an OpenClaw alternative in Go, v0.1.1.
   - leon-ai/leon: 17.7k stars, infrequent releases.
   - khoj-ai/khoj: 38k stars, last push Aug 2026.
   - open-webui: a chat UI, not an agent box.
   - openinterpreter/01: no activity since 2024.
   - volcengine/OpenViking: a context database, 43k stars.

**Where to differ:**
- On-device learning or personalization.
- An appliance-grade one-command install with a PWA as the main UI.
- Inspectable memory with a graph view.
- Proactivity under policy limits with approvals.
- Security-first isolation (the NanoClaw lesson), without OpenClaw's size.

Source: https://github.com/openclaw/openclaw ; https://docs.openclaw.ai/concepts/architecture ; https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory-architecture.md ; https://github.com/NousResearch/hermes-agent ; https://github.com/nanocoai/nanoclaw ; https://github.com/HKUDS/nanobot ; https://github.com/collaborative-agents/coco

## Backend language choice

**Recommendation: a TypeScript core.**

Evidence:
- The two largest TypeScript personal-agent projects (OpenClaw, NanoClaw) and the dominant minimal harness (pi, 126k stars) are TypeScript.
- MCP SDK v2 is TypeScript-first.
- The best messaging, browser and email libraries are JavaScript: Baileys 7.1.1, grammY 1.48.0, discord.js 14.28.1, ImapFlow 2.12.2, Nodemailer 10.6.4, tsdav 2.5.2, Playwright 1.65.2, agent-browser 0.45.0, Stagehand 4.5.0.
- One language serves both the PWA frontend and the backend, and Web Push, Service Worker and VAPID code is native to JavaScript.
- sherpa-onnx ships Node bindings, so speech does not force Python.

Runtime:
- Node 26.14.0 LTS ('Lithium'), or 24.23.0 LTS ('Krypton'). OpenClaw advises 24.22.1+ or 26.12.1+ for security.
- Bun 1.4.5 is good for fast startup and its built-in bun:sqlite; native-addon compatibility is the risk. Write to Hono so either runtime works.

Python is stronger for:
- Memory research libraries: graphiti-core 0.32.1, Hindsight, cognee 1.6.12, mem0ai 2.2.1.
- Real-time voice: pipecat-ai 1.18.0, livekit-agents 1.9.1.
- MLX on Apple Silicon: mlx-audio 0.6.9, parakeet-mlx 0.8.0.
- Python frameworks: pydantic-ai 2.79.0, agno 3.3.1, langgraph 1.2.25.

Run Python only as an optional sidecar reached over HTTP or MCP.

Rust and Go are best kept for single-binary sidecars (agent-browser is Rust; ntfy, Tailscale and Headscale are Go). GoGogot shows a Go agent is feasible, but the LLM, agent and integration ecosystems are much thinner.

Source: https://registry.npmjs.org ; https://pypi.org ; https://nodejs.org/dist/index.json ; https://github.com/oven-sh/bun/releases ; https://github.com/earendil-works/pi

## Agent frameworks / runtimes (lightest robust picks)

**TypeScript:**
- **pi:** `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` 1.8.0, MIT, 126k stars, released 2026-12-03.
  - Minimal harness with a unified multi-provider LLM API, agent loop, extensions and skills, and RPC/JSON modes.
  - It is the harness behind OpenClaw and Coco. Note the package scope moved from `@mariozechner/*` (0.73.x, old) to `@earendil-works/*`.
- **Vercel AI SDK:** `ai` 7.1.1 (2026-12-04). Thin streaming, tool calling and providers; good if you want to own the loop.
- **Mastra:** `@mastra/core` 1.87.0 (30k stars). Full-featured (workflows, memory, evals) but heavier.
- **OpenAI Agents JS:** `@openai/agents` 0.23.1, still pre-1.0.
- **Claude Agent SDK:** `@anthropic-ai/claude-agent-sdk` 0.3.337 (Python `claude-agent-sdk` 0.2.190). Powers NanoClaw's per-container agents and gives Claude Code's tools.
- **LangGraph.js:** `@langchain/langgraph` 1.7.7.

**Python:** pydantic-ai 2.79.0 (typed, durable execution), agno 3.3.1, langgraph 1.2.25, google-adk 2.16.0, strands-agents 1.69.0, crewai 1.15.50. smolagents 1.26.0 is stale (last release May 2026).

**Recommendation:** pi-agent-core plus pi-ai, or the `ai` SDK, as the loop. Allow pluggable runtimes, the way OpenClaw's agent-runtime layer does (embedded harness, Claude CLI, Codex app-server, ACP).

**Local model serving:** ollama (189k stars), llama.cpp, mlx-lm, LocalAI.

Source: https://github.com/earendil-works/pi ; https://github.com/openclaw/openclaw/blob/main/docs/concepts/agent-runtimes.md ; https://www.diagrid.io/blog/ai-agent-frameworks ; npm/PyPI registry queries 2026-12-07

## Long-term memory systems

**State of the field (Dec 2026):**
- **Files-first designs are winning for personal agents.**
  - OpenClaw Memory Core: Markdown plus one SQLite index; FTS5 + vector hybrid; background "dreaming" curation; provenance-gated writes; a user model; standing intents.
  - Hermes: MEMORY.md and USER.md plus FTS5 session search.
  - tigerless-labs/agent-memory (4k stars): Markdown as the source of truth with a SQLite cache, and sleep-time consolidation.
  - volcengine/OpenViking (43k stars, v0.5.8 on 2026-12-07): a viking:// virtual filesystem with L0 abstract / L1 overview / L2 detail tiers.
- **hindsightai/hindsight** (MIT, about 65k stars, v1.3.1 on 2026-12-02; PyPI `hindsight-client` 1.3.1): retain/recall/reflect, top LongMemEval claims, one Docker image with embedded Postgres, MCP server. The strongest drop-in memory server.
- **getzep/graphiti** (Apache-2.0, 33k stars, `graphiti-core` 0.32.1 on 2026-11-24): temporal knowledge graph. v0.32.1 removed the Kuzu driver; it now supports Neo4j, FalkorDB / `falkordblite` (embedded) and the new embedded "Relate" driver. LLM-heavy ingestion, Python only.
- **mem0** (70k stars; Python `mem0ai` 2.2.1, npm `mem0ai` 3.3.1, last release Sept 2026): graph memory was reportedly removed from the open-source SDK in v3.
- **cognee** 1.6.12 (active).
- **Letta** 0.34.12: the repo is quieter (last push Oct 2026), and development has moved to letta-code.

**Recommendation (lightest):**
- Own the memory layer in TypeScript: Markdown files (USER.md, MEMORY.md, daily journal), a SQLite FTS5 + vector index, and a `facts(subject, predicate, object, valid_from, valid_to, source)` table for temporal truth.
- Run a nightly consolidation job.
- Optionally use the Hindsight container through MCP or HTTP when you need better recall.

Source: https://github.com/openclaw/openclaw/blob/main/docs/concepts/memory-builtin.md ; https://github.com/hindsightai/hindsight ; https://github.com/getzep/graphiti/releases ; https://github.com/volcengine/OpenViking ; https://github.com/tigerless-labs/agent-memory ; https://kxdevelopers.com/blogs/best-ai-agent-memory-libraries-2026 ; https://atlan.com/know/best-ai-agent-memory-frameworks-2026/

## Local vector / graph stores

**Vectors:**
- **sqlite-vec** 0.1.9 (npm and PyPI, Apache-2.0). Used by OpenClaw, but it stalls: the last tag is v0.1.10-alpha.4 from May 2026, with 256 open issues.
- **@lancedb/lancedb** 0.42.1 (Python `lancedb` 0.42.1, Rust, very active). Embedded, disk-based, hybrid FTS; best if your corpus grows large or includes images.
- **@sqliteai/sqlite-vector** 1.2.0. GitHub lists it as Apache-2.0; verify the license.
- **SQLite drivers:** better-sqlite3 13.2.0, node:sqlite (built in), bun:sqlite, `@electric-sql/pglite` 0.6.2 if you want Postgres in WASM.
- **Avoid for a single box:** Qdrant, Chroma (chromadb 1.5.9 Python stale since May), Milvus.

**Graph:**
- **Kùzu is archived** (kuzudb/kuzu archived; last release 0.11.3, Oct 2025).
- Its maintained fork is **LadybugDB** (MIT; Python `ladybug` 0.23.1, npm `@ladybugdb/core` 0.23.1, Rust `lbug`; released 2026-11-29). Embedded Cypher with built-in vector and FTS, plus a WASM build.
- **FalkorDB** server (Redis module) or `falkordblite` 0.13.1 embedded (Python).
- Neo4j (`neo4j-driver` 6.3.2) is too heavy for this box.

**Recommendation:** SQLite (FTS5 + sqlite-vec) as the single store. Add LadybugDB only if you need multi-hop graph queries; otherwise a graph can be edges in SQLite tables, rendered client-side.

Source: https://github.com/asg017/sqlite-vec/releases ; https://github.com/lancedb/lancedb ; https://github.com/kuzudb/kuzu ; https://github.com/LadybugDB/ladybug ; https://github.com/FalkorDB/FalkorDB

## Proactive / scheduled agents

**Patterns proven in 2026 projects:**
- **OpenClaw:** one GatewayScheduler on a single host timer. Deadlines are stored durably and schedules are rebuilt at startup; after sleep each due job runs once; missed ticks are coalesced and runs never overlap.
- **OpenClaw:** heartbeat events, plus "standing intents": event-conditioned triggers stored in SQLite, distinct from clock-based cron.
- **NanoClaw:** scheduled tasks with "script gates", cheap scripts that decide whether to wake the LLM at all (a key cost saver).
- **Hermes:** natural-language cron with delivery to any channel.
- **Coco:** an always-on observer agent that proposes help.

**Libraries:**
- croner 11.1.0 (2026-12-05): zero-dependency, time-zone aware, runs on Node, Bun and Deno. The lightest option; pair it with a SQLite `jobs` table for durability.
- node-cron 4.6.0: older.
- pg-boss 12.41.0: only if Postgres.
- BullMQ 6.7.13: needs Redis; skip.
- Durable workflows if needed: `@dbos-inc/dbos-sdk` / `dbos-transact-ts` (Postgres), temporalio (too heavy), trigger.dev, inngest.

**Recommendation:** croner plus SQLite job and intent tables. Add an event bus that ingests email, calendar and message events and evaluates standing intents, and a cheap pre-filter (rules or a small model) before waking the main model.

Source: https://docs.openclaw.ai/concepts/architecture ; https://github.com/openclaw/openclaw/blob/main/docs/concepts/standing-intents.md ; https://github.com/nanocoai/nanoclaw ; https://github.com/NousResearch/hermes-agent

## MCP and other tool protocols

**MCP spec:** the current revision is **2026-07-28**; no later revision was found.
- Stateless request/response core: each request carries its version and capabilities, so servers can sit behind ordinary load balancers.
- Roots, Sampling and Logging are deprecated.
- Tasks moved out of the core into an extension; MCP Apps is an official extension.
- Authorization hardening: RFC 9207 issuer validation; client metadata documents replace Dynamic Client Registration.
- A minimum 12-month deprecation window.

**SDKs:**
- TypeScript v2 is split into `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/client` 2.4.0, `/core`, `/node` 2.1.2, `/server-legacy`, and `/codemod` (all 2026-10-23). The v1 line is `@modelcontextprotocol/sdk` 1.32.2.
- `@modelcontextprotocol/ext-apps` 2.0.4 (MCP Apps UI); `@modelcontextprotocol/inspector` 2.18.0.
- Python: `mcp` 2.3.0, `fastmcp` 4.2.7.

**Other protocols:**
- A2A reached v1.0 around March 2026, has 150+ organizations, and is reportedly moving to the Agentic AI Foundation. It is for agent-to-agent work and unnecessary for a single-user box.
- AG-UI (CopilotKit) is an event protocol for streaming from agent to UI; optional for the PWA.
- ACP (Agent Client Protocol) is used by OpenClaw to drive external agent CLIs such as Codex.
- Skills (SKILL.md folders) are the de facto way to package procedures, used by OpenClaw/ClawHub, Hermes and NanoClaw.

**Recommendation:** expose the box's own capabilities as an MCP server (v2 SDK, stateless HTTP) and consume third-party MCP servers. Support SKILL.md skills.

Source: https://modelcontextprotocol.io/specification/2026-07-28/changelog ; https://blog.modelcontextprotocol.io/posts/2026-07-28/ ; https://github.com/modelcontextprotocol/typescript-sdk/releases ; https://linuxfoundation.org/press/a2a-protocol-surpasses-150-organizations-lands-in-major-cloud-platforms-and-sees-enterprise-production-use-in-first-year ; https://axios.com/2026/08/17/a2a-agentic-ai-foundation-open-ai-standards

## App integrations (email, calendar, messaging, files, browser)

**Email:**
- `imapflow` 2.12.2 (IMAP IDLE for push-like new-mail events) and `nodemailer` 10.6.4 for sending.
- Gmail and Google Workspace effectively need OAuth (the Gmail API) rather than basic auth.
- `openclaw/gogcli` v0.48.3 (Go CLI for Google Workspace, 8.6k stars) is a ready tool an agent can call.
- Community MCP servers: cldt-fr/imap-mcp, bitfireAT/davmcp (CalDAV), dominik1001 caldav-mcp. All are small; vet them before use.

**Calendar:** `tsdav` 2.5.2 (CalDAV/CardDAV: iCloud, Fastmail, Nextcloud, Radicale), plus the Google Calendar API through OAuth.

**Messaging:**
- `grammy` 1.48.0 (Telegram, the easiest and official).
- `baileys` / `@whiskeysockets/baileys` 7.1.1 (unofficial WhatsApp Web; ban risk).
- `discord.js` 14.28.1.
- signal-cli for Signal.
- On macOS, iMessage only via local bridges.
- OpenClaw's channel adapters are a good reference.

**Browser automation:**
- `playwright` 1.65.2 (npm) / 1.65.3 (PyPI).
- `@playwright/mcp` 0.0.86 (40k stars).
- vercel-labs `agent-browser` 0.45.0: a Rust CLI built for agents, 55.8k stars; lightweight and token-efficient.
- `@browserbasehq/stagehand` 4.5.0.
- `browser-use` 1.0.11 (Python, 123k stars).

**Files and docs search:** `@tobilu/qmd` 2.9.0 (tobi/qmd, a local hybrid search CLI with 31.9k stars). Note that OpenClaw removed its QMD memory backend in favor of its builtin engine.

**Broad connectors, if needed:** Composio (SaaS), Activepieces (about 400 MCP servers, self-hostable), n8n (fair-code).

**Recommendation:** Telegram plus the PWA as the first channels. Use IMAP/SMTP and CalDAV with OAuth for Google. Use agent-browser or Playwright MCP inside a sandbox container.

Source: https://github.com/openclaw/gogcli ; https://github.com/vercel-labs/agent-browser ; https://github.com/microsoft/playwright-mcp ; https://github.com/tobi/qmd ; https://dev.to/hamzok/open-source-mcp-servers-for-email-and-calendar-management-2k7p ; https://github.com/bitfireAT/davmcp ; npm registry queries

## Push notifications to iOS / desktop (PWA web push vs native)

**PWA Web Push** (recommended first):
- Standard VAPID Web Push from your own server with `web-push` 4.0.0 (npm, 2026-11-06; a new major release) or `pywebpush` 2.5.0.
- iOS 16.4+ supports it for **Home Screen web apps only**, with no Apple Developer account needed.
- iOS 18.4 added Declarative Web Push: the payload carries the notification, so no Service Worker is needed to display it, and `window.pushManager` is available.
- iOS 26 opens every Home Screen site as a web app by default; the permission prompt appears only after the user taps something inside the installed app.
- Limits on iOS:
  - no silent or background push; every push must show a notification
  - no Background Sync or Fetch
  - no action buttons or images, per reports
  - a reported bug where tag-based replacement does not work
- Works on macOS Safari, Chrome and Firefox desktop. Delivery goes outbound from the box to Apple's or the browser's push service, so it works even when the phone is off the tailnet.
- Requires an HTTPS origin, which Tailscale Serve's *.ts.net certificates provide.

**Native app:**
- Talk to APNs directly with your own .p8 key via `apns2` 14.0.0 or `@parse/node-apn` 8.2.0. This needs the $99/year Apple Developer Program and building and signing the app (for example with Expo; `expo-notifications` 58.1.11).
- You gain silent and background push, actionable notifications, Live Activities and reliability.
- OpenClaw ships native iOS, macOS and watchOS node apps.

**ntfy** (v2.38.3, 36k stars): ideal for Android and desktop. Its iOS app needs instant delivery forwarded through the upstream ntfy.sh server (APNs relay), self-hosted iOS delivery is otherwise poll-based, and UnifiedPush does not work on iOS. Gotify (16k) is Android and web only.

**Recommendation:** start with the PWA plus Declarative Web Push. Keep a channel abstraction so Telegram or ntfy can be fallbacks, and add a native app only when you need actionable or silent push.

Source: https://webkit.org/?p=16535 ; https://developer.apple.com/videos/play/wwdc2025/235 ; https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers ; https://documentation.onesignal.com/docs/en/web-push-for-ios ; https://docs.ntfy.sh/known-issues/ ; https://docs.ntfy.sh/subscribe/pwa/ ; https://bugs.webkit.org/show_bug.cgi?id=319860

## Remote access

**Options:**
- **Tailscale** v1.106.4 (2026-12-04): the simplest option, with WireGuard, MagicDNS, `tailscale serve` HTTPS certificates (which satisfy the PWA and Web Push HTTPS requirement) and Funnel for public webhooks.
- **Headscale** v0.29.8 (46.6k stars): a self-hosted Tailscale control server, for no dependency on a third party.
- **NetBird** v0.84.1 (31.6k stars): a fully open-source alternative that includes a self-hostable control plane.
- **Pangolin** (fosrl, 24k stars): a self-hosted tunneled reverse proxy.
- **Cloudflare Tunnel** (cloudflared): only for endpoints that must be public, such as OAuth callbacks and inbound webhooks.

**Security:** OpenClaw's model is a reference. It binds to loopback by default, auto-approves only loopback device pairing, requires explicit approval for tailnet and LAN devices, and supports optional TLS pinning.

**Recommendation:** Tailscale (with an option for Headscale) plus a loopback-bound gateway, device pairing, and Funnel or a Cloudflare tunnel only for webhook routes.

Source: https://github.com/tailscale/tailscale/releases ; https://github.com/juanfont/headscale ; https://github.com/netbirdio/netbird ; https://github.com/fosrl/pangolin ; https://docs.openclaw.ai/concepts/architecture

## Local speech pipeline

**Speech-to-text:**
- **NVIDIA Parakeet-TDT-0.6B-v3:** CC-BY-4.0, 25 European languages, about 6.3% WER, extremely fast on CPU and GPU.
- **Moonshine:** `moonshine-voice` 0.1.6 (Nov 2026; moonshine-ai/moonshine, 11.7k stars). Tiny, low-latency, on-device. English models are MIT; other-language weights use a community license.
- **Whisper large-v3-turbo:** for broad multilingual coverage, through WhisperLiveKit 0.2.28 (streaming, diarization, OpenAI-compatible API). faster-whisper 1.2.1 has had no release in over a year.
- **On Apple Silicon:** `parakeet-mlx` 0.8.0, `mlx-audio` 0.6.9, or FluidAudio (Swift/CoreML) for native apps.
- **Runtime:** `sherpa-onnx` 2.0.3 (2026-11-22, 16.5k stars) has Node, Python, Go, Rust, Swift and Android bindings and runs Parakeet, Moonshine, Whisper, VAD, Kokoro and Piper. The best fit for a TypeScript core.

**Voice activity detection:** `silero-vad` 6.3 (2026-11-23).

**Wake word:** openWakeWord 0.6.0 is stale (2024). sherpa-onnx keyword spotting is the maintained alternative.

**Text-to-speech:**
- **Kokoro-82M:** Apache-2.0, CPU-friendly, fixed voices. Use `kokoro-onnx` 0.6.1 or sherpa-onnx; the hexgrad/kokoro repo itself has been quiet since Aug 2025.
- **Kyutai Pocket TTS:** `pocket-tts` 4.0.1, 10.5k stars. CPU-sized, with a voice-cloning variant and a no-cloning variant.
- **Piper:** moved to OHF-Voice/piper1-gpl v1.9.0 (2026-12-03, now GPL); rhasspy/piper is archived.
- **Chatterbox:** 28.5k stars, higher quality, needs a GPU.

**Real-time voice orchestration (Python):** pipecat-ai 1.18.0, livekit-agents 1.9.1.

**Recommendation:** sherpa-onnx with Parakeet v3, Silero VAD and Kokoro (or Pocket TTS), driven from Node. Accept voice notes through the PWA and Telegram first, and add full-duplex voice later.

Source: https://northflank.com/blog/best-open-source-speech-to-text-stt-model-in-2026-benchmarks ; https://localaimaster.com/blog/best-local-speech-to-text-models ; https://github.com/k2-fsa/sherpa-onnx ; https://github.com/moonshine-ai/moonshine ; https://github.com/kyutai-labs/pocket-tts ; https://github.com/OHF-Voice/piper1-gpl ; https://github.com/QuentinFuxa/WhisperLiveKit ; https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3

## Knowledge-graph visualization

**Libraries:**
- **sigma** 4.0.6 (2026-11-10; jacomyal/sigma.js, 12.3k stars) with **graphology** 0.26.0 (data model and algorithms, including ForceAtlas2 layout and Louvain communities), and `@react-sigma/core` 6.0.0. WebGL that handles thousands to tens of thousands of nodes. The best default for an Obsidian-style memory graph in a PWA, including on mobile.
- **cosmos.gl:** `@cosmos.gl/graph` 3.6.1 (repo cosmosgl/graph; the older `@cosmograph/cosmos` 2.6.1). GPU force layout for more than 100k nodes.
- **react-force-graph** 1.48.4 / **3d-force-graph** 1.80.3 (2D, 3D and VR; eye candy, heavier).
- **cytoscape** 3.35.0: analysis and compound graphs, less performant at scale.
- **LadybugDB** has WASM bindings if you want to run Cypher in the browser.

**Recommendation:** sigma 4 plus graphology, fed from the SQLite entity, relation and fact tables, with time-slider filtering on valid_from and valid_to.

Source: https://github.com/jacomyal/sigma.js ; https://github.com/cosmosgl/graph ; https://github.com/vasturiano/react-force-graph ; https://github.com/cytoscape/cytoscape.js ; npm registry queries

## Recommended lightest stack with versions

**Runtime:** Node 26.14.0 LTS (or 24.23.0 LTS); Bun 1.4.5 optional.

**Core server and storage:** `hono` 4.13.23, `@hono/node-server` 2.1.11, `zod` 4.6.7, `drizzle-orm` 0.45.4, `better-sqlite3` 13.2.0 (or node:sqlite / bun:sqlite).

**Memory index:** `sqlite-vec` 0.1.9 (fallback `@lancedb/lancedb` 0.42.1); optional `@ladybugdb/core` 0.23.1 for an embedded graph.

**Agent loop:** `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai` 1.8.0, or `ai` 7.1.1. Optional runtime: `@anthropic-ai/claude-agent-sdk` 0.3.337.

**MCP:** `@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.4.0 (spec 2026-07-28).

**Scheduling:** `croner` 11.1.0.

**Push:** `web-push` 4.0.0 (PWA plus Declarative Web Push); later `apns2` 14.0.0 for a native app; ntfy v2.38.3 for desktop and Android.

**Integrations:** `imapflow` 2.12.2, `nodemailer` 10.6.4, `tsdav` 2.5.2, `grammy` 1.48.0, `baileys` 7.1.1 (opt-in), `agent-browser` 0.45.0 or `@playwright/mcp` 0.0.86 / `playwright` 1.65.2.

**Speech:** `sherpa-onnx` 2.0.3 (Node) running Parakeet-TDT-0.6B-v3, Silero VAD and Kokoro-82M / `pocket-tts` 4.0.1.

**Visualization:** `sigma` 4.0.6, `graphology` 0.26.0.

**Network:** Tailscale 1.106.4 / Headscale 0.29.8.

**Optional Python sidecar:** `hindsight-client` 1.3.1 with the Hindsight server, or `graphiti-core` 0.32.1 with `falkordblite` 0.13.1.

**Sandbox:** Docker container per agent or tool session (the NanoClaw pattern) plus a credential-injecting proxy so the agent never holds raw keys.

**Watch-outs:**
- Kùzu is archived (use Ladybug); Graphiti dropped Kuzu.
- sqlite-vec releases have stalled.
- Mem0 open source has no graph memory since v3.
- rhasspy/piper is archived (now GPL piper1).
- OpenClaw's telemetry is on by default.
- Baileys (unofficial WhatsApp) carries a ban risk.
- Versions came from the npm, PyPI and GitHub release APIs on 2026-12-07/08.

Source: npm registry, PyPI JSON API, and GitHub API queries run 2026-12-07/08

