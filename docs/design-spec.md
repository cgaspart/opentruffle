# opentruffle: design document

**Status:** Draft v1.0, 2026-12-08
**Target hardware:** AMD Ryzen AI Max+ 395 (Strix Halo, gfx1151), 128 GB unified memory, Linux
**Goal:** An independent, open, self-installable alternative to Deepshard's Truffle One that covers every feature publicly described for that product (the inventory in §1). It runs entirely on the owner's box, is used daily, and is published as OSS (MIT) for other Strix Halo owners.

> **Trademark note.** opentruffle is an independent project. It is not affiliated with, endorsed by or sponsored by Deepshard. "Truffle", "Symphony", "Radiance" and "Conductor" are Deepshard's trademarks; this document uses them only to refer to Deepshard's products when comparing features. The UI never shows Deepshard's branding or logos. The assistant's display name is set by the user during onboarding; the default is the project name.

> **About this document.** This is the design the project was built from, kept for reference. Its feature comparison (§1) is based on what Deepshard had published about its product when the design was written, and nothing in it was measured on that product. The speed and memory figures come from benchmarks other people published for this class of hardware (sources in `docs/research/`), not from measurements made by this project. The implementation has since moved in places (file names, a few defaults); where this document and the code differ, the code and [`docs/architecture.md`](architecture.md) are right.

---

## 0. Decisions at a glance

| Layer | Decision |
|---|---|
| Core LLM | **Qwen/Qwen4-35B-A3B** (Apache-2.0, 35B MoE with 3B active, 1M context, vision, MTP head), quant `unsloth/Qwen4-35B-A3B-GGUF` **UD-Q6_K_XL** |
| Core engine | **llama.cpp `llama-server`, Vulkan RADV build at a pinned tag (≥ PR #33626)**, in a Podman Quadlet. Chosen because Dream needs runtime LoRA hot-swap, which llama.cpp documents. |
| Alternate engine profiles | `turbo`: **Gufo** serving Qwen4-35B-A3B (about 3.4x prefill), with Dream adapters inactive. `max`: Gufo serving **Qwen3.8-Flash-Next** (the closest open match to the 180B-class model Truffle One is described as running), with Dream disabled. |
| Embeddings | `microsoft/harrier-oss-v1-0.6b` (`mradermacher/harrier-oss-v1-0.6b-GGUF` Q8_0) on a second `llama-server --embedding` |
| Reranker | `mixedbread-ai/mxbai-rerank-large-v2` (`mradermacher/mxbai-rerank-large-v2-GGUF` Q8_0, Apache-2.0) on an optional `llama-server --reranking` (port 7307; degrades cleanly to RRF+MMR if off) |
| Speech | **sherpa-onnx 2.0.3 (Node, CPU)**: Parakeet-TDT-0.6B-v3 int8 for STT, TEN-VAD, Kokoro-82M for TTS |
| Vision | Qwen4-35B-A3B with `mmproj-BF16.gguf` |
| Backend | **TypeScript on Node 26.14.0 LTS**, Hono 4.13.23, better-sqlite3 13.2.0 with sqlite-vec 0.1.9 and FTS5, croner 11.1.0, MCP SDK v2 2.4.0 |
| Agent harness | **pi** (`@earendil-works/pi-agent-core` / `pi-ai` 1.8.0) behind our own `AgentRuntime` interface |
| Storage | One SQLite file (WAL) plus a content-addressed blob directory |
| Dream (nightly weight update) | **Shipped in v1.** QLoRA self-distillation on the core model in a Python/ROCm trainer container, with eval-gated promotion, rollback and reset. If the box fails the install-time smoke test, it falls back to insights-only mode. |
| Frontend | **React 19 + Vite + Tailwind 4 PWA**, with TanStack Router/Query, Motion, sigma 4.0.6 + graphology 0.26.0, and `web-push` 4.0.0 (Declarative Web Push format) |
| Remote access | **Tailscale 1.106.4** `tailscale serve` (Headscale 0.29.8 optional). LAN fallback uses a local CA on :7443. |
| Install | `install.sh`, targeting Ubuntu 26.04 LTS first and Fedora 44 second. It sets kernel parameters, creates a dedicated `opentruffle` user and installs rootless Podman Quadlets plus a systemd user unit. |
| Privacy | Zero telemetry, an air-gap mode enforced with nftables per-UID egress drop, and a credential vault sealed with systemd-creds (TPM2 when present) |

---

## 0.1 Approaches considered

### Inference engine
| Option | Verdict | Why |
|---|---|---|
| **llama.cpp (Vulkan RADV)** | **Chosen for core** | It is the most mature option with the widest model coverage. MTP is merged, Jinja tool calling and slots work, and it supports **`--lora` + `--lora-init-without-apply` + `POST /lora-adapters` hot-swap**, which Dream requires. Prefill is the weak spot (700–970 tok/s on Qwen4). We mitigate it with stable-prefix prompt caching, `--cache-reuse` and slot save/restore. Pin a known-good build; the research noted regressions between adjacent builds. |
| Gufo (MIT) | Alternate profile (`turbo`, `max`) | It is fastest among the open engines (Qwen4 prefill 3,336 tok/s, 129 tok/s decode with DFlash2) and also serves embeddings, ASR and TTS. Its docs do **not** list LoRA adapter serving, so Dream adapters could not take effect. We revisit when Gufo adds LoRA. It ignores API keys, so it must sit behind our gateway, which it does anyway. |
| Halogen Flash Server | Rejected | It is closed source (free EULA), which an OSS stack should not depend on. It also supports one model family and fixed slots. |
| Lemonade + Loom/HRX | Rejected for v1 | Lemonade is good packaging, but Loom is a tech preview, loom-serve has no auth, and LoRA serving is undocumented. Our own gateway already plays the router role. |
| vLLM / SGLang (+ libstrix) | Rejected | They support per-request LoRA, but single-stream speed is weak (about 20–25 tok/s on 35B-A3B), and that is the case that matters for one user. |
| ds4 / Maya / DeepSeek V4.1 Flash | Rejected | Decode is 18–32 tok/s and the model leaves no memory for anything else. |
| FastFlowLM / NPU | Rejected for v1 | Useful only for small side models. We run speech on the CPU instead, which keeps IOMMU off for faster prefill. |
| Ollama, LM Studio, MLC | Rejected | Each lags upstream (Ollama is about 35% slower), is GUI-centric, or has flaky ROCm support. |

### Core model
| Option | Verdict | Why |
|---|---|---|
| **Qwen4-35B-A3B UD-Q6_K_XL** | **Chosen** | Apache-2.0, ranked first on an independent agentic/coding benchmark (ahead of Flash-Next), 1M native context, vision, MTP, 52 GB. That leaves room for embeddings, a browser and apps. With 3B active parameters it decodes at 41–65 tok/s, and nightly QLoRA is plausible. Apache-2.0 also allows distillation. |
| Qwen3.8-Flash-Next (125B-A6B) | `max` profile only | Closest to the 180B-class model Truffle One is described as running, but at 65–95 GB it uses almost all memory, has a non-Apache license, needs patched forks or Gufo, and cannot be LoRA-trained on this box. |
| gpt-oss-120b | Rejected | Mature, but an older model (Aug 2025). |
| Inkling 2 Mini | Rejected | Its looped layers cut decode speed, and its own card says it is less reliable on detailed tool instructions. |
| Separate small background model | Rejected | A second `-np` slot on the same Qwen4 weights is faster and uses less memory than a second model. |

### Dream: how weights get updated
| Option | Verdict |
|---|---|
| **QLoRA on the core model (attention, DeltaNet projections, shared expert; routed experts frozen), self-distillation from lesson-conditioned teacher logits, eval-gated** | **Chosen.** This matches how Truffle One is described as learning: the always-on model is the one that learns. With 3B active it is plausible inside a 2–6 h window, based on the gpt-oss-20b LoRA data point of about 1 h. Install runs a smoke test. |
| Nightly LoRA on a small 1.5–9B "student" model (the hypnos pattern) | Rejected. That student is not the model that acts, so the claim would be hollow. |
| Merge the adapter and requantize nightly (for Gufo) | Rejected. It needs about 114 GB of bf16 tensors per night and Gufo's format is undocumented. |
| Insights-only (no weights) | This is the fallback mode, not the plan. |

### Backend language and harness
| Option | Verdict |
|---|---|
| **TypeScript (Node 26 LTS)** | **Chosen.** The leading always-on agents (OpenClaw, NanoClaw), pi and MCP SDK v2 are TypeScript, as are the best messaging, email and browser libraries. One language covers the PWA and Web Push, and sherpa-onnx has Node bindings. Python is used only for the Dream trainer, which needs PyTorch. |
| Python core (pydantic-ai, Hermes-style) | Rejected. It splits the stack from the PWA and has thinner messaging and browser libraries. |
| Go / Rust | Rejected for the core because the agent and integration ecosystem is thin. Go and Rust binaries are used as sidecars (agent-browser, Tailscale). |
| **pi-agent-core + pi-ai** | **Chosen.** Minimal and MIT, with steering and follow-up queues and an OpenAI-compatible custom base URL. It is the harness behind OpenClaw and Coco. It is wrapped behind `AgentRuntime` so it can be replaced. |
| Vercel `ai` 7 | Escape hatch. We would have to write the loop and steering ourselves. |
| Mastra, LangGraph | Rejected as too heavy. |
| Claude Agent SDK | Rejected because it is tied to one vendor. Optional only through the frontier handoff. |
| Fork OpenClaw / Hermes | Rejected. OpenClaw is about 500k LOC, has telemetry on by default and is channel-centric rather than an appliance. Hermes is Python and chat-centric. **We borrow patterns**: Markdown/SQLite memory, a durable single scheduler, standing intents and script gates. |

### Storage, frontend, install, access
| Area | Chosen | Rejected and why |
|---|---|---|
| Store | SQLite + FTS5 + sqlite-vec (single file; corpus well under 10M chunks) | Postgres/pglite (more operations), LanceDB (kept as fallback if vector search gets slow), LadybugDB (graph edges live in SQLite tables; Map is cluster-based), Hindsight/Graphiti (Python, LLM-heavy ingest) |
| Frontend | React 19 PWA (installable on iOS and desktop, Web Push) | Native iOS/Expo (needs Apple dev account, slower to build; v1.x for widgets), Tauri (v1.x for the tray), SvelteKit (smaller ecosystem for sigma and motion) |
| Install | Shell installer + rootless Podman Quadlets + systemd user unit | docker-compose (no systemd restart/health semantics), NixOS module (a niche audience), distro packages (too many distros) |
| Remote | Tailscale serve (valid HTTPS for PWA and Push, no port forwarding) | Building our own relay (the approach Truffle One takes; it means running infrastructure), Cloudflare Tunnel (puts the UI on the public internet) |
| Speech | sherpa-onnx on CPU | Gufo GPU ASR/TTS (contends with the LLM, and is not in our default engine), whisper.cpp (higher WER than Parakeet v3) |

---

## 1. Feature inventory: Truffle One feature to opentruffle equivalent

Legend: **v1** ships in the first release. **v1.x** is the next increment. **v2** is later. **N/A** means it does not apply to software.

### 1.1 Home (proactive feed)
| # | Truffle One feature | opentruffle equivalent | Rel. | Notes |
|---|---|---|---|---|
| H1 | On 24/7, proactively surfaces messages about priorities, interests and ways to help | `proactive` module: ingest, triage, a Bulletin context (thread −1) writing cards through `home_card_upsert` | v1 | |
| H2 | Floating, staggered cards on a soft gradient canvas, with Ask bar centred, Map icon bottom-left, settings bottom-right; empty state shows only the Ask bar | `views/home` with a masonry layout, Motion layout animations and the same bottom bar | v1 | |
| H3 | Card types: now-playing with controls, live delivery tracker, alert tables (watchlist), event/attendee rows, balance tiles, media/image, link with attachments, one-tap action button ("Order it") | Typed card schema `kind ∈ {text, media, player, tracker, table, event, tiles, action, approval, link}` with a renderer per kind | v1 | |
| H4 | Talk to each card (a per-card Ask bar) | Each card opens a `card` thread seeded with the card's context | v1 | |
| H5 | Interactive cards (control music, track an Uber order) | Card `actions[]` call tools through the permission gate. `live` cards re-poll a tool at an interval. | v1 | Spotify ships built in. Uber, Uber Eats and similar run through Browser skills (best effort). |
| H6 | Ephemeral cards; the harness curates Home | `expires_at` plus an hourly curation job that rescores and expires cards | v1 | |
| H7 | Cross-app examples (eBay find, event rescheduled, Lyft refund through Gmail, rent due, wire received) | General pipeline: background context, triage, a proactive run that may call any app's tools | v1 | Specific services depend on the connectors available (§4.9) |
| H8 | Background context can trigger action in any app (Instagram message leads to Amazon add-to-cart) | The proactive run has the full tool index. Writes follow permissions, and proactive writes default to an approval card. | v1 | |
| H9 | "Takes more initiative"; can spot repetitive workflows and automate them | Weekly review mines repeated manual sequences and proposes an automation card | v1 | |
| H10 | Onboarding card "I've been getting to know you from Gmail, Slack and Notion"; app install triggers background research | An `onboarding-research` job runs per new connection over 90 days of history and produces profile, memories, entities and a summary card | v1 | |
| H11 | Daily News (9am curated digest) | A built-in system automation, "Morning briefing" (web search, RSS and calendar), configurable time | v1 | RSS/Atom/JSON feeds are the built-in "RSS & Atom feeds" app (`connectors/src/feeds`, one connection per subscription, managed from Settings → Schedules → Morning briefing or Settings → Apps). The briefing reads every connection's `feeds_recent` (last 24 h) through `proactive/src/feeds.ts`; the hourly cycle also ingests new posts so triage can surface them on Home. |
| H12 | Suggests next tasks, phrased in the user's own style | Bulletin runs (H1) and the weekly review (H9): `bulletin.md` asks for a next-step suggestion on `act` items, phrased the way the user works (profile, insights and custom instructions are in its context) | v1 | No separate task engine; quality depends on the model and on learned insights (§4.6, §4.7) |
| H13 | Invoicing and accounting with records kept on device | N/A as a built-in feature. Invoices that arrive by mail are ordinary context items (triage, cards, memory); bookkeeping goes through an accounting app's MCP server or a user-built app (§4.10), and all data stays on the box anyway (§1.7) | v2 | A first-party ledger is out of scope for v1 |
| H14 | Gathers scattered chats into one place | Gmail/IMAP, Slack, Discord and Telegram connectors ingest into one `context_items` index: one search (`GET /search`), one Map and one triage feed across them | v1 (partial) | A unified inbox view with per-chat threads is v2 |
| H15 | Drafts replies in your voice to edit before sending (as a Home card flow) | Triage `act` → Bulletin prepares the draft with the app's tool, written in the user's voice (`bulletin.md`; Dream learns the voice from `draft_edit` lessons, §4.7.2); the send becomes an approval card (§4.3) showing the draft, which the user approves, or rejects with a note saying what to change (Ask on the card revises it) | v1 (partial) | Editing the draft text inside the approval card needs `ApprovalDecision` to carry edited arguments (only `decision` and `note` today): v1.x |
| H16 | Cards "cycle in and out in sets" | Curation (H6): at most 12 active cards ranked by score, hourly rescoring and expiry, so the visible set changes through the day | v1 (by curation) | Timed rotation between card sets on screen is v2 |
| H17 | Flags incoming payments (Mercury wire received) | General pipeline (H7): bank notification emails through Gmail/IMAP, or the Mercury API / Browser skill (A24), triaged to `card`/`notify` | v1 (best effort) | No first-party Mercury connector; depends on A24 |
| H18 | X app that browses and surfaces interesting posts | Browser skill on a logged-in x.com profile (§4.10), or an X MCP server, writing to ingest like any app | v2 | The X API is paid and rate-limited; no first-party connector in v1 |

### 1.2 Convo
| # | Truffle One feature | opentruffle equivalent | Rel. | Notes |
|---|---|---|---|---|
| C1 | One continuous, never-ending Main thread (thread 0) | `threads.id=0 kind='main'` plus LCM compaction (§4.5) | v1 | |
| C2 | Side threads / "Side chats" that branch off any message | `kind='side'`, `parent_node_id` | v1 | |
| C3 | Hidden System and Bulletin threads (−1) | Bulletin −1 (proactive), System −2 (maintenance and Dream data generation) | v1 | |
| C4 | Durable history, titles and rename, interrupt, local hide/restore (no delete), unread counts (`unread_count`, `last_read_node_id`, `latest_node_id`) | Same fields on `threads`; `POST /interrupt`, `/hide`, `/restore`, `/read` | v1 | |
| C5 | Statuses ok/error/interaction_required/interrupted/timeout(/fence_lost); `pending_user_response` | `runs.status` uses the same enum (fence_lost means the slot was lost on engine restart). `nodes.pending_user_response` exists. | v1 | |
| C6 | Revisit a thought from months ago with source quotes, "Sources" chip, rich link card | Retrieval injection plus `history_search`, a citations array on assistant nodes, and link unfurl (OpenGraph via web_fetch) | v1 | |
| C7 | Voice input with waveform and gradient shift; dictation by tap or hold | PWA MediaRecorder, then `/api/speech/transcribe` (Parakeet), with a waveform and animated gradient | v1 | Streaming partial transcripts are v1.x |
| C8 | Inline action/status chips ("Booking a table for 7pm") | `action` nodes rendered as chips, with live status from tool progress events | v1 | |
| C9 | Queue messages and steer mid-conversation | `mode: queue|steer` on send; pi steering queue | v1 | |
| C10 | Response streaming | SSE `node.delta` | v1 | |
| C11 | Paste files/images, upload documents, vision | Attachments in a blob store; images go to mmproj; PDF, DOCX and TXT are extracted to text | v1 | |
| C12 | Drafts persist across screens | `localStorage` per thread (try/catch) | v1 | |
| C13 | Convo search with highlighted matches | `GET /api/search` over FTS5 snippets with `<mark>` | v1 | |
| C14 | File/link previews, quoted replies, timestamps, attachments under messages | `reply_to` plus preview components | v1 | |
| C15 | Approve/reject an action | `approvals` table, inline approval node, push notification | v1 | |
| C16 | Thinking summaries and tool calls inline above the response | `thinking` and `tool_call` nodes collapsed above the answer | v1 | |
| C17 | Install apps from Convo ("every app except VNC") | Tools `app_search`, `app_install` (needs approval), `app_uninstall` | v1 | |
| C18 | No per-thread app allowlist; the agent discovers and routes to any tool | Meta-tools `tools_find` and `app_call` (§4.2) | v1 | |

### 1.3 Context map
| # | Truffle One feature | opentruffle equivalent | Rel. |
|---|---|---|---|
| M1 | Thousands of dots animating into labelled clusters ("islands"), with sub-clusters on zoom | `map` module: UMAP 2-D projection, recursive k-means, LLM labels; sigma WebGL rendering | v1 |
| M2 | Breadcrumb pill (All › Project › Campaign) | Cluster path breadcrumb | v1 |
| M3 | Leaf level: a floating 3D-ish constellation of real items (images, docs, Slack messages, tables, "People on this shoot") | DOM overlay of item cards with parallax depth; entity cards for people | v1 |
| M4 | Hover or focus enlarges an item | Hover enlarge and peek | v1 |
| M5 | Switch between All time and Now | Time filter (Now = last 7 days, re-clustered) | v1 |
| M6 | Ask the map ("What project was I working on last week?"); navigate by voice | Map Ask bar runs `map_query` (semantic highlight, camera fly-to, LLM answer with citations); the voice button reuses STT | v1 |
| M7 | View and search across everything it knows | Global search panel inside Map | v1 |
| M8 | One sentence starts a project and files the related items into it; build a mood board from saved images | `project_create` tool (semantic gather, confirmation, entity links); `moodboard` card kind | v1 |

### 1.4 Learning system
| # | Truffle One feature | opentruffle equivalent | Rel. | Notes |
|---|---|---|---|---|
| L1 | Always-on model handles direct requests, triage and conversation | Qwen4-35B-A3B with 4 slots, always loaded | v1 | |
| L2 | Several contexts side by side; can message each other, get notified of each other's activity, and share a global store | Concurrent runs per slot; `context_message` tool; a "since your last turn" bulletin digest; the global `nodes` store | v1 | |
| L3 | Layer 1: in-context learning plus LCM lossless compaction (summaries guide recall down to the original messages) | `compaction.ts`: summary nodes with `covers_from/to`; tools `history_expand` and `history_read` | v1 | |
| L4 | "Larger context window" | 131K per slot, 1M native for one-off long jobs | v1 | |
| L5 | Layer 2: user profile (weighted heavily), memories (people, projects, details), behavioural insights (global, per-context or situational) | `profile_entries`, `memories`, `insights` with scope | v1 | |
| L6 | Insights written or revised after feedback, tool errors or interactions; each change recorded with its cause | Reflector job; `insight_changes` with `cause_node_ids` and `cause_kind` | v1 | |
| L7 | View and edit User profile, memories with tag search, filter and autocomplete; Custom instructions | Settings → Memory, Settings → Custom instructions | v1 | |
| L8 | Local embeddings model for memory | `microsoft/harrier-oss-v1-0.6b` | v1 | |
| L9 | Create Memory quick action; reminder tools | `+` menu → Create memory; `reminder_create` tool | v1 | |
| L10 | Stale-memory sweepers triggered by corrections | `sweeper.ts` job | v1 | |
| L11 | Weekly review retires superseded or stale entries | `weekly-review.ts`, Sunday 02:00 | v1 | |
| L12 | Layer 3 Dream: nightly, idle-gated, on-device data generation, training and evaluation | `dream` module plus `dream-trainer` container (§4.7) | **v1** | Install-time smoke test. If it fails, the box runs in insights-only mode and the UI says so. |
| L13 | Data-generation agent mines moments from insight changes and finds where the same lesson applies; categories intent, preferences/voice, tools, recovery, grounding | `datagen.ts`, a run in System thread −2 | v1 | |
| L14 | Lesson rules: no replacement answer or verbatim wording; no facts from after the moment | `lint.ts`: n-gram overlap and post-moment fact checks | v1 | |
| L15 | User can reject any lesson; "pre-dreaming" review of data | Dream tab lesson list with reject; optional "Review lessons before dreaming" setting | v1 | |
| L16 | Self-distillation objective: student sees old insights, teacher sees new insights plus the lesson; mask edge tokens; KL modulated forward/reverse by disagreement; up-weight sustained future disagreement | `loss.py` (§4.7.4) | v1 | |
| L17 | Experimental attention masking (teacher's lesson can see the completion, scored tokens cannot copy it) | n/a | v2 | Deepshard describes this as experimental |
| L18 | 17 evals (15 likelihood plus IFEval and Hermes FC), plus personalization (gold perplexity, preference margin, authorship margin); promote only if no meaningful regression, accounting for noise | `evals_likelihood.py`, `evalgen.ts`, `gate.ts` (§4.7.5) with the same structure: 15 likelihood plus 2 generation plus 3 personalization | v1 | |
| L19 | Every adapter stored; roll back or reset to no adapter at any time; version tree | `adapters` table with parent pointers; Dream tab rollback and reset | v1 | |
| L20 | Dream gallery with orbs that gain colour as personalization accumulates, a first-person summary per night, and a "Thinking through…" loading state | `views/dream` | v1 | |
| L21 | Choose dream duration in Settings | Light (2h), Regular (4h), Deep (6h); the trainer budgets tokens to fit | v1 | |
| L22 | Distil into newer base models (not yet available in Truffle One) | "Rebase dreams": replay the stored lesson archive through the pipeline on a new base | v1.x | We keep every lesson and teacher context, so this is feasible |

### 1.5 Apps, tools, automation
| # | Truffle One feature | opentruffle equivalent | Rel. | Notes |
|---|---|---|---|---|
| A1 | Foreground apps are MCP tools (streamable HTTP); background apps are scheduled context producers; hybrid apps do both | App manifest `opentruffle.app.yaml` with `foreground` (MCP) and `background` (cycle command that emits JSONL) | v1 | |
| A2 | `submit_text(content, uris, priority)` | JSONL line `{"type":"context",...}` or `POST /api/apps/context` with the app token | v1 | |
| A3 | Schedules: interval (suffixes, daily_window, allowed/forbidden days), always, times | `schedules.spec` uses the same shapes | v1 | |
| A4 | Background app can call its own foreground tools | The cycle gets `OT_MCP_URL` for its own server | v1 | |
| A5 | Three consecutive auth failures set `needs_intervention` and prompt the user | `connections.consecutive_auth_failures`, a sign-in card and push | v1 | |
| A6 | Native remote MCP connectors with OAuth discovery, DCR or client metadata, token storage | `apps/oauth.ts` (MCP 2026-07-28 auth, PKCE, RFC 9207, DCR fallback) | v1 | |
| A7 | Install steps: bash, files, text with validator, oauth, welcome, browser/VNC setup card, device-code | Installer step engine with the same step types; `browser_login` via noVNC | v1 | |
| A8 | Containerized apps, 200 MiB bundle limit, auto-update | Rootless Podman, image size limit 200 MiB, daily digest check | v1 | |
| A9 | App Store; ask to install or delete apps | Curated `opentruffle/apps` index plus install from git or OCI URL | v1 | |
| A10 | Tool annotations readOnlyHint/destructiveHint; Phosphor icons | Honoured by the permission gate; icons through `@phosphor-icons/react` | v1 | |
| A11 | Multiple accounts per app; rename, reconnect, delete | `connections` (many per app) | v1 | |
| A12 | Per-account permissions: Read only (default), Read and write, Auto review (with notes); global default | `permission` column plus global setting; auto-review reviewer pass | v1 | |
| A13 | The assistant writes and saves its own tools ("RunToolScript") | `tool_create` / `tool_run`: Python in a sandbox container, composing existing tools over RPC | v1 | |
| A14 | The assistant builds and installs its own apps | Scaffold an MCP app from a template and install from a local path | v1.x | A13 covers most workflows |
| A15 | App skills (e.g. "LED skill") | SKILL.md folders; `skill_read` tool | v1 | |
| A16 | Preinstalled Browser; authenticated sites only after you log in; credentials stay local | `browser` module: agent-browser in a container, a persistent profile per site, login through noVNC | v1 | |
| A17 | "Browser Use" cloud browser | Local browser (more private, same function) | v1 | Equivalent, not identical |
| A18 | Built-in web_search and web_fetch | SearXNG container plus a Readability fetcher; optional Brave or Exa key | v1 | Off in air-gap |
| A19 | Schedules UI, Create Schedule, scheduled tasks, automations (e.g. dim LEDs 8pm–6am) | `schedules` with `prompt`, plus a Schedules screen | v1 | |
| A20 | Hybrid inference: hand off to frontier models; optional Claude/ChatGPT integrations | `ask_frontier` tool (Anthropic or OpenAI key, approval per use or per policy); off by default, blocked in air-gap | v1 | |
| A21 | Meetings online and in person | In person: PWA mic. Online: desktop browser tab or system audio via `getDisplayMedia`. Live transcript, notes and summary. | v1 | A bot that joins calls is v2 |
| A22 | Named catalogue: Gmail (multi), Google Calendar, Slack (multi-workspace), Notion, GitHub, Spotify, Obsidian, Home Assistant, Telegram, Discord, Calendly, Linear, Granola, Figma, Whoop, Alpha Vantage, Internet Archive, arXiv, Exa, Firecrawl, Viator, Pinterest… | Built in: Google (Gmail, Calendar, Contacts), IMAP/SMTP, CalDAV/CardDAV, Slack, Telegram, Spotify, Notion (remote MCP), GitHub (remote MCP), Home Assistant (MCP), Files/Obsidian, Web search/fetch, Alpha Vantage, arXiv, Internet Archive, RSS & Atom feeds. Everything else through any MCP server ("Add MCP +") or Browser skills. | v1 | |
| A23 | iMessage, WhatsApp, Discord | Discord bot (v1). iMessage via a BlueBubbles bridge on a Mac (v1.x). WhatsApp via Baileys, opt-in with a ban-risk warning (v1.x). | mixed | |
| A24 | Commerce and finance apps (Uber Eats, Erewhon, AMC, eBay, Robinhood, Mercury, Kalshi, Booking) | Browser skills for logged-in sites; official APIs where public (Mercury API token, eBay Browse) | v1 (best effort) | No public APIs for most of these |
| A25 | Multiple Truffles interacting socially | none | out of scope | |
| A26 | Apps written for Truffle One's app SDK (`truffile.yaml` manifests) | Manifest import shim | v1.x | |

### 1.6 Clients, devices, APIs
| # | Truffle One feature | opentruffle equivalent | Rel. | Notes |
|---|---|---|---|---|
| D1 | Desktop app (Mac, Windows, Linux) | Installable PWA (Chrome, Edge, Safari macOS) | v1 | |
| D2 | Tray quick window (which Deepshard calls Conductor) and tray items (Open Convo, Create Schedule, Create Memory, Remote Access toggle, LEDs off, Disconnect, Quit) | Tauri 2 shell around the PWA with the same tray items and a global hotkey | v1.x | The PWA has a `+` quick menu with the same actions in v1 |
| D3 | Desktop notifications | Web Push to the installed desktop PWA | v1 | |
| D4 | iOS app: Convo, side chats, dictation, quick menu (Search, Schedules, Settings), schedules editor, app install, launches into Convo | iOS Home Screen PWA with the same screens; the start URL is Convo on mobile | v1 | |
| D5 | iOS Home and Lock Screen widgets | iOS Shortcuts recipes over `/api/shortcuts/*` with an API key (v1); native widgets (v2) | v1 / v2 | PWAs cannot provide widgets |
| D6 | Onboarding (new UI, chat to get to know you, personalised) | `views/onboarding` covering account, name, timezone, connections, Tailscale, push, dream window, then a "get to know you" chat in Main | v1 | |
| D7 | Sign-in by password with recovery codes | Passphrase (argon2id), passkeys (WebAuthn), 10 recovery codes | v1 | |
| D8 | Factory reset from desktop or mobile | Settings → System → Factory reset (optionally keep models) | v1 | |
| D9 | A command-line tool (Deepshard's is `truffile`: scan/connect, apps create/validate/deploy, connections, convo REPL and one-shot JSON with exit codes, infer REPL with /mcp, models, convo reset [--hard], users clear-other) | `ot` CLI with the same verbs and exit codes 0/1/2/3/75/124/130 | v1 | |
| D10 | Agent skills and llms.txt for coding agents | `docs/agent-skills/*` and `docs/llms.txt`; the box also serves `/mcp` for external agents | v1 | |
| D11 | OpenAI-compatible API `/if2/v1/models` and `/chat/completions` (SSE, reasoning, tools, images) | `/v1/models`, `/v1/chat/completions`, `/v1/embeddings` behind API keys, with an alias `/if2/v1/*` | v1 | |

### 1.7 Device, privacy, ops
| # | Truffle One feature | opentruffle equivalent | Rel. | Notes |
|---|---|---|---|---|
| O1 | Same-Wi-Fi local connection | LAN `https://opentruffle.local:7443` (mDNS, local CA) | v1 | Settings → Remote shows the address, the CA download and its SHA-256. The mDNS unit reissues the certificate when the addresses change; core reloads it in place (file watch, control socket `POST /tls/reload`) |
| O2 | Opt-in remote access via relay (pass-through, no logs) | Tailscale (WireGuard, end-to-end) or self-hosted Headscale; toggle in Settings | v1 | `RemoteStatus.on` is the owner's switch; `url` is set only once `tailscale serve` proxies to core. A first sign-in that finishes after the toggle answered is picked up by the status poll and a 30 s reconcile (also at boot), which runs `serve` (§6.2) |
| O3 | Verifiably air-gapped | Air-gap mode: nftables per-UID egress drop, Tailscale down, cloud features disabled; a verify panel shows drop counters | v1 | |
| O4 | All data stored locally; credentials and browser sessions local | `/var/lib/opentruffle`; vault sealed with systemd-creds | v1 | |
| O5 | No analytics or crash reports (device telemetry exists) | **Zero telemetry.** Core contacts the project's own addresses in two cases: the optional update check, and the app catalog index, which is fetched whenever the catalog is listed. [privacy.md](privacy.md) lists every outbound connection. | v1 | Stricter than the reference: no device telemetry either |
| O6 | Automatic updates; notified while downloading; weekly releases; apps auto-update | Daily signed-release check, background download, Home card, one-click apply with rollback | v1 | "Check now" forces a check (even with daily checks off, never in air-gap); a "Downloading" card and push when a download starts, "ready" when staged; "Download and install" downloads first when nothing is staged; the last outcome, a rollback included, shows in Settings → System and `ot update status`. Apps update on their own (§6.4) |
| O7 | LEDs show agent state; themes; scheduled dimming | `ambient` module: WLED or Home Assistant light; states idle, thinking, attention, dreaming; tool `ambient_set` | v1 | OpenRGB for on-chassis RGB is v1.x |
| O8 | Up to 180B on device, "full context" | `max` profile (Flash-Next on Gufo) | v1 | Dream is off under `max` |
| O9 | "Useful speed" (time to finish a task) | System page shows task-completion latency percentiles per run trigger | v1 | p50/p90/p99 and count of the finished (`ok`) runs of the last 7 days, in Settings → System and `ot status` |
| O10 | Revoking access does not erase data; app removal and reset are separate | Same semantics; "Delete data from this connection" is a separate action | v1 | "Delete data" on a connection (it stays connected) and "Data from removed apps" in Settings → Apps; `ot connections forget`, `ot apps forget`, `ot apps data`. Public descriptions of Truffle One disagree on whether disconnecting an app removes its content; opentruffle keeps it on disconnect and makes deletion explicit |
| O13 | Device status in the app | System page: engines, memory, free disk space under the data directory (`GET /system/storage`; low under 50 GiB, critical under 5 GiB, as `ot doctor`), task speed (O9) | v1 | |
| O14 | Client app updates separate from device updates | The PWA updates itself through its service worker ("A new version is ready" toast, checked hourly), independently of release updates (O6) | v1 | |
| O15 | Delete the account | N/A: one owner per box. Factory reset (D8) erases the account with everything; `ot users clear-other` (D9) removes other sign-ins | N/A | |
| O16 | Vendor-pushed troubleshooting updates | N/A: no vendor access to the box. Releases are the only way code changes (O6) | N/A | |
| O11 | Hardware (T1 NPUs, sealed shell, USB-C, 60 W) | Strix Halo box; reference power is 85 W | N/A | |
| O12 | Pricing, batches, financing, returns, recycling | Free OSS | N/A | |

---

## 2. Architecture

### 2.1 Process and service map

```
                     ┌──────────────────────── Strix Halo box (Ubuntu 26.04) ───────────────────────┐
 iPhone/Mac PWA ──►  │ tailscaled (root) ── serve :443 ─┐                                             │
 (tailnet HTTPS)     │                                   ▼                                             │
 LAN :7443 ────────► │  opentruffle-core.service  (Node 26, user=opentruffle)  127.0.0.1:7300 + :7443 │
                     │   ├─ Hono API + SSE + PWA static + /v1 OpenAI-compat + /mcp                    │
                     │   ├─ agent runtime (pi) · memory · proactive · scheduler/jobs · map · dream-orch│
                     │   ├─ speech (sherpa-onnx, CPU worker threads)                                  │
                     │   └─ podman libpod API (unix socket) ──► app containers (net ot-apps)          │
                     │                                                                                 │
                     │  Quadlets (rootless podman, user=opentruffle):                                  │
                     │   ot-llm-core     llama-server Vulkan  127.0.0.1:7301  (/dev/dri)               │
                     │   ot-llm-embed    llama-server Vulkan  127.0.0.1:7302                           │
                     │   ot-llm-rerank   llama-server Vulkan  127.0.0.1:7307  (optional; off in lean)  │
                     │   ot-gufo         (profile turbo|max)  127.0.0.1:7303  (/dev/dri,/dev/kfd)      │
                     │   ot-searxng      127.0.0.1:7304                                                │
                     │   ot-browser      agent-browser + Chromium + Xvfb + noVNC  127.0.0.1:7305/7306  │
                     │  On demand: ot-dream-trainer (ROCm PyTorch, /dev/kfd,/dev/dri), ot-sandbox      │
                     │  Root helpers: opentruffle-airgap.service (nftables), polkit rule               │
                     └─────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 Ports
| Port | Bind | Service |
|---|---|---|
| 443 | tailnet | `tailscale serve` → 127.0.0.1:7300 |
| 7300 | 127.0.0.1 | opentruffle-core (API, SSE, PWA, /v1, /mcp) |
| 7443 | 0.0.0.0 | opentruffle-core LAN TLS (local CA); can be disabled |
| 7301 | 127.0.0.1 | llama-server core |
| 7302 | 127.0.0.1 | llama-server embed |
| 7307 | 127.0.0.1 | llama-server rerank (optional; disabled in `lean` profile) |
| 7303 | 127.0.0.1 | Gufo (only in the `turbo` or `max` profile) |
| 7304 | 127.0.0.1 | SearXNG |
| 7305 | 127.0.0.1 | browser control (agent-browser daemon / CDP) |
| 7306 | 127.0.0.1 | noVNC websockify (proxied at `/api/browser/vnc`, authenticated) |
| 8080/container | podman net `ot-apps` (10.89.0.0/24) | each app's MCP endpoint; never published to the host |

Engines bind only to loopback. Gufo and llama-server have no meaningful auth, so all access goes through core.

### 2.3 Data directories
```
/opt/opentruffle/
  node/                      # Node 26.14.0 tarball
  releases/<version>/        # backend dist + web dist + deploy assets
  current -> releases/<v>
/etc/opentruffle/opentruffle.toml          # profile, ports, dream window, paths (0640)
/var/lib/opentruffle/                      # owner opentruffle:opentruffle 0700
  db/opentruffle.sqlite (+ -wal, -shm)
  blobs/sha256/ab/cd/<hash>                # attachments, thumbnails, audio
  models/
    core/Qwen4-35B-A3B/UD-Q6_K_XL/*.gguf, mmproj-BF16.gguf
    core-hf/Qwen4-35B-A3B/                 # bf16 safetensors for Dream (downloaded only if Dream enabled)
    embed/harrier-oss-v1-0.6b.Q8_0.gguf
    rerank/mxbai-rerank-large-v2.Q8_0.gguf
    speech/parakeet-tdt-0.6b-v3-int8/, ten-vad.onnx, kokoro-multi-lang-v1_0/
    manifest.json                          # repo, revision, sha256 per file
  adapters/<adapter_id>/{adapter_model.safetensors, adapter.gguf, metrics.json, lessons.jsonl}
  dream/<YYYY-MM-DD>/{dataset.jsonl, teacher_topk.safetensors, train.log, evals.json}
  evals/                                    # bundled eval pack (~50 MB)
  cache/slots/                              # llama-server slot KV saves
  apps/<bundle_id>/{data/, manifest.yaml}
  tools/<tool_name>/{tool.py, tool.json}
  skills/<skill>/SKILL.md
  browser-profiles/<profile_id>/
  vault/vault.age                           # encrypted credential store
  backups/opentruffle-<date>.sqlite.zst (keep 7)
~opentruffle/.config/containers/systemd/*.container   # quadlets
~opentruffle/.config/systemd/user/opentruffle-core.service
```

### 2.4 Engine launch configuration

**Core (`ot-llm-core.container`, profile `standard`, the default):**
```
llama-server \
  --host 0.0.0.0 --port 7301 --alias core \
  -m /models/core/Qwen4-35B-A3B/UD-Q6_K_XL/Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002.gguf \
  --mmproj /models/core/Qwen4-35B-A3B/mmproj-BF16.gguf \
  -ot per_layer_token_embd=CPU \
  -ngl 999 -fa on --load-mode none --jinja \
  -c 524288 -np 4 \
  -b 2048 -ub 2048 \
  --spec-type draft-mtp --spec-draft-n-max 2 \
  --cache-reuse 256 \
  --slot-save-path /cache/slots \
  --reasoning-format deepseek \
  --metrics --slots \
  ${OT_LORA_ARGS}
```
- `OT_LORA_ARGS` is generated by the supervisor as `--lora /adapters/<active>/adapter.gguf --lora /adapters/<previous>/adapter.gguf --lora-init-without-apply`. It is empty until the first promoted adapter. Scales are set afterwards with `POST /lora-adapters [{"id":0,"scale":1.0},{"id":1,"scale":0.0}]`, so rollback to the previous adapter is instant and any other rollback is a restart of about 60 s.
- The split file name (`-00001-of-0000N`) comes from the model manifest at download time.
- Slot policy: **0** is Main, **1** is Bulletin/proactive, **2** is side/card threads (LRU, saved and restored through `/slots/2?action=save|restore`), **3** is workers (triage, reflector, map labels, Dream data generation).
- KV is f16 by default. Community reports flag q8 KV as a tool-calling risk (`docs/research/strix-engines.md`). If the install benchmark measures more than 16 GB KV+compute, the installer lowers `-c` to 393216.
- The container gets `AddDevice=/dev/dri`, `GroupAdd=keep-groups`, `PublishPort=127.0.0.1:7301:7301`, volumes for models (ro), adapters (ro) and slot cache, and `Restart=always`. Health: `GET /health`.
- The image is `ghcr.io/opentruffle/llama-vulkan:<llama.cpp tag>`, built in our CI from `deploy/containers/llama-vulkan.Containerfile` on Fedora 44 with Mesa 26 RADV and `-DGGML_VULKAN=ON`. The tag is pinned per release, and its digest is recorded in `release-manifest.json`.

**Embeddings (`ot-llm-embed.container`):**
```
llama-server --host 0.0.0.0 --port 7302 --alias embed \
  -m /models/embed/harrier-oss-v1-0.6b.Q8_0.gguf \
  --embedding --pooling last -ngl 999 -fa on \
  -c 32768 -np 4 -b 8192 -ub 8192
```
Queries are prefixed `Instruct: Given a personal-assistant query, retrieve relevant memories and messages\nQuery: `. Documents have no prefix. The vector dimension is 1024 (L2-normalised; Harrier does not use MRL truncation, so Map clustering operates on the full 1024-d vectors).

**Reranker (`ot-llm-rerank.container`, optional; enabled in `standard`/`turbo`, off in `lean`):**
```
llama-server --host 0.0.0.0 --port 7307 --alias rerank \
  -m /models/rerank/mxbai-rerank-large-v2.Q8_0.gguf \
  --reranking --pooling rank -ngl 999 -fa on \
  -c 8192 -np 2 -b 4096 -ub 4096
```
Serves `POST /v1/rerank` for 4-way memory retrieval (§4.6). Stopped alongside `ot-llm-core` and `ot-llm-embed` during Dream; if unavailable, `retrieve.ts` falls back transparently to RRF + type/trust/temporal scoring + MMR.

**Gufo (profiles `turbo` / `max`, `ot-gufo.container`)** uses the image `ghcr.io/opentruffle/gufo:<pinned release>`. The model is `qwen4-35b-a3b` for turbo or `qwen3.8-flash-next` for max, served on 127.0.0.1:7303 with the OpenAI and Responses routes. Exact flag names live in `deploy/engines/gufo.env`, are checked against Gufo's `docs/server.md` at the pinned release, and are asserted by `ot doctor` with `gufo --help`. In these profiles `ot-llm-core` is stopped, and the Dream UI shows "Weight updates require the standard profile".

**Speech** runs in-process (sherpa-onnx Node in a worker thread):
- STT `sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8`, num_threads 4.
- VAD `ten-vad.onnx` (`tenVad`, window size 256 at 16 kHz).
- TTS `kokoro-multi-lang-v1_0`, num_threads 4, default voice `af_heart` (configurable).

### 2.5 Models: exact repos and files
| Role | HF repo | Files | Size |
|---|---|---|---|
| Core | `unsloth/Qwen4-35B-A3B-GGUF` | `UD-Q6_K_XL/*` (lean profile: `UD-Q4_K_XL/*`) | 52.2 GB (36.2) |
| Vision | `unsloth/Qwen4-35B-A3B-GGUF` | `mmproj-BF16.gguf` | ~1 GB |
| Dream base (training) | `Qwen/Qwen4-35B-A3B` | `*.safetensors`, `config.json`, tokenizer | ~114 GB bf16 (only if Dream is enabled) |
| Embeddings | `mradermacher/harrier-oss-v1-0.6b-GGUF` (from `microsoft/harrier-oss-v1-0.6b`, MIT) | `harrier-oss-v1-0.6b.Q8_0.gguf` | ~0.64 GB |
| Reranker | `mradermacher/mxbai-rerank-large-v2-GGUF` (from `mixedbread-ai/mxbai-rerank-large-v2`, Apache-2.0) | `mxbai-rerank-large-v2.Q8_0.gguf` | ~1.6 GB |
| STT | sherpa-onnx release assets | `sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2` | ~0.65 GB |
| VAD | sherpa-onnx assets | `ten-vad.onnx` | ~0.3 MB |
| TTS | sherpa-onnx assets | `kokoro-multi-lang-v1_0.tar.bz2` | ~0.35 GB |
| `max` profile | `Qwen/Qwen3.8-Flash-Next` in Gufo's packaged format | as Gufo specifies | 65–95 GB |
| Upgrade options | `Qwen/Qwen3-Embedding-4B-GGUF` (higher English/code accuracy, ~4.3 GB, MRL); `google/embeddinggemma-2` (multimodal, 8K ctx); `gscoppino/Qwen3-Reranker-4B-GGUF-llama_cpp` (heavier instruction-aware/code reranker, ~4.3 GB); `Qwen/Qwen3-ASR-1.7B` (via Gufo) | | |

The downloader (`packages/inference/src/registry.ts`) resolves `revision` to a commit SHA, downloads with HTTP Range resume, verifies sha256 against the HF API `lfs.oid`, and writes `models/manifest.json`. Qwen4 was four days old when this was written (see `docs/research/strix-models.md`), so the manifest pins a revision.

### 2.6 Memory budget (GTT limit 112 GiB through `ttm.pages_limit=29360128`)
| Component | Placement | Steady state |
|---|---|---|
| Core weights UD-Q6_K_XL (engram tensors on CPU through `-ot`) | GTT + host | 52.2 GB |
| mmproj BF16 | GTT | ~1.0 GB |
| KV + compute, 4 × 131K slots, f16 (hybrid linear attention keeps this small) | GTT | ~10–14 GB (measured at install) |
| LoRA adapters ×2 (rank 16) | GTT | <0.5 GB |
| Embedding server | GTT | ~1.5 GB |
| Reranker server (optional; off in `lean`) | GTT | ~2.5 GB |
| sherpa-onnx STT + VAD + TTS | RAM | ~1.5 GB |
| Browser container | RAM | ~1.5 GB |
| Node core, SQLite page cache | RAM | ~1.5 GB |
| App containers (about 10) + SearXNG | RAM | ~1.5 GB |
| **Resident total** | | **~74–79 GB** |
| Headroom (UMAP, image captioning bursts, OS page cache) | | ~45 GB |

**During Dream** `ot-llm-core`, `ot-llm-embed` and `ot-llm-rerank` are stopped. The trainer gets `MemoryMax=96G` and `PYTORCH_CUDA_ALLOC_CONF` capping use at 0.8. Its estimated peak is about 70–80 GB: NF4 linear layers at about 17.5 GB, bf16 engram embeddings at about 40 GB, LoRA and optimizer under 1 GB, and activations for 8K sequences with gradient checkpointing at about 8–12 GB.

---

## 3. Backend module layout

### 3.1 Repository layout (pnpm workspaces)
```
opentruffle/
  package.json  pnpm-workspace.yaml  tsconfig.base.json  biome.json  vitest.workspace.ts  .nvmrc
  packages/
    shared/      zod schemas + TS types: API contract, events, domain models, interfaces
    kernel/      EventBus, JobQueue/Worker, Clock, Logger, Config loader, Settings repo
    db/          open(), sqlite-vec loading, migrations runner, migrations/*.sql
    inference/   ChatEngine/EmbedEngine clients, engine supervisor, model registry, frontier providers
    mock-llm/    OpenAI/llama-server-compatible mock for tests and dev on macOS
    agent/       threads, nodes, runs, context assembly, compaction, tool registry, permission gate, pi wrapper
    memory/      chunk index, hybrid retrieval, reflector, sweeper, weekly review, entities, memory tools
    proactive/   ingest, triage, bulletin runs, cards, scheduler, automations, reminders, briefing
    apps/        manifest, catalog, installer steps, podman/process runners, MCP client pool, OAuth, vault
    connectors/  built-in apps (google, imap, caldav, slack, telegram, spotify, notion, github, ha, files, web)
    browser/     agent-browser wrapper, profiles, noVNC login, browser tools
    sandbox/     self-authored tools (Python in a container), RPC bridge
    speech/      sherpa-onnx STT/TTS/VAD, meeting sessions
    map/         map items, UMAP projection, hierarchical clustering, labels, map query
    dream/       orchestrator state machine, data generation, lint, eval generation, gate, adapter registry
    notify/      web push (VAPID), telegram, ntfy, quiet hours policy
    ambient/     WLED / Home Assistant light state mapping
    server/      composition root, auth, SSE, static PWA, /v1, /mcp, route mounting
    cli/         `ot` CLI
    web/         React PWA
    devworld/    synthetic "demo world" seed generator (fictional persona) for dev and e2e
  python/dream-trainer/   ot_dream package (PyTorch/PEFT), pytest
  deploy/                 install.sh, lib/*.sh, quadlets/, systemd/, nftables/, containers/, polkit/
  docs/                   user guide, app SDK, agent-skills/, llms.txt
  tests/e2e/              Playwright
```

**Rule:** every domain package exports `create<X>(deps): X` plus `http(deps): Hono` (its routes) and `tools(deps): ToolProvider`. Only `packages/server/src/main.ts` wires the packages together. A package must not import another domain package's internals; it may import `shared` and `kernel`, and other packages only through interfaces in `shared`.

### 3.2 Module responsibilities
| Package | Responsibility | Key exports |
|---|---|---|
| shared | Single source of truth for types and contracts | `api.ts` (zod per route), `events.ts`, `interfaces.ts` |
| kernel | Cross-cutting runtime | `EventBus`, `JobQueue`, `Clock`, `Settings`, `log` |
| db | Connection and migrations | `openDb(path)`, `migrate(db)` |
| inference | Talks to engines; starts and stops Quadlets; downloads models | `createChatEngine`, `createEmbedEngine`, `createSupervisor`, `createModelRegistry` |
| agent | Conversation and run lifecycle, context engineering, tools, permissions | `createAgent`, `ToolRegistry`, `PermissionGate` |
| memory | Layer 2 plus the global retrieval index | `createMemory`, `Retriever` |
| proactive | Home, scheduler, automations | `createProactive`, `Scheduler` |
| apps | App lifecycle, MCP, OAuth, secrets | `createApps`, `Vault` |
| connectors | First-party apps implementing `BuiltinApp` | `builtinApps: BuiltinApp[]` |
| browser / sandbox | Browser control; user-authored tools | `createBrowser`, `createSandbox` |
| speech | STT, TTS, meetings | `createSpeech` |
| map | Context map | `createMap` |
| dream | Layer 3 | `createDream` |
| notify / ambient | Outbound notifications; LEDs | `createNotifier`, `createAmbient` |
| server | HTTP surface, auth, SSE, composition | `main.ts` |

### 3.3 SQLite schema (`packages/db/migrations/0001_init.sql`)
Timestamps are Unix ms integers. JSON is stored as TEXT. Migration number ranges are reserved per work chunk (§8) to avoid collisions.

```sql
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;

CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);

-- auth & devices
CREATE TABLE credentials(id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('passphrase','passkey','recovery','api_key')),
  label TEXT, secret_hash TEXT, public_key BLOB, sign_count INTEGER, scopes TEXT,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
CREATE TABLE devices(id TEXT PRIMARY KEY, name TEXT NOT NULL, user_agent TEXT,
  push_endpoint TEXT, push_p256dh TEXT, push_auth TEXT, notify INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, last_seen_at INTEGER);
CREATE TABLE sessions(id TEXT PRIMARY KEY, device_id TEXT REFERENCES devices(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);

-- convo & global store
CREATE TABLE threads(id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('main','side','card','bulletin','system','automation','meeting')),
  title TEXT, parent_thread_id INTEGER, parent_node_id INTEGER, card_id TEXT,
  hidden INTEGER NOT NULL DEFAULT 0, last_read_node_id INTEGER, latest_node_id INTEGER,
  slot_hint INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
-- seeded rows: (0,'main','Main'), (-1,'bulletin','Bulletin'), (-2,'system','System')
CREATE TABLE nodes(id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES threads(id), run_id TEXT,
  role TEXT NOT NULL CHECK(role IN('user','assistant','tool','context','system','event')),
  kind TEXT NOT NULL CHECK(kind IN('message','thinking','tool_call','tool_result','summary',
        'context_item','action','card_ref','approval','meeting','lesson_ref')),
  content TEXT NOT NULL DEFAULT '', data TEXT,            -- data: tool args/results, citations, chips
  reply_to INTEGER, status TEXT NOT NULL DEFAULT 'ok',
  pending_user_response INTEGER NOT NULL DEFAULT 0,
  covers_from INTEGER, covers_to INTEGER,                 -- summary nodes (LCM)
  tokens INTEGER, source_app TEXT, source_uri TEXT, occurred_at INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX nodes_thread ON nodes(thread_id, id);
CREATE INDEX nodes_run ON nodes(run_id);
CREATE TABLE runs(id TEXT PRIMARY KEY, thread_id INTEGER NOT NULL,
  trigger TEXT NOT NULL CHECK(trigger IN('user','card','schedule','proactive','worker','dream','api')),
  status TEXT NOT NULL CHECK(status IN('queued','running','ok','error','interaction_required',
        'interrupted','timeout','fence_lost')),
  slot INTEGER, adapter_id TEXT, started_at INTEGER, ended_at INTEGER, error TEXT, metrics TEXT);
CREATE TABLE run_steps(run_id TEXT NOT NULL, step INTEGER NOT NULL,
  manifest TEXT NOT NULL,          -- {prompt_hash, insights_asof, summary_ids, node_ids, memory_ids, toolset_hash}
  completion_node_id INTEGER, PRIMARY KEY(run_id, step));
CREATE TABLE prompt_versions(hash TEXT PRIMARY KEY, body TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE attachments(id TEXT PRIMARY KEY /* sha256 */, mime TEXT NOT NULL, bytes INTEGER NOT NULL,
  filename TEXT, caption TEXT, thumb_id TEXT, created_at INTEGER NOT NULL);
CREATE TABLE node_attachments(node_id INTEGER NOT NULL, attachment_id TEXT NOT NULL,
  PRIMARY KEY(node_id, attachment_id));

-- retrieval index (nodes, memories, context items, documents, captions)
CREATE TABLE chunks(id INTEGER PRIMARY KEY, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL, text TEXT NOT NULL, occurred_at INTEGER, embedded INTEGER NOT NULL DEFAULT 0);
CREATE INDEX chunks_owner ON chunks(owner_type, owner_id);
CREATE VIRTUAL TABLE chunks_fts USING fts5(text, content='chunks', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[1024] distance_metric=cosine);
-- triggers keep chunks_fts in sync (insert/delete/update)

-- memory (layer 2)
CREATE TABLE profile_entries(id TEXT PRIMARY KEY, key TEXT NOT NULL, value TEXT NOT NULL,
  source_node_ids TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retired_at INTEGER);
CREATE TABLE memories(id TEXT PRIMARY KEY, text TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]',
  entity_ids TEXT NOT NULL DEFAULT '[]', importance REAL NOT NULL DEFAULT 0.5,
  source_node_ids TEXT, superseded_by TEXT, retired_at INTEGER, retire_reason TEXT,
  created_by TEXT NOT NULL CHECK(created_by IN('agent','user','app','review')),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE insights(id TEXT PRIMARY KEY, text TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN('global','thread','situational')), scope_ref TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, retired_at INTEGER);
CREATE TABLE insight_changes(id TEXT PRIMARY KEY, insight_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN('create','update','retire')), before_text TEXT, after_text TEXT,
  cause_kind TEXT NOT NULL CHECK(cause_kind IN('feedback','correction','tool_error','observation',
        'user_edit','approval_rejected','draft_edit','review')),
  cause_node_ids TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, dreamed_in TEXT);
CREATE TABLE entities(id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN('person','project','org','place','event','topic')),
  name TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', summary TEXT, avatar_attachment_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE entity_links(entity_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
  rel TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1, valid_from INTEGER, valid_to INTEGER,
  PRIMARY KEY(entity_id, target_type, target_id, rel));

-- proactive
CREATE TABLE context_items(id TEXT PRIMARY KEY, app_id TEXT NOT NULL, connection_id TEXT,
  external_id TEXT, content TEXT NOT NULL, uris TEXT NOT NULL DEFAULT '[]',
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN('low','normal','high','urgent')),
  occurred_at INTEGER, ingested_at INTEGER NOT NULL,
  triage TEXT NOT NULL DEFAULT 'pending' CHECK(triage IN('pending','noise','memory','card','act','notify')),
  triaged_at INTEGER, node_id INTEGER, UNIQUE(app_id, connection_id, external_id));
CREATE TABLE cards(id TEXT PRIMARY KEY, kind TEXT NOT NULL, app_id TEXT, connection_id TEXT,
  title TEXT NOT NULL, body TEXT, data TEXT NOT NULL DEFAULT '{}', actions TEXT NOT NULL DEFAULT '[]',
  live TEXT, priority INTEGER NOT NULL DEFAULT 50, score REAL NOT NULL DEFAULT 0,
  dedupe_key TEXT UNIQUE, thread_id INTEGER, source_context_ids TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN('active','dismissed','expired','done')),
  engaged_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER);
CREATE TABLE approvals(id TEXT PRIMARY KEY, run_id TEXT, thread_id INTEGER, node_id INTEGER,
  card_id TEXT, tool TEXT NOT NULL, args TEXT NOT NULL, connection_id TEXT, reason TEXT,
  reviewer_verdict TEXT, state TEXT NOT NULL DEFAULT 'pending'
  CHECK(state IN('pending','approved','rejected','expired')),
  created_at INTEGER NOT NULL, decided_at INTEGER);
CREATE TABLE schedules(id TEXT PRIMARY KEY,
  owner TEXT NOT NULL CHECK(owner IN('user','app','system')), app_id TEXT, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN('interval','always','times','once','cron')),
  spec TEXT NOT NULL,              -- {every:'15m',daily_window:['08:00','22:00'],allowed_days:[...]} | {run_times:['09:00']} | {at:ts}
  action TEXT NOT NULL,            -- {type:'prompt',prompt,thread_id} | {type:'app_cycle'} | {type:'tool',tool,args} | {type:'job',job}
  gate_tool TEXT, enabled INTEGER NOT NULL DEFAULT 1, next_run_at INTEGER, last_run_at INTEGER,
  last_status TEXT, created_at INTEGER NOT NULL);
CREATE TABLE jobs(id TEXT PRIMARY KEY, type TEXT NOT NULL, payload TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 50,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN('queued','running','done','failed','cancelled')),
  run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
  locked_until INTEGER, dedupe_key TEXT UNIQUE, result TEXT, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX jobs_ready ON jobs(state, run_at, priority);

-- apps
CREATE TABLE apps(id TEXT PRIMARY KEY /* bundle_id */, name TEXT NOT NULL, version TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN('builtin','container','remote_mcp','local')),
  manifest TEXT NOT NULL, image_digest TEXT, enabled INTEGER NOT NULL DEFAULT 1,
  installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE connections(id TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  label TEXT NOT NULL, account_hint TEXT,
  permission TEXT NOT NULL DEFAULT 'default' CHECK(permission IN('default','read_only','read_write','auto_review')),
  review_notes TEXT, allow_proactive_writes INTEGER NOT NULL DEFAULT 0, vault_ref TEXT,
  status TEXT NOT NULL DEFAULT 'ok' CHECK(status IN('ok','needs_auth','error','disabled')),
  consecutive_auth_failures INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE tool_index(qualified_name TEXT PRIMARY KEY /* app.conn.tool */, app_id TEXT NOT NULL,
  connection_id TEXT, name TEXT NOT NULL, description TEXT NOT NULL, input_schema TEXT NOT NULL,
  annotations TEXT NOT NULL DEFAULT '{}', icon TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE user_tools(id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT NOT NULL,
  input_schema TEXT NOT NULL, path TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  created_by_node_id INTEGER, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
CREATE TABLE skills(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
  path TEXT NOT NULL, app_id TEXT);

-- map
CREATE TABLE map_items(id TEXT PRIMARY KEY, item_type TEXT NOT NULL, item_id TEXT NOT NULL,
  title TEXT NOT NULL, preview TEXT, thumb_id TEXT, occurred_at INTEGER,
  x REAL, y REAL, z REAL, cluster_path TEXT, epoch INTEGER NOT NULL);
CREATE TABLE map_clusters(id TEXT PRIMARY KEY, parent_id TEXT, depth INTEGER NOT NULL, label TEXT NOT NULL,
  size INTEGER NOT NULL, x REAL NOT NULL, y REAL NOT NULL, radius REAL NOT NULL,
  centroid BLOB NOT NULL, view TEXT NOT NULL CHECK(view IN('all','now')), epoch INTEGER NOT NULL);

-- dream (layer 3)
CREATE TABLE dreams(id TEXT PRIMARY KEY, night TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN('scheduled','generating','awaiting_review','training','evaluating',
        'promoted','rejected','skipped','aborted','failed')),
  adapter_id TEXT, summary TEXT, lessons_count INTEGER NOT NULL DEFAULT 0, scored_tokens INTEGER,
  duration_setting TEXT, palette TEXT, evals TEXT, log_path TEXT,
  started_at INTEGER, ended_at INTEGER);
CREATE TABLE lessons(id TEXT PRIMARY KEY, dream_id TEXT, moment_node_id INTEGER NOT NULL,
  moment_run_id TEXT, moment_step INTEGER, insight_change_id TEXT,
  category TEXT NOT NULL CHECK(category IN('intent','preference','voice','tool_use','recovery','grounding')),
  text TEXT NOT NULL, applies_to TEXT NOT NULL DEFAULT '[]', split TEXT NOT NULL CHECK(split IN('train','heldout')),
  lint TEXT, rejected INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE adapters(id TEXT PRIMARY KEY, dream_id TEXT, parent_id TEXT, base_model TEXT NOT NULL,
  rank INTEGER NOT NULL, path TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN('candidate','active','previous','retired','rejected')),
  metrics TEXT, created_at INTEGER NOT NULL, promoted_at INTEGER);

-- meetings, audit, event log
CREATE TABLE meetings(id TEXT PRIMARY KEY, title TEXT, mode TEXT NOT NULL CHECK(mode IN('in_person','online')),
  thread_id INTEGER, audio_attachment_id TEXT, started_at INTEGER NOT NULL, ended_at INTEGER, summary TEXT);
CREATE TABLE audit_log(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT, details TEXT);
CREATE TABLE events(seq INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL);
```

### 3.4 HTTP API (all under `/api`, cookie session or `Authorization: Bearer <api_key>`)

Every request and response body is a zod schema in `packages/shared/src/api.ts`.

**Auth and devices** (`server`): `POST /auth/setup` (first run), `POST /auth/login`, `POST /auth/passkey/{register,login}/{options,verify}`, `POST /auth/recovery`, `POST /auth/logout`, `GET|DELETE /devices[/:id]`, `POST /devices/:id/push` (subscription), `GET /push/vapid`, `GET|POST|DELETE /api-keys`.

**Convo** (`agent/http.ts`):
- `GET /threads?include_hidden=` and `POST /threads` `{kind:'side', parent_node_id?, title?}`
- `PATCH /threads/:id` `{title}`; `POST /threads/:id/{hide,restore,read,interrupt}`
- `GET /threads/:id/nodes?before=&limit=` (paged backwards; Main is infinite)
- `POST /threads/:id/messages` `{text, attachment_ids[], reply_to?, mode:'send'|'queue'|'steer', voice?:bool}` returns `202 {node_id, run_id}`
- `GET /nodes/:id` (includes in-progress buffered content)
- `POST /approvals/:id` `{decision:'approve'|'reject', note?}`
- `GET /search?q=&thread=&limit=` returns FTS5 snippets with `<mark>`
- `POST /attachments` (multipart; returns sha256 id); `GET /attachments/:id[/thumb]`
- `GET /runs/:id/events` (SSE filtered to one run, for the CLI)
- `GET /long-jobs?thread_id=&limit=` (newest first, with the long-context state), `POST /long-jobs` returns `202 {job}`, `GET /long-jobs/:id`, `POST /long-jobs/:id/cancel` (long-context jobs, §1.4 L4)
- `GET /tools/icons` (Phosphor icon per tool for the trace, A10)

**Home** (`proactive/http.ts`): `GET /home/cards`, `POST /home/cards/:id/{dismiss,engage,action}` `{action_id}`, `POST /home/cards/:id/ask` `{text}` (creates or uses the card thread), `GET|POST|PATCH|DELETE /schedules[/:id]`, `POST /schedules/:id/run`.

**Memory** (`memory/http.ts`): `GET|POST|PATCH|DELETE /memory/profile[/:id]`, `/memory/items[/:id]?q=&tag=`, `GET /memory/tags?prefix=`, `GET|PATCH|DELETE /memory/insights[/:id]`, `GET|PUT /memory/custom-instructions`, `GET /memory/entities[/:id]`.

**Map** (`map/http.ts`): `GET /map?view=all|now&epoch=` (clusters plus a compact item array of x, y, cluster, type), `GET /map/clusters/:id/items`, `POST /map/query` `{q}` returns `{highlight_ids, focus_cluster_id, answer_run_id}`, `POST /map/projects` `{name, query}`, `GET|POST /map/moodboards`, `GET|DELETE /map/moodboards/:id`.

**Dream** (`dream/http.ts`): `GET /dreams`, `GET /dreams/:id`, `GET /dreams/pending-lessons`, `POST /lessons/:id/{reject,restore}`, `POST /adapters/:id/activate`, `POST /adapters/reset` (base model), `POST /dreams/run-now`, `POST /dreams/wake` (abort), `GET|PUT /dreams/settings` `{window:['01:00','07:00'], duration:'light'|'regular'|'deep', review_before:bool, enabled:bool}`.

**Apps** (`apps/http.ts`): `GET /apps/catalog?q=`, `GET /apps`, `POST /apps/install` `{source}` returns an install session, `POST /apps/install/:session/step` `{answers}`, `DELETE /apps/:id`, `GET|POST /apps/:id/connections`, `PATCH /connections/:id` `{label, permission, review_notes, allow_proactive_writes}`, `POST /connections/:id/reconnect`, `DELETE /connections/:id?purge_data=`, `POST /apps/update` `{source?, app_id?, dry_run?}` (redeploy an installed app; emits `app.updated`), `GET /apps/:id/update` (what an update would change), `GET /apps/data` (what each source brought in, removed ones included), `DELETE /connections/:id/data` and `DELETE /apps/:id/data` ("Delete data from this connection", O10), `GET /oauth/callback`, `GET /oauth/client-metadata.json` (no auth; public OAuth client metadata, 404 when `server.oauth_client_metadata` turns it off), `POST /apps/context` (app token; `submit_text` equivalent), `GET /permissions/global`, `PUT /permissions/global`.

**Speech** (`speech/http.ts`): `POST /speech/transcribe` (audio/webm|ogg|wav) returns `{text, segments}`, `POST /speech/tts` `{text, voice}` returns audio/ogg, `POST /meetings`, `POST /meetings/:id/audio` (chunk upload, ordered `seq`), `POST /meetings/:id/end`.

**System** (`server/routes/system.ts`): `GET /system/status` (engines, slots, tok/s, memory, Dream mode, air-gap), `GET|PUT /system/profile`, `POST /system/airgap` `{on}`, `GET /system/airgap/verify`, `POST /system/remote` `{on}`, `GET /system/updates`, `POST /system/updates/apply`, `POST /system/backup`, `POST /system/factory-reset` `{keep_models}`, `GET /settings`, `PUT /settings`, `POST /system/updates/check` (forced check), `POST /system/updates/download` (202, background), `GET /system/storage`. `GET /system/updates` also carries `downloading`, `downloading_version`, `download_error`, `can_download` and `apply_after_download`.

**Sandbox** (`sandbox/http.ts`, Settings → Tools): `GET /sandbox/tools`, `GET|PATCH|DELETE /sandbox/tools/:name`, `GET /sandbox/skills`.

**Browser** (`browser/index.ts`, Settings → Browser): `GET /browser/profiles`, `DELETE /browser/profiles/:profile`, `PUT /browser/profiles/:profile/sites` `{site}`, `DELETE /browser/profiles/:profile/sites/:site`.

**Shortcuts** (iOS Shortcuts recipes): `POST /shortcuts/ask` `{text}` waits up to 60 s and returns `{text}`; `GET /shortcuts/summary` returns the top 3 cards as text.

**Events** (`server/sse.ts`): `GET /events` is SSE. Frames have the shape `id: <seq>`, `event: <type>`, `data: <json>`, and `Last-Event-ID` triggers replay from the `events` table. `node.delta` frames carry a seq but are not persisted. After a reconnect, the client refetches running nodes with `GET /nodes/:id`. Event types (`shared/events.ts`):
`thread.updated, node.created, node.delta {node_id, run_id, channel:'text'|'thinking'|'tool_args', delta}, node.completed, run.status, approval.created, approval.decided, card.upserted, card.removed, schedule.fired, memory.changed, map.updated, dream.progress {dream_id, phase, pct, line}, dream.finished, app.needs_auth, app.installed, app.updated {app_id, from_version, version}, app.reconnected {app_id, connection_id}, app.install_ended {session_id, app_id, connection_id, status:'error'|'cancelled', error}, notification, system.status, ambient.state`. A redeploy (`POST /apps/update`) emits `app.updated`, not `app.installed`.

**OpenAI-compatible** (`server/routes/openai.ts`, API key with scope `infer`): `GET /v1/models`, `POST /v1/chat/completions` (proxied to core: streaming, tools, images, `reasoning: {enabled}` mapped to the reasoning effort), `POST /v1/embeddings`. `/if2/v1/*` is an alias.

**MCP server** (`server/routes/mcp.ts`, API key with scope `mcp`), streamable HTTP at `/mcp` (MCP 2026-07-28, stateless). Tools: `convo_send`, `convo_history`, `memory_search`, `memory_write`, `home_cards`, `schedule_create`. This lets Claude Code or Codex drive the box, the role agent skills play for Truffle One.

### 3.5 Push
- **VAPID** keys are generated at install and stored in the vault. `web-push` 4.0.0 sends to every device with `notify=1`.
- **Payload** uses the Declarative Web Push format so it works on iOS 18.4+ without a service worker, and our SW's `push` handler reads the same JSON elsewhere:
  `{"web_push":8030,"notification":{"title":"…","body":"…","navigate":"https://box.ts.net/convo?node=123","tag":"card:abc"},"app_badge":"3"}`
- **Policy** (`notify/policy.ts`): urgency mapping (urgent bypasses quiet hours), quiet hours (default 23:00–07:30), a dedupe window of 10 min per tag, and fallback channels (Telegram bot or ntfy) if no push subscription exists.

---

## 4. Agent design

### 4.1 Run lifecycle and tool-calling loop
```
POST message ─► nodes(user) ─► RunManager.enqueue(thread, trigger)
  RunManager: one active run per thread; priority queue over 4 engine slots
     Main(0)=slot0  Bulletin(-1)=slot1  side/card=slot2 (LRU + slot save/restore)  workers/system=slot3
     A higher-priority run may preempt slot3 work (abort; the job is retried, so it must be idempotent)
  loop (max 40 steps, 10 min wall clock → timeout):
     ctx = ContextAssembler.build(thread, step)        // §4.4, records run_steps.manifest
     stream = engine.chat({messages: ctx, tools: toolset(thread), slot, reasoning})
        → emit node.delta (thinking / text / tool_args); persist nodes on completion
     for each tool_call (readOnly calls run in parallel, writes run sequentially):
        decision = PermissionGate.check(call)          // §4.3
        allow   → execute → tool_result node (errors become tool_result status=error → reflector signal)
        approve → approvals row + approval node + push; run status=interaction_required; the loop parks
                  (resumes on decision; a rejection gives the tool result "user rejected: <note>")
        deny    → tool_result "blocked by permission (read_only)"
     steering: messages sent with mode=steer are injected as user nodes before the next step;
               mode=queue messages start a new run after this one finishes
     stop when the assistant turn has no tool calls
  after the run: jobs.enqueue('memory.reflect', {thread, since_node}) debounced 90 s;
                 ambient state → idle; unread++ if no client is viewing
Interrupt: AbortController → the engine HTTP request is closed (llama-server stops generating) → status interrupted
Engine restart mid-run → status fence_lost, then auto-retried once
```
`packages/agent/src/runtime/pi.ts` adapts pi-agent-core's agent loop, steering and follow-up queues and tool hooks to the `AgentRuntime` interface. `pi-ai` is configured with an OpenAI-compatible provider pointing at `http://127.0.0.1:7301/v1` (or 7303 for Gufo).

### 4.2 Built-in tools and the stable toolset
Changing the `tools` array would invalidate llama.cpp's prompt-prefix cache, and cold prefill runs at about 900 tok/s. So **each thread kind has a fixed toolset**, and app tools are reached through two meta-tools.

| Tool | Provider | Notes |
|---|---|---|
| `tools_find(query, app?)` | agent | Hybrid search over `tool_index` and `user_tools`; returns names, descriptions and JSON schemas as text |
| `app_call(tool, args)` | agent | Validates `args` against the indexed schema, then the permission gate, then MCP `tools/call` |
| `history_search(query, thread?, from?, to?)`, `history_read(node_from, node_to)`, `history_expand(summary_id)` | agent | LCM navigation across all threads |
| `context_message(thread, text)`, `threads_list()` | agent | Cross-context messaging |
| `memory_search`, `memory_write`, `memory_update`, `memory_retire`, `profile_set`, `insight_write`, `insight_revise` | memory | |
| `reminder_create`, `schedule_create/list/update/delete` | proactive | |
| `home_card_upsert`, `home_card_remove` | proactive | Bulletin and System threads only |
| `notify_user(title, body, urgency, link?)` | notify | |
| `web_search(q)`, `web_fetch(url)` | connectors/web | Disabled in air-gap |
| `browser_open/snapshot/click/type/select/screenshot/close(profile?)` | browser | Writes are classed destructive (form submits); the gate applies |
| `attachment_read(id)`, `doc_extract(id)` | agent | PDF via pdf.js, DOCX via mammoth |
| `app_search`, `app_install`, `app_uninstall`, `connection_status` | apps | Install and uninstall always require approval |
| `tool_create(name, description, schema, code)`, `tool_run(name, args)`, `skill_read(name)` | sandbox | `tool_create` requires approval |
| `map_query(q)`, `project_create(name, query)` | map | |
| `ambient_set(state|theme, until?)` | ambient | |
| `ask_frontier(prompt, include_node_ids?)` | inference | Disabled unless configured; approval per policy |

As in Truffle One, there is no per-thread allowlist: any installed tool is reachable through `tools_find` and `app_call`. Tools the user uses most (top 8 by recent usage) are inlined into the toolset when a thread is created and refreshed only at compaction boundaries.

### 4.3 Permission gate
```
effective = connection.permission == 'default' ? settings.global_permission : connection.permission
isWrite   = !annotations.readOnlyHint || annotations.destructiveHint || tool ∈ ALWAYS_WRITE (payments, send, purchase, delete)
if !isWrite                         → allow
if effective == 'read_only'         → deny
if trigger ∈ {proactive, schedule} && !connection.allow_proactive_writes → approve   // proactive writes default to asking
if effective == 'read_write'        → allow (but tools tagged payment → approve, unless setting "auto-pay under $X")
if effective == 'auto_review'       → reviewer (slot3, reasoning low, JSON {verdict:'allow'|'escalate', reason})
                                       given: the user's review_notes, the tool, args, thread excerpt, insights
                                       allow → execute; escalate → approve
```
Every decision is written to `audit_log`. A rejected approval creates an `insight_changes` candidate (cause `approval_rejected`) through the reflector.

### 4.4 Context assembly (prefix-cache aware)
Order, from most stable to most volatile:
1. **System prompt** (versioned in `prompt_versions`): identity and display name, operating rules (citations, tool etiquette, proactive etiquette), date granularity (day only, to keep the prefix stable).
2. **Custom instructions** and the **user profile** (capped at 1.5K tokens).
3. **Global insights** (capped at 1.5K tokens, most recently revised first).
4. **Thread-scoped and situational insights** (situational insights selected by embedding match on the thread's last summary).
5. **Compaction summaries**, oldest first.
6. **Recent raw nodes**.
7. **Bulletin digest**: "Since your last turn: …" (up to 10 events from other contexts, such as runs finished, cards created and messages received). It is appended as a context node.
8. **Retrieved recall** for the newest user message: memories (top 5) and history snippets (top 3), at most 750 tokens, appended as a context node *after* the user message. This keeps everything before it cacheable.

Items 1–4 change rarely. A chat keeps the ones it started with until compaction, a reset or a restart, because the engine would read the whole thread again; what changed is appended to the next message as a context node, so edits still take effect on the next turn. The `run_steps.manifest` records exactly what was included, which lets Dream reconstruct the prompt.

### 4.5 Layer 1: LCM compaction
- **Trigger:** the active context of a thread exceeds **96K tokens** (slots are 131K).
- **Action:** take the oldest raw nodes that are not yet summarised (about 40K tokens, aligned to turn boundaries) and produce a `summary` node with `covers_from` and `covers_to`. Its content follows a template: *Topics; Decisions; Open loops; People and entities; "Worth recalling if…" hints*, with node-id anchors like `[n:12345]`.
- **Result:** the active context becomes [prefix] + all summaries + nodes after `covers_to`. When summaries exceed 16K tokens, they are summarised again into a level-2 summary that covers the level-1 ones.
- **Lossless guarantee:** nothing is deleted. `history_expand(summary_id)` returns the covered nodes, paged, and anchors let the model jump directly to them.
- Compaction runs on slot 3 between runs. For Main, the next run restores slot 0 from the slot save made after compaction, so there is no cold prefill.

### 4.6 Layer 2: structured memory write and 4-way TEMPR recall pipeline
Designed around late-2026 LongMemEval/LoCoMo evidence (`docs/research/structured-memory.md`): typed cognitive memory banks, bi-temporal ADD-only history, write-time coreference/date normalization, canonical entity aliasing, 4-way hybrid retrieval + cross-encoder reranking, and source-trust anti-poisoning boundaries — all inside our single SQLite file.

**Schema extension (`packages/memory/migrations/0200_structured_memory.sql`, owned by Chunk 3):**
- Adds to `memories`: `kind TEXT NOT NULL DEFAULT 'fact' CHECK(kind IN('fact','episode','preference','decision'))`, `valid_from INTEGER`, `valid_to INTEGER`, `confidence REAL NOT NULL DEFAULT 0.85`, `trust TEXT NOT NULL DEFAULT 'agent' CHECK(trust IN('user','agent','external'))`.
- Adds to `profile_entries`: `valid_from INTEGER`, `valid_to INTEGER`, `superseded_by TEXT`, `trust TEXT NOT NULL DEFAULT 'user' CHECK(trust IN('user','agent','external'))`.
- Adds `entity_aliases(alias_norm TEXT NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY(alias_norm, entity_id))` plus reverse indexes `memories(valid_to, retired_at, kind)` and `entity_links(target_type, target_id)` for fast O(1) alias lookup and 1–2 hop graph traversal.

**Indexing:** every node (user, assistant and tool result over 200 characters), context item, memory, entity summary, extracted document and image caption is chunked (512 tokens, 64 overlap). Chunks go into `chunks` and `chunks_fts`, and a `memory.embed` job batches 64 per call to `/v1/embeddings` (`harrier-oss-v1-0.6b`) and fills `chunks_vec`. Images get a caption from the core model with vision (slot 3, low priority), and the caption is embedded.

**4-way TEMPR Recall + Rerank (`retrieve.ts`, `graph.ts`, `temporal.ts`, `rerank.ts`):**
1. **Leg 1 — Lexical (FTS5 BM25):** top 50 candidates.
2. **Leg 2 — Semantic (`sqlite-vec` cosine):** top 50 candidates (query with Harrier's instruction prefix).
3. **Leg 3 — Entity-graph hop (`graph.ts`):** match entities mentioned in the query via `entity_aliases` + FTS on `entities`, traverse 1–2 hops across `entity_links` (`valid_to IS NULL`, or overlapping the query time window) with hop decay `0.65`, returning up to 30 entity-connected memories, nodes and context items.
4. **Leg 4 — Temporal filter (`temporal.ts`):** parse explicit/relative time expressions from the query (or honour explicit `as_of` / `from` / `to` / `include_historical` opts). By default prefer active truths (`valid_to IS NULL`); when a query asks about a past period, include superseded rows whose `[valid_from, valid_to]` interval overlaps that window and annotate them with their validity range.
5. **Fusion & weighting:** fuse all legs with RRF (`k=60`) → boost by owner/memory kind (`profile` 1.3, `decision`/`preference` 1.35, `fact` 1.2, `episode` 1.05, `node` 1.0, `context_item` 0.9) → multiply by trust weight (`user` 1.1, `agent` 1.0, `external` 0.85) → apply recency decay (45-day half-life for raw nodes and `episode` memories; none for active `fact`/`decision`/`preference`).
6. **Cross-encoder rerank (`rerank.ts`):** send top 40 fused candidates to `RerankEngine` (`mxbai-rerank-large-v2` via `/v1/rerank`, 1.5 s timeout). Blend normalised rerank score with temporal/trust validity. If the reranker is disabled or unreachable, skip cleanly and keep step 5's ranking.
7. **Diversity & pack:** apply MMR (`λ=0.7`) and pack into the token budget (750 tokens). Results carry source metadata for citation chips plus `[valid_from..valid_to]` markers on historical facts.

**Structured Write (`reflector.ts`, `entities.ts`):** a job on slot 3 with reasoning off and a JSON-schema response format. Its input is the nodes since the last reflection (with message timestamps and source provenance), the top 20 related active memories, current insights, canonical entity matches, and any tool errors or approval rejections in the window. Its output:
```json
{"profile":[{"key","value","valid_from?","source_node_ids"}],
 "memories":[{"op":"create|update|retire","id?","kind":"fact|episode|preference|decision","text","valid_from?","valid_to?","confidence?","tags","entities":[{"kind","name","aliases?"}],"source_node_ids"}],
 "relations":[{"from":{"kind","name"},"rel","to":{"kind","name"},"valid_from?","valid_to?"}],
 "insights":[{"op":"create|update|retire","id?","text","scope","scope_ref?","cause_kind","cause_node_ids"}],
 "corrections":[{"old":"…","new":"…","source_node_ids"}]}
```
Write-time guarantees:
- **Coreference & absolute-date normalization:** the Reflector prompt requires every memory/profile statement to be self-contained — resolving pronouns to canonical entity names and relative dates (*"yesterday"*, *"next Tuesday"*) to ISO-8601 dates anchored to the turn timestamp.
- **Bi-temporal ADD-only superseding:** `update` on an existing `memory` or `profile_entry` **never overwrites `text` in place**. It closes the previous row (`valid_to = event_ts ?? now`, `retired_at = now`, `superseded_by = new_id`) and inserts a fresh row (`valid_from = event_ts ?? now`, `valid_to = NULL`). Cosine > 0.92 dedupe checks semantics: identical restatements reinforce `confidence` and `updated_at`; state changes supersede via ADD-only.
- **Canonical entity resolution (`entities.ts`):** before creating an entity, match normalized names/aliases in `entity_aliases` (lowercased, diacritic-folded) and same-kind entity embeddings (cosine > 0.88). Merge new aliases onto the existing canonical entity and write `entity_links` with `valid_from`/`valid_to`.
- **Trust & anti-poisoning gate:** derive `trust` from the causing source (`user` for direct user turns/edits, `agent` for agent synthesis, `external` for ingested `context_items` from mail/chat/web). **`external`-trust sources may create `external`-trust memories/episodes, but cannot overwrite or retire `user`-trust profile entries, decisions or insights** — conflicting external claims are recorded as lower-trust candidates or flagged for user review.
- Every insight op writes an `insight_changes` row, and every correction enqueues a `memory.sweep` job. User edits in Settings write `trust='user'` and `insight_changes` with `cause_kind='user_edit'`.

**Sweeper (`sweeper.ts`):** for each correction, a 4-way search finds active memories, profile entries and insights referencing `old`. For each item needing change, it applies ADD-only superseding (closing `valid_to` + `superseded_by` on the old row and inserting the updated row) while honouring trust boundaries. Every change is logged and a `memory.changed` event is emitted.

**Weekly review (`weekly-review.ts`, Sunday 02:00, before Dream):** pages through the profile, memories, entities and insights in batches of 50 with the newest related entries as context. It retires superseded or stale entries with reasons, decays low-confidence stale episodes, merges duplicate entities (`entity_aliases` + re-pointed `entity_links`), refreshes entity summaries, and mines repeated manual workflows into proposal cards (H9).

### 4.7 Layer 3: Dream (nightly consolidation into weights)

#### 4.7.1 State machine (`dream/orchestrator.ts`)
```
scheduled ──(in window && idle ≥ 45 min && enabled && profile=standard)──► generating
generating: datagen agent (core, slot 3, System thread −2) → lessons → lint → dataset export
  └─ if lessons < 40 or scored tokens < 50K → skipped ("still gathering"; lessons carry over)
  └─ if review_before → awaiting_review (dream starts the next night with approved lessons)
training: supervisor stops ot-llm-core and ot-llm-embed; queue user messages ("Dreaming — back by 05:40", plus a Wake button)
  podman run ot-dream-trainer: teacher pre-pass → train (time-boxed) → likelihood evals (candidate vs best) → export GGUF
evaluating: start core with --lora best,candidate; run IFEval + Hermes-FC against each scale config; gate.ts decides
promoted | rejected → restart core with the final adapter set; write the dream summary (core, first person); push "Dream finished"
Wake (user message or /dreams/wake) during training → SIGTERM trainer (checkpoint saved), restart core within ~60 s; status aborted
```
Idle means no user message, PWA foreground ping or `/v1` request for 45 minutes. The window defaults to 01:00–07:00. The duration setting maps to a total wall-clock budget: light 2h, regular 4h, deep 6h. The trainer receives `--deadline` and sizes its steps after measuring the first 5.

#### 4.7.2 Data generation (`datagen.ts`, `lint.ts`)
1. Read `insight_changes` where `dreamed_in IS NULL`. For each change, find the **moment**: the assistant completion (`run_steps.completion_node_id`) that preceded or caused it, using `cause_node_ids`.
2. The datagen agent (prompt in `dream/prompts/datagen.md`) writes a **lesson**: a general behavioural principle categorised as intent, preference, voice, tool_use, recovery or grounding.
3. It searches history (`history_search`) for **other moments where the same lesson applies**, up to 8, and records them in `applies_to`.
4. It also mines independent moments: tool errors followed by recovery, approvals the user rejected, drafts the user edited before sending (voice), corrections, and ungrounded claims the user disputed.
5. **Lint:**
   - Reject the lesson if its 6-gram overlap with the original completion is above 0.15. This approximates the "no verbatim or replacement answer" rule.
   - Reject it if it references entities or facts that first appear in nodes created after the moment. The check extracts capitalised spans and numbers and FTS-matches them against later nodes only.
   - Reject it if it is longer than 600 characters.
6. Split by day hash: 85% train, 15% held out.
7. **Export:** for each (moment, lesson) pair, rebuild the exact prompt from `run_steps.manifest`, swapping the insight set:
   - `student_prompt`: insights as of the moment, from `insightsAsOf(ts)`.
   - `teacher_prompt`: insights after the change plus a `<lesson>` block inserted into the system section.
   - `completion`: the recorded completion tokens.
   - Personalization held-out items: `gold` (the user-edited or approved final version), `original` (the model's first version) and `authored` (the user's real messages with generic rewrites generated by the core model).

#### 4.7.3 Trainer container (`python/dream-trainer`)
- **Image:** `ghcr.io/opentruffle/dream-trainer:<ver>`, Ubuntu 24.04 base, Python 3.13, pinned to the stack that published reports show working on gfx1151 (`docs/research/strix-engines.md`; not yet run here):
  - torch 2.11.0+rocm7.13 from TheRock's gfx1151 index
  - Triton 3.6 ROCm
  - transformers 5.27, peft 0.18.1
  - flash-linear-attention 0.5.x (Gated DeltaNet)
  - bitsandbytes 0.50.0.dev0 built from source (`BNB_ROCM_VERSION=71`)
  - safetensors
  - llama.cpp `convert_lora_to_gguf.py` + `gguf-py` from the same pinned llama.cpp tag as the engine image, with `patches/` applied if Qwen4 conversion needs them

  Attention is eager or the model's own (SDPA crashed on Qwen3.5 in reports). We move to ROCm 10 wheels when they are published and verified.
- **Run:** `podman run --rm --name ot-dream-trainer-<night> --device /dev/kfd --device /dev/dri --group-add keep-groups --memory 96g --network none -v models/core-hf:/base:ro -v dream/<night>:/work -v adapters:/adapters -v evals:/evals:ro <trainer image> ot-dream run --config /work/config.json`. `--group-add keep-groups` keeps the service user's `video` and `render` groups under rootless Podman so `/dev/kfd` and `/dev/dri` are usable. The eval pack is mounted read-only at `/evals`; without it the run fails before training. The container has no network: it reads the owner's conversations and may execute model code shipped with the base checkpoint, and it needs nothing from outside (`packages/dream/src/trainer-client.ts`).
- **Model load:** `Qwen/Qwen4-35B-A3B` bf16, linear layers quantised NF4 (double quant), compute dtype bf16, gradient checkpointing.
- **LoRA:** r=16, α=32, dropout 0.05. Targets come from a regex allowlist in `targets.py`: attention q/k/v/o, Gated DeltaNet in/out projections and the shared-expert MLP. **Routed experts and the engram embeddings are frozen.** This sidesteps the grouped_mm MoE crash and saves memory. Module names are resolved from `named_modules()` at start and asserted by the smoke test.
- **Continual training:** the candidate is initialised from the active adapter; its parent is the active adapter. On the first night of each month, a **consolidation** run trains from the base on all non-rejected lessons (capped at 3x a normal night), which limits drift and removes rejected lessons from the weights.
- **Smoke test (`ot dream doctor`)** runs at install and after updates. It loads the model, runs 5 steps on synthetic data, saves, converts to GGUF, loads in llama-server and sends a chat. If it fails, `dream.mode='insights_only'` is set and the UI explains why.

#### 4.7.4 Objective (`loss.py`)
1. **Teacher pre-pass** (`teacher.py`, no grad): for each example, compute the teacher's top-k (k=64) log-probabilities on the completion tokens using teacher_prompt plus completion, with the **active adapter** enabled (the teacher is the current self, given the lesson). Results go to `teacher_topk.safetensors`. The remaining probability mass is kept as an "other" bucket.
2. **Student:** student_prompt plus completion, with the candidate adapter enabled.
3. **Token mask:** score only completion tokens, excluding the first 4 and last 4 (the end-of-text collapse guard).
4. **Disagreement:** `d_t = JS(p_s, p_t)` over the top-k-plus-other support.
5. **KL mix:** `α_t = sigmoid(γ·(τ − d_t))` with γ=8 and τ set to the median of d at step 0. Then `L_t = α_t·KL(p_s‖p_t) + (1−α_t)·KL(p_t‖p_s)`, which leans reverse (mode-seeking) on small disagreements and forward (covering) on large ones.
6. **Future weighting:** `w_t = 1 + β·mean(d_{t+1..t+16})` with β=2, then normalised. This follows FIPO.
7. **Signal focus:** keep the top 10% of tokens by `w_t·d_t`, which carries about 78% of the signal according to Deepshard's published description of the method (not measured here), plus a random 5% for regularisation.
8. **Anchor replay** (25% of batches): bundled generic chat and tool-trajectory data plus the user's unchanged moments, with `KL(p_s‖p_base)` where p_base comes from the adapter disabled under no_grad.
9. **Optimiser:** AdamW, lr 1e-4, cosine schedule, 3% warmup, grad clip 1.0, effective batch of 16 sequences, max sequence length 8192 (left-truncated context, completion always included).

#### 4.7.5 Evaluation and promotion (`evals_likelihood.py`, `dream/evalgen.ts`, `dream/gate.ts`)
- **Likelihood evals** run in PyTorch on the candidate and on the best adapter, each against the same base: 15 metrics, each on a fixed seed subset from the bundled `evals/` pack.
  1. FineWeb-Edu perplexity (300 docs)
  2. Wikitext perplexity
  3. MMLU-Pro subset (500, option log-likelihood)
  4. ARC-Challenge (300)
  5. HellaSwag (300)
  6. GSM8K gold-answer log-likelihood (200)
  7. MATH-500 gold log-likelihood (200)
  8. MBPP solution perplexity (200)
  9. HumanEval solution perplexity (164)
  10. Hermes function-calling trajectory perplexity (200)
  11. BFCL-style tool trajectories (200)
  12. Multi-turn chat perplexity (the user's held-out general turns)
  13. Multilingual perplexity (FLORES subset)
  14. Long-context needle log-likelihood (16K)
  15. Refusal/safety preference log-likelihood (100 pairs)
- **Generation evals** run on llama.cpp with both adapters loaded and scales toggled globally: IFEval (150 prompts, deterministic checkers) and Hermes Function Calling (100 prompts, AST match). These also prove the GGUF adapter serves correctly.
- **Personalization:** gold-standard perplexity, preference margin (mean per-token logp(gold) − logp(original), in nats/token) and authorship margin (logp(user's message) − logp(generic rewrite)), all on held-out lessons.
- **Gate:**
  - Noise is estimated by a paired bootstrap (1,000 resamples).
  - **Reject** if any metric regresses beyond max(2·SE, δ). The δ values are: perplexity +1.5% relative, accuracy-type −1.0 pt, IFEval/FC −2.0 pt.
  - **Promote** only if at least one personalization metric improves beyond 2·SE and none regresses.
  - On promotion: candidate becomes `active`, the old active becomes `previous`, and older adapters become `retired` but are kept on disk forever (rollback to any adapter).
  - Reset sets scale 0 for all adapters and restarts without `--lora`.
- **Summary:** after the gate, the core model writes a dream summary (`dream/prompts/summary.md`): one or two first-person sentences in the style "I'll …", grounded in the promoted lessons. The orb palette is derived by hashing the lesson categories, mixed cumulatively with the parent adapter's palette, so colours accumulate over time.

#### 4.7.6 Expected nightly timeline (regular, 4h)
| Phase | Time |
|---|---|
| Datagen + lint + export (core online, slot 3) | 30–50 min |
| Stop core, load trainer | ~5 min |
| Teacher pre-pass | 10–20 min |
| Training (budgeted to the deadline) | 60–120 min |
| Likelihood evals ×2 | 20–30 min |
| Convert, restart core, generation evals ×2 | 20–30 min |
| Gate, summary, slot restore | ~5 min |

### 4.8 Proactive scheduler and Home feed
- **Scheduler (`scheduler.ts`):** one croner tick per schedule, rebuilt from SQLite at boot. Missed ticks after sleep are coalesced into a single run. Runs never overlap. Schedules support `daily_window` and `allowed_days`/`forbidden_days`, and `always` keeps a long-running app process supervised. An optional `gate_tool` (a script gate) runs first; if it returns `{wake:false}`, the LLM is not invoked.
- **Ingest (`ingest.ts`):** sources are built-in connector cycles, container app JSONL output, `POST /apps/context`, IMAP IDLE events and webhooks. Each item is upserted into `context_items` (deduped by external_id), chunked and indexed.
- **Triage (`triage.ts`):** runs every 2 min in batches of up to 20, or immediately for `high`/`urgent`. It uses slot 3, reasoning off and a JSON-schema output: `{id, label: noise|memory|card|act|notify, why, urgency}`. The prompt includes the profile, global insights and active cards (to avoid duplicates).
  - `memory` items go to the reflector.
  - `card`, `act` and `notify` items become context nodes in Bulletin (−1) and enqueue a proactive run.
- **Bulletin run (`bulletin.ts`):** the proactive context uses tools such as `home_card_upsert`, `notify_user`, `app_call` (permissions apply; proactive writes need approval by default), `reminder_create` and `context_message` (for example, to tell Main). Card schema in `shared/cards.ts`:
  ```ts
  {kind, app_id?, title, body?, data, actions?: [{id, label, style:'primary'|'secondary', tool, args, confirm?:boolean}],
   live?: {tool, args, every:'30s'|'1m'|…, until?: ts}, priority: 0-100, dedupe_key, expires_at?, source_context_ids}
  ```
- **Curation (`cards/score.ts`, hourly and on change):**
  `score = priority·0.5 + urgency_decay + engagement_bonus(app, kind) + insight_match − staleness`.
  At most 12 cards are active. Expired cards move to `expired`. Card engagement and dismissal rates by kind feed the reflector as observations, so insights learn what the user values.
- **Live cards (`cards/live.ts`):** poll the `live.tool` until `until` or completion, then emit `card.upserted` updates (for example a delivery ETA or now-playing state).
- **Card threads:** Ask on a card creates or reuses a `kind='card'` thread whose first context node is the card JSON plus its source context items.
- **System automations:**
  - Morning briefing (08:30, configurable): today's calendar (`list_events`), the last 24 h of the user's feeds (`feeds_recent` of each RSS & Atom feeds connection), pending items and the profile, plus web search for more news
  - Meeting prep (T−15 min before calendar events with attendees: briefing card plus "Join to take notes" action). The action opens Home at `/?meeting=start&mode=&title=&calendar_event_id=`; Home asks for one click (capture needs a user gesture), then `POST /meetings` with the event's title and id and opens the meeting thread
  - Weekly review
  - Map rebuild (every 6h incremental, nightly full)
  - Backups (03:30)
  - App update check (daily)
  - Card curation (hourly)

### 4.9 MCP integration and apps
- **Client:** `@modelcontextprotocol/client` 2.4.0, streamable HTTP, one client per connection, lazy-connected and kept alive for 10 min.
- **Tool discovery:** `tools/list` runs at install, reconnect and app update. Results go to `tool_index`, qualified as `<app>.<connection-label>.<tool>` (for example `gmail.work.search`) and embedded for `tools_find`.
- **Manifest (`opentruffle.app.yaml`):**
  ```yaml
  manifest_version: 1
  bundle_id: dev.example.whoop
  name: Whoop
  description: Recovery, sleep and strain from your Whoop account.
  icon: icon.png
  image: ghcr.io/example/ot-whoop@sha256:…      # or build: {containerfile: Containerfile}
  connections: multi                               # single|multi
  foreground: {mcp: {port: 8080, path: /mcp}}
  background: {command: ["python","-m","whoop.cycle"], default_schedule: {kind: interval, every: 1h, daily_window: ["06:00","23:00"]}}
  remote_mcp: null                                 # or {url: https://mcp.notion.com/mcp, auth: oauth}
  install_steps:                                   # scope: install|connection
    - {type: oauth, scope: connection, provider: {authorize_url, token_url, scopes: [...]}, pkce: true}
    - {type: text, id: region, label: Region, validator: "^(us|eu)$"}
    - {type: secret, id: api_key, label: API key}
    - {type: browser_login, url: https://www.example.com/login, profile: example}
    - {type: bash, scope: install, run: "python -m whoop.setup"}
    - {type: welcome, markdown: "Connected! I'll start learning your sleep patterns."}
  permissions_default: read_only
  network: {egress: ["api.prod.whoop.com"]}         # enforced via podman network policy where possible
  ```
- **Runtime:**
  - Containers run with rootless Podman on network `ot-apps`, a read-only rootfs plus a `/data` volume, `--memory 512m` and `--pids-limit 256`. Images over 200 MiB are refused.
  - Secrets are injected as env from the vault at start, with tokens refreshed by core and rotated through a restart.
  - The background cycle reads JSONL from stdout:
    `{"type":"context","content":"…","uris":["…"],"priority":"high","external_id":"…","occurred_at":…}`
    `{"type":"auth_failure","detail":"…"}`
    `{"type":"log","level":"info","msg":"…"}`
  - Three consecutive `auth_failure` lines set `needs_auth`, create a sign-in card and send a push.
- **Remote MCP connectors:**
  - The OAuth flow follows MCP 2026-07-28: protected-resource metadata, then authorization-server metadata, RFC 9207 issuer validation, and a client ID metadata document where the authorization server can reach us. Otherwise it falls back to DCR or a user-supplied client id.
  - The redirect URI is `https://<box>.ts.net/api/oauth/callback`.
- **Built-in connectors** implement `BuiltinApp` in-process (no container), for latency and onboarding speed:
  - Google: Gmail, Calendar and Contacts through a user-created OAuth client. The guide warns that Google apps left in "Testing" mode expire refresh tokens after 7 days, so the user must publish the app.
  - Gmail can alternatively use IMAP with an app password.
  - IMAP/SMTP (imapflow 2.12.2 IDLE, nodemailer 10.6.4)
  - CalDAV/CardDAV (tsdav 2.5.2)
  - Slack (user-token app, multiple workspaces)
  - Telegram (grammY 1.48.0, also a notification channel)
  - Discord (discord.js 14.28.1 bot)
  - Spotify (Web API with PKCE; player card)
  - Notion (remote MCP preset with OAuth discovery) and GitHub (remote MCP preset; signs in with OAuth Device Flow against `github.com/login/device`, using the built-in classic OAuth App client ID or `OT_GITHUB_OAUTH_CLIENT_ID`, so the token works for both GitHub's hosted MCP server and REST `/notifications`)
  - Home Assistant (its MCP server)
  - Files/Obsidian (folder watch)
  - Web (SearXNG plus fetch)
  - Alpha Vantage, arXiv, Internet Archive (simple HTTP)
  - RSS & Atom feeds (RSS 2.0, RSS 1.0, Atom, JSON Feed, HTML autodiscovery; hourly digest cycle; `feeds_recent` for the morning briefing)
- **App Store:** `https://raw.githubusercontent.com/opentruffle/apps/main/index.json`. It lists manifests with image digests, signed with minisign, verified on fetch. It is disabled in air-gap mode.

### 4.10 Browser and self-authored tools
- **Browser container:** agent-browser 0.45.0 plus Chromium, Xvfb, x11vnc and noVNC. Each site or account gets a persistent profile under `browser-profiles/`, and cookies never leave the box.
  - The agent uses accessibility snapshots (token-efficient) and screenshots on demand.
  - `browser_login` and the "Sign in to X" card open noVNC in the PWA (`/api/browser/vnc?profile=…`).
  - Purchases and submissions are classed as destructive writes, so the permission gate applies.
  - **Site skills** (SKILL.md) encode flows for common sites ("erewhon-order", "amc-tickets", "ubereats-track").
- **Self-authored tools:** `tool_create` writes `tools/<name>/tool.py` with `def run(args, ot): …` and `tool.json` (schema).
  - They execute through `podman run --rm ot-sandbox` with a 60 s timeout, 1 GB of memory, a read-only tool mount and a writable `/scratch`. Network is on unless air-gap is enabled.
  - The `ot` helper talks to core over a per-invocation token on the podman network: `ot.call_tool(name, args)` (through the permission gate), `ot.notify()`, `ot.submit_context()`, `ot.kv.get/set`.
  - Tools never receive raw credentials; they compose existing app tools.
  - Tools can be scheduled. Example: every 5 min, a gate checks GitHub PRs assigned to me, then sends a Slack DM.

### 4.11 Map (knowledge map)
- **Items:** documents and attachments (with captions), context items grouped by conversation (an email thread, a Slack thread), memories, entities (people, projects), calendar events and saved images. Each item's embedding is the mean of its chunk vectors.
- **Projection (`project.ts`, worker thread):** umap-js with nNeighbors 15, minDist 0.1 and a fixed seed, run on up to 40K sampled items. The rest are placed at the inverse-distance-weighted mean of their 5 nearest projected neighbours. Each epoch is initialised from the previous coordinates to keep the layout stable.
- **Clusters (`cluster.ts`):** recursive spherical k-means on 1024-d L2-normalised vectors (no MRL truncation). k is chosen from 4–12 by silhouette, depth is at most 3, and a cluster stops splitting at 60 items or fewer. Cluster identity is kept across epochs by Hungarian matching of centroids (cosine above 0.8 keeps the id and label).
- **Labels (`label.ts`):** for new or changed clusters only, the core model (slot 3) receives 12 representative titles and the parent label and returns a label of at most 4 words.
- **Views:** `all`, and `now` (items from the last 7 days, clustered separately with depth 2).
- **Query (`query.ts`):** embed the query, find the nearest items and the cluster with the highest mass, and return the highlight ids and the focus cluster. An agent run in a transient side thread, using `map_query` and `history_search`, produces the answer with citations.

---

## 5. Frontend

### 5.1 Stack
- React 19, Vite, TypeScript, Tailwind CSS 4, TanStack Router (file routes), TanStack Query, Zustand for UI state, TanStack Virtual for Convo, Motion for layout animations.
- `@react-sigma/core` 6.0.0 + sigma 4.0.6 + graphology 0.26.0 for the Map, and `@phosphor-icons/react` for icons.
- vite-plugin-pwa in `injectManifest` mode with a custom `sw.ts`.
- Exact versions are pinned in the lockfile; React, Vite and Tailwind use their current stable majors.
- A single SSE connection (`lib/sse.ts`) feeds a normalised event store that patches TanStack Query caches.

### 5.2 Shell and navigation
The shell is arranged like Truffle One's app:
- A full-bleed soft gradient canvas (CSS tokens on `:root` with light and dark variants).
- The bottom bar centres the Ask field between Map and Settings. On Map, Settings and Dream the left button returns Home. Wider screens label the buttons. On narrow screens the field expands while in use.
- The `+` quick menu includes Create memory, Create schedule, Search, Start meeting notes, New side chat, Private chat, Toggle remote access and LEDs off. Convo adds attachments and thinking controls. The menu accounts for the keyboard and the current draft height.
- Home offers Dream and Chats beside the greeting. Chat returns to Home or its originating card. Settings offers section search on the index and in the wide sidebar.
- Routes: `/` (Home), `/convo[/:threadId]`, `/map`, `/dream`, `/settings/*`, `/onboarding/*`, `/login`.
- On mobile the start URL is `/convo` (Deepshard's mobile app likewise launches straight into the conversation); on desktop it is `/`.

### 5.3 Views
| View | Components (`packages/web/src/views/...`) | Behaviour |
|---|---|---|
| **Home** | `HomeView`, `CardCanvas` (staggered flex columns, Motion `layout`), `Card` (shell, app icon, timestamp, dismiss) plus `cards/{Text,Media,Player,Tracker,Table,Event,Tiles,Action,Approval,Link,Moodboard}Card.tsx`, `CardAskBar` | Touch and reduced motion disable card drift. Folding between one and two columns preserves notes and confirmations. A focused card shows its conversation below it or in a second pane on wide screens. The conversation can expand to Convo. Live cards animate progress. Empty Home links to apps and schedules. |
| **Convo** | `ConvoView`, `ThreadHeader` (title, rename, side-chat switcher drawer, search), `MessageList` (virtualised, reverse infinite scroll, day separators "Today 9:52 AM"), `Message` (markdown, citations → `SourcesChip`, `QuotedSource`, `LinkCard`, `AttachmentRow`), `ThinkingBlock` and `ToolCallList` (collapsed above the answer), `ActionChip`, `ApprovalInline`, `Composer` (draft persistence, paste images and files, queue/steer pills while running, Interrupt), `VoiceInput` (hold or tap; waveform from AnalyserNode; gradient shifts peach → pink → violet while listening), `SearchOverlay` (highlights, jump to node) | "Branch" on any message creates a side chat. Unread badge per thread. Hide/restore in the drawer. |
| **Map** | `MapView`, `SigmaCanvas` (points coloured by top-level cluster, sized by recency), `ClusterLabels` (HTML overlay positioned with `graphToViewport`, fading by zoom level), `Breadcrumb` pill, `Constellation` (at leaf depth, DOM item cards absolutely positioned with CSS `translateZ` parallax from `z`; hover enlarges), `ItemPeek`, `TimeToggle` (All time / Now), `MapAskBar` | Clicking a label animates the camera to the cluster bbox and pushes a breadcrumb. Ask highlights matches, flies the camera to the focus cluster and shows the answer in a bottom sheet. The search panel lists matches across all items. |
| **Dream** | `DreamView`, `OrbGallery` (horizontal scroll-snap), `Orb` (layered radial gradients plus `backdrop-filter` glass, palette from the adapter; base orb is grey), `DreamDetail` sheet (date, summary, lessons with a reject toggle, eval deltas as a small bar list, "Roll back to this", "Reset to base"), `DreamProgress` (blurred streaming lines "Thinking through what matters most to you" from `dream.progress`), `TonightLessons` (when review-before is on) | A banner explains insights-only mode if the smoke test failed. |
| **Settings** | `Account` (passphrase, passkeys, recovery codes, devices, API keys), `Notifications` (per-device toggle, quiet hours, Telegram/ntfy), `Apps` (catalog, installed, connections with permission select Read only / Read and write / Auto review + notes, global default, "Add MCP +", reconnect, rename, delete with purge option), `CustomInstructions`, `Memory` (Profile, Memories with search/tag filter/autocomplete, Insights, Entities), `Schedules` (list, sort, filter, editor with schedule builder), `Dream` (enable, window, duration, review-before, adapters list), `Models` (profile standard/lean/turbo/max, engine status, tok/s, slots), `Remote` (Tailscale status, toggle, LAN URL plus CA download), `Privacy` (air-gap toggle and verify panel, frontier providers, data export), `Audio` (mic, voice, auto-speak replies), `Ambient` (WLED or HA entity, themes), `System` (updates, backups, logs tail, factory reset) | |
| **Onboarding** | Welcome, then create passphrase and passkey, then recovery codes (must be confirmed), then name, timezone and assistant name, then connect apps (Google, Slack, Notion, Telegram, …), then Tailscale (shows a login URL from `tailscale up`, then the ts.net URL with a QR code), then install-to-Home-Screen instructions, then enable notifications (after a user gesture, as iOS 26 requires), then Dream window, then "Let's get to know each other" (opens Main with a seeded onboarding prompt) | |

### 5.4 PWA and push
- **Manifest:** `display: standalone`, theme colours, maskable icons, `start_url: /?source=pwa`, plus a `shortcuts` entry (Ask, New memory).
- **Service worker (`sw.ts`):**
  - Precache the app shell; network-first for `/api`, never cached.
  - A `push` handler that parses the Declarative payload and calls `showNotification`.
  - `notificationclick` opens `navigate`.
  - Badge API for unread counts.
- iOS constraints are accepted: no silent push, no action buttons. Approvals open the PWA to the approval node.
- **Secure context:** Tailscale `*.ts.net` certificates, or the LAN local CA.

---

## 6. Install and operations

### 6.1 `deploy/install.sh` (idempotent, resumable through `/var/lib/opentruffle/.install-state`)
1. **Preflight:**
   - CPU must match `Ryzen AI MAX` (warn otherwise), RAM at least 120 GiB, distro Ubuntu 26.04 / 24.04 HWE or Fedora 43/44.
   - Kernel at least 6.18.4 (or Ubuntu HWE 6.17.0-19.19+ / OEM 6.14.0-1018+), and `CONFIG_HSA_AMD_SVM=y` in `/boot/config-*`.
   - Refuse linux-firmware `20251125`.
   - Warn if the BIOS UMA carve-out is above 1 GiB (`/sys/class/drm/card*/device/mem_info_vram_total`).
   - At least 300 GB free (models, HF bf16 for Dream, adapters).
2. **Packages:** `podman`, `slirp4netns`/`passt`, `avahi-daemon`, `nftables`, `curl`, `jq`, `zstd`, `minisign`, `mesa-vulkan-drivers`, `tailscale` (official repo).
3. **User:** create system user `opentruffle` with a home directory, add it to the `render` and `video` groups, set subuid/subgid, run `loginctl enable-linger opentruffle`, and `tailscale set --operator=opentruffle`.
4. **Kernel parameters** (GRUB drop-in `/etc/default/grub.d/opentruffle.cfg`, or `grubby` on Fedora):
   `amd_iommu=off ttm.pages_limit=29360128`
   - The value is 112 GiB in 4 KiB pages. Do not set the deprecated `amdgpu.gttsize`.
   - IOMMU is off by default for about 13–16% faster prefill, since we do not use the NPU. Pass `--keep-iommu` to keep `iommu=pt` (needed for NPU or DMA protection).
   - Then run `update-grub` or `grub2-mkconfig`, set the marker and ask for a reboot. Rerunning `install.sh` after the reboot resumes the install.
5. **Power:** `powerprofilesctl set performance` if available. Note that 85 W sustained is the reference.
6. **Runtime and release:**
   - Download the Node 26.14.0 tarball to `/opt/opentruffle/node` (verifying SHASUMS256).
   - Download `opentruffle-<ver>-linux-x64.tar.zst` plus `.minisig`, verify against the embedded public key, extract to `releases/<ver>` and point `current` at it.
7. **Config and secrets:**
   - Write `/etc/opentruffle/opentruffle.toml`.
   - Generate the vault key with `systemd-creds encrypt --with-key=auto` (TPM2 when present) into `/etc/opentruffle/vault.cred`.
   - Generate the VAPID keys and the LAN CA plus server certificate (`opentruffle.local`, LAN IPs).
8. **Images:** pull `llama-vulkan`, `searxng`, `browser`, `sandbox` and `dream-trainer` (lazily, on first dream) by the digests in `release-manifest.json`.
9. **Models:** `ot models pull --profile standard` downloads core, mmproj, embed and speech assets. The HF bf16 checkpoint is fetched only if Dream is enabled (with a prompt and the size shown).
10. **Units:** install Quadlets into `~opentruffle/.config/containers/systemd/` (`ot-llm-core.container`, `ot-llm-embed.container`, `ot-searxng.container`, `ot-browser.container`, `ot-apps.network`), the user unit `opentruffle-core.service`, the root units `opentruffle-airgap.service` and `opentruffle-lan-mdns` (avahi service file), and the polkit rule `50-opentruffle.rules` (lets the `opentruffle` user start and stop `opentruffle-airgap.service`).
11. **Start:** `systemctl --user -M opentruffle@ daemon-reload && systemctl --user -M opentruffle@ enable --now opentruffle-core ot-llm-core ot-llm-embed ot-searxng ot-browser`.
12. **Benchmark and verify** (`ot doctor`):
    - Engine health; prefill and decode tok/s on a fixed prompt, stored as a baseline.
    - KV/compute memory measurement (lowers `-c` if needed).
    - A tool-call canary at f16 KV.
    - The Dream smoke test (`ot dream doctor`), unless `--no-dream`.
13. **Finish:** print the onboarding URL (`http://127.0.0.1:7300` locally, `https://opentruffle.local:7443`) and a QR code. Tailscale setup continues in the PWA onboarding.

`opentruffle-core.service`:
```ini
[Unit]
Description=opentruffle core
After=network-online.target podman.socket
[Service]
ExecStart=/opt/opentruffle/node/bin/node --enable-source-maps /opt/opentruffle/current/server/main.js
Environment=OT_CONFIG=/etc/opentruffle/opentruffle.toml NODE_ENV=production
LoadCredentialEncrypted=vault:/etc/opentruffle/vault.cred
Restart=always
RestartSec=3
MemoryMax=12G
[Install]
WantedBy=default.target
```

### 6.2 Remote access
- `POST /system/remote {on:true}` runs `tailscale up` when the node is not signed in (returning the login URL), then `tailscale serve --bg --https=443 http://127.0.0.1:7300` (as operator) once the node runs. An occupied root or Funnel on port 443 blocks setup. Off runs `tailscale serve --https=443 --set-path=/ off` only if the root points to core.
- The switch is saved before the sign-in finishes. `GET /system/remote`, a reconcile at boot and every 30 s while the address is not served check `tailscale serve status --json` and run `serve` when it is missing, so a sign-in finished on another device (or a reboot) ends with a served address without toggling again.
- Headscale: Settings takes a custom `--login-server` URL.
- Auth is still required on the tailnet; tailnet membership alone is not trusted.
- **No Funnel by default.** OAuth callbacks are reached through the user's own browser on the tailnet, so no public ingress is needed.

### 6.3 Air-gap mode
- `opentruffle-airgap.service` (root, oneshot, RemainAfterExit) loads `deploy/nftables/airgap.nft`:
  ```
  table inet opentruffle_airgap {
    chain out { type filter hook output priority 0; policy accept;
      meta skuid "opentruffle" ip daddr { 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 } accept
      meta skuid "opentruffle" ip6 daddr { ::1, fc00::/7, fe80::/10 } accept
      meta skuid "opentruffle" counter drop
    }
  }
  ```
  Rootless Podman traffic (pasta/slirp) runs under the `opentruffle` UID, so containers are covered.
- Core disables web search and fetch, frontier handoff, app store and update checks, the remote MCP connectors and internet-dependent cycles, then runs `tailscale down`.
- **Verify panel:** shows nft drop counters, runs a test connect to 1.1.1.1:443 (it must fail), and lists the features that are disabled.

### 6.4 Updates, backups, reset
- **Updates:**
  - A daily check of GitHub Releases (opt-in during onboarding; off in air-gap).
  - Download and verify with minisign; show a "Downloading" Home card and low-urgency push when the download starts, then "Update ready". "Check now" (`POST /system/updates/check`, `ot update check`) forces a check; `POST /system/updates/download` downloads on demand; "apply" downloads first when nothing is staged and installs when it is.
  - The outcome of the last update (`<data>/updates/last-result.json`, a rollback included) shows in Settings → System and `ot update status`.
  - Apply: online SQLite backup, extract, run migrations, pull new image digests, swap `current`, restart units, health check. If the health check fails, the previous `current` is restored automatically.
  - Model and engine-flag changes ship only in releases (pinned and tested together). `ot models pull` updates models explicitly.
- **App updates:** daily digest check, then pull, then restart the container.
- **Backups:** at 03:30 SQLite `VACUUM INTO` plus zstd, keeping 7. Adapters and the vault are included. Optional restic target.
- **Factory reset:** stop units, wipe `/var/lib/opentruffle` except `models/` (optional), regenerate the vault key, restart into onboarding.

---

## 7. Testing without Strix Halo (macOS dev machine)

### 7.1 Tiers
| Tier | Runs on | Command | What it covers |
|---|---|---|---|
| Unit | macOS / Linux | `pnpm test` (vitest) | Every package against in-memory SQLite + sqlite-vec (prebuilt darwin-arm64 binaries) with a fake `Clock` |
| Integration (mock engine) | macOS / Linux | `pnpm test:int` | Server + all packages + `mock-llm` on random ports; apps via `ProcessRunner` |
| E2E UI | macOS / Linux | `pnpm test:e2e` (Playwright: WebKit iPhone 15 viewport, Chromium desktop) | PWA against `pnpm dev:mock` seeded with `devworld` |
| Container | Linux CI (or Podman machine on Mac) | `pnpm test:containers` | PodmanRunner, sandbox, browser container, GreenMail (IMAP/SMTP), Radicale (CalDAV) |
| Trainer | macOS CPU / Linux CPU | `cd python/dream-trainer && uv run pytest` | Loss maths, masking, top-k cache, targets regex, gate, lint, tiny end-to-end |
| Real model (optional) | Apple Silicon with 48 GB or more | `OT_ENGINE=llamacpp OT_ENGINE_URL=… pnpm test:real` | Brew llama.cpp Metal serving Qwen4-35B-A3B UD-IQ4_NL (or any small tool-calling GGUF); tool-loop and compaction sanity |
| Hardware | Strix Halo | `pnpm test:hw` | Perf baselines, Dream smoke, memory budget, LoRA hot-swap |

### 7.2 `mock-llm` (`packages/mock-llm`)
- **Endpoints** (Hono, matching llama-server's shapes): `POST /v1/chat/completions` (stream and non-stream, `tool_calls` deltas, `reasoning_content` deltas, `response_format` json_schema honoured by returning scenario JSON), `POST /v1/embeddings`, `GET /v1/models`, `GET /health` (can return `503 loading`), `GET /slots`, `POST /slots/:id?action=save|restore`, `GET|POST /lora-adapters`, `GET /metrics`.
- **Scenarios** (`scenarios/*.yaml`) match on `{system_contains?, last_user_regex?, has_tool_result?, tool_names_include?, slot?}` and emit a scripted sequence: `think`, `text` (chunked at a configurable tokens/s), `tool_call {name, args}`, or `json`. Built-ins:
  - The Pergola's recall plus a booking flow
  - Triage batch labelling
  - Reflector JSON output
  - Compaction summary
  - Card creation
  - Dream datagen lessons and summary
  - Map labels
  - Auto-review verdicts
  - Fallback echo
- **Embeddings:** deterministic feature hashing of lower-cased word unigrams and bigrams into 1024 dimensions, L2-normalised. Similar texts really are similar, so retrieval, dedupe and Map clustering tests behave meaningfully.
- **Faults:** `X-Mock-Fault: disconnect@N | slow | 500 | loading`, or set per scenario. Used to test interrupt, fence_lost and retry.
- **Record mode:** `MOCK_RECORD=<upstream>` proxies to a real engine and writes scenario YAML (for capturing real tool-call formats).
- **Contract suite:** `packages/inference/test/contract.ts` runs the same assertions against mock-llm (CI) and against real llama-server (`test:hw`), so the mock cannot drift from reality.

### 7.3 Other fakes
- **`FakeSupervisor`:** records start and stop calls for engines (Dream orchestrator tests).
- **`FakeTrainer`:** a shell script that writes a stub `adapter_model.safetensors` and `metrics.json`, with a configurable gate outcome.
- **Connectors:** undici `MockAgent` fixtures for Google, Slack and Spotify REST; GreenMail and Radicale in the container tier.
- **Push:** a local mock push service endpoint captures encrypted payloads, which are decrypted in the test with the subscription keys.
- **`devworld`:** a seeded fictional persona with 90 days of emails, Slack, calendar, images and conversations. It reproduces the demo scenarios (restaurant recall, coffee order card, watchlist table, project clusters) for UI development and screenshots.

### 7.4 CI
- GitHub Actions: `macos-latest` (unit, integration, e2e WebKit) and `ubuntu-latest` (all of those plus containers and trainer CPU tests).
- Release workflow: builds the backend bundle and web dist, builds and pushes images (llama-vulkan, browser, sandbox, dream-trainer), writes `release-manifest.json` with digests, and signs the tarball and manifest with minisign.

---

## 8. Implementation work breakdown

### 8.1 Shared contracts (Chunk 0, merged first; everything depends on it)
`packages/shared/src/interfaces.ts` (abridged; the full zod schemas live in `api.ts`, `events.ts`, `cards.ts`, `memory.ts`, `apps.ts`, `dream.ts`, `map.ts`, `convo.ts`):
```ts
export interface Clock { now(): number; setTimeout(fn: () => void, ms: number): () => void }
export interface EventBus {
  emit<T extends EventType>(type: T, payload: EventPayload<T>, opts?: { persist?: boolean }): number; // returns seq
  on<T extends EventType>(type: T | '*', fn: (e: BusEvent<T>) => void): () => void;
  replay(sinceSeq: number): BusEvent[];
}
export interface JobQueue {
  enqueue(type: string, payload: unknown, o?: { runAt?: number; priority?: number; dedupeKey?: string; maxAttempts?: number }): string;
  register(type: string, handler: (payload: any, ctx: JobCtx) => Promise<unknown>, o?: { concurrency?: number }): void;
  cancel(id: string): void;
}
export interface ChatEngine {
  chat(req: ChatRequest, o?: { signal?: AbortSignal; slot?: SlotId }): AsyncIterable<ChatChunk>;
  complete(req: ChatRequest, o?: { signal?: AbortSignal; slot?: SlotId }): Promise<ChatResult>; // non-stream, json_schema
  saveSlot(slot: SlotId, name: string): Promise<void>; restoreSlot(slot: SlotId, name: string): Promise<boolean>;
  setAdapterScales(scales: { id: number; scale: number }[]): Promise<void>;
  health(): Promise<EngineHealth>;
}
export interface EmbedEngine { embed(texts: string[], kind: 'query' | 'doc'): Promise<Float32Array[]>; dim: number }
export interface Supervisor {
  start(unit: EngineUnit, args?: EngineArgs): Promise<void>; stop(unit: EngineUnit): Promise<void>;
  restartCore(adapters: { activePath?: string; previousPath?: string; candidatePath?: string }): Promise<void>;
  status(): Promise<EngineStatus[]>;
}
export interface Tool {
  name: string; description: string; inputSchema: JSONSchema;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; payment?: boolean };
  execute(args: unknown, ctx: ToolCtx): Promise<ToolResult>;
}
export interface ToolProvider { id: string; tools(ctx: { threadKind: ThreadKind }): Tool[] }
export interface ToolCtx { runId: string; threadId: number; trigger: RunTrigger; connectionId?: string; signal: AbortSignal; progress(msg: string): void }
export interface PermissionGate { check(call: ResolvedToolCall, ctx: ToolCtx): Promise<'allow' | 'deny' | { approve: ApprovalDraft }> }
export interface AgentApi {
  send(threadId: number, msg: SendMessage): Promise<{ nodeId: number; runId: string }>;
  startRun(threadId: number, trigger: RunTrigger, seed?: NodeDraft[]): Promise<string>;
  interrupt(threadId: number): void;
  appendNode(threadId: number, node: NodeDraft): number;
  registerProvider(p: ToolProvider): void;
}
export interface Retriever { search(q: string, o: RetrieveOpts): Promise<RetrievedItem[]>; index(owner: ChunkOwner, text: string, occurredAt?: number): void }
export interface MemoryApi { recallFor(threadId: number, query: string, budgetTokens: number): Promise<RecallPack>; insightsAsOf(ts: number, scope?: InsightScope): Insight[]; profile(): ProfileEntry[]; customInstructions(): string }
export interface ContextSink { submit(item: ContextItemDraft): Promise<void> }          // implemented by proactive
export interface Notifier { notify(n: NotificationDraft): Promise<void> }
export interface CardStore { upsert(c: CardDraft): Card; remove(id: string): void; active(): Card[] }
export interface BuiltinApp {
  manifest: AppManifest;
  foreground?(conn: ConnectionCtx): Tool[];
  background?: { defaultSchedule: ScheduleSpec; cycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> };
  installSteps?: InstallStep[];
}
export interface DreamApi { status(): DreamStatus; runNow(): Promise<void>; wake(): Promise<void>; activate(adapterId: string | null): Promise<void> }
export interface SpeechApi { transcribe(audio: Buffer, mime: string): Promise<Transcript>; synthesize(text: string, voice?: string): Promise<Buffer> }
export interface MapApi { rebuild(o: { full: boolean }): Promise<void>; query(q: string): Promise<MapQueryResult> }
```

**Migration ranges:** Chunk 0 owns `0001_init.sql`. Every later chunk adds migrations only in its own range: agent 0100–0199, memory 0200–0299, proactive 0300–0399, apps 0400–0499, map 0500–0599, dream 0600–0699, server/auth 0700–0799, notify 0800–0899, speech 0900–0999.

### 8.2 Chunks
| # | Chunk | Owns (exact paths) | Depends on | Deliverable and tests |
|---|---|---|---|---|
| 0 | **Foundation** | `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `biome.json`, `vitest.workspace.ts`, `.nvmrc`, `.github/workflows/ci.yml`, `packages/shared/**`, `packages/kernel/src/{bus,jobs,clock,log,config,settings,index}.ts`, `packages/db/src/{open,migrate,index}.ts`, `packages/db/migrations/0001_init.sql` | — | Builds; job queue (lease, retry, dedupe) and bus (replay) tests; schema applies with sqlite-vec loaded |
| 1 | **Inference + mock** | `packages/inference/src/{engine-openai,llamacpp,gufo,embed,supervisor,registry,profiles,frontier,index}.ts`, `packages/mock-llm/src/{server,scenarios,embeddings,faults,record,index}.ts`, `packages/mock-llm/scenarios/*.yaml`, `packages/inference/test/contract.ts` | 0 | ChatEngine/EmbedEngine against mock; supervisor via an injectable `systemctl` runner; HF downloader with resume and sha checks (mocked HTTP) |
| 2 | **Agent runtime** | `packages/agent/src/{threads,nodes,runs,run-manager,slots,context,compaction,approvals,dynamic-tools,attachments,search,http,index}.ts`, `packages/agent/src/runtime/{types,pi}.ts`, `packages/agent/src/tools/{registry,gate,reviewer}.ts`, `packages/agent/src/tools/builtin/{history,threads,attachments}.ts`, `packages/agent/prompts/{system,compaction,reviewer}.md`, `packages/agent/migrations/01xx_*.sql` | 0, 1 (mock) | Scenario tests: streaming, steer and queue, interrupt, approvals parking and resume, compaction plus `history_expand`, prefix-stability test (assembled prefix bytes are unchanged across turns) |
| 3 | **Memory** | `packages/memory/src/{repo,chunker,indexer,retrieve,graph,temporal,rerank,reflector,sweeper,weekly-review,entities,insights,tools,http,index}.ts`, `packages/memory/prompts/*.md`, `packages/memory/migrations/0200_structured_memory.sql` | 0, 1 | 4-way TEMPR retrieval (FTS5 + vec + entity graph hop + temporal filter) + optional reranker fallback; bi-temporal ADD-only superseding & `as_of` point-in-time queries; entity alias canonicalization; external-trust poisoning block; `insightsAsOf` correctness; sweeper ADD-only rewrites |
| 4 | **Proactive** | `packages/proactive/src/{ingest,triage,bulletin,scheduler,automations,reminders,briefing,meeting-prep,onboarding-research,tools,http,index}.ts`, `packages/proactive/src/cards/{repo,score,live}.ts`, `packages/proactive/prompts/*.md` | 0, 2 (AgentApi), 3 (Retriever) via interfaces | Fake-clock scheduler tests (windows, days, coalescing, no overlap, gates); triage batching; card dedupe and expiry |
| 5 | **Apps runtime** | `packages/apps/src/{manifest,catalog,installer,steps,connections,mcp-manager,background,oauth,vault,updater,tools,http,index}.ts`, `packages/apps/src/runners/{podman,process}.ts`, `sdk/python/opentruffle_app/**`, `templates/app-python/**`, `docs/app-sdk.md` | 0, 2 (ToolProvider) | Process-runner MCP round trip with an example app; JSONL cycle parsing; three-failure intervention; OAuth PKCE with a mock authorization server; vault seal/unseal |
| 6a | **Connectors: mail and calendar** | `packages/connectors/src/{google,imap,caldav}/**` | 0, 5 (`BuiltinApp`) | MockAgent fixtures; GreenMail and Radicale in the container tier |
| 6b | **Connectors: messaging** | `packages/connectors/src/{slack,telegram,discord}/**` | 0, 5 | Fixtures |
| 6c | **Connectors: other** | `packages/connectors/src/{spotify,notion,github,homeassistant,files,web,alphavantage,arxiv,archive}/**`, `deploy/quadlets/ot-searxng.container` | 0, 5 | Fixtures; SearXNG parser |
| 6* | Connector registry | `packages/connectors/src/index.ts` (owned by 6c; 6a and 6b add one export line each and merge sequentially) | | |
| 7 | **Browser + sandbox** | `packages/browser/src/**`, `packages/sandbox/src/**`, `deploy/containers/{browser,sandbox}.Containerfile`, `deploy/quadlets/ot-browser.container`, `skills/sites/*/SKILL.md` | 0, 2, 5 (vault) | Sandbox RPC with permission gate; browser tool against a local test page (container tier) |
| 8 | **Speech + meetings** | `packages/speech/src/{models,stt,tts,vad,meeting,worker,tools,http,index}.ts` | 0, 2 | sherpa-onnx tests with tiny bundled WAV fixtures (macOS works since it is CPU-only) |
| 9 | **Map** | `packages/map/src/{items,project,project.worker,cluster,stable-ids,label,query,job,tools,http,index}.ts` | 0, 1, 3 | Clustering determinism; Hungarian label stability; query highlight on devworld |
| 10a | **Dream orchestrator** | `packages/dream/src/{orchestrator,idle,datagen,lint,export,trainer-client,evalgen,gate,adapters,summary,palette,tools,http,index}.ts`, `packages/dream/prompts/*.md` | 0, 1 (Supervisor), 2, 3 | State machine with FakeSupervisor and FakeTrainer; lint rules; gate bootstrap maths; rollback and reset |
| 10b | **Dream trainer (Python)** | `python/dream-trainer/**` (`pyproject.toml`, `src/ot_dream/{cli,config,data,targets,teacher,loss,train,evals_likelihood,personalization,export_gguf,memory_guard,doctor}.py`, `tests/**`, `patches/**`), `deploy/containers/dream-trainer.Containerfile`, `evals/manifest.json` + `scripts/build-evals-pack.py` | Contract only: `dream/<night>/config.json` and `dataset.jsonl` schema in `shared/dream.ts` (mirrored as pydantic) | CPU pytest with a tiny random Qwen-MoE-config model; loss golden values; 3-step train, save, convert |
| 11 | **Server + auth + composition** | `packages/server/src/{main,app,sse,static,ratelimit,openai,mcp,shortcuts,index}.ts`, `packages/server/src/auth/{passphrase,passkeys,recovery,sessions,apikeys,middleware}.ts`, `packages/server/src/routes/{system,devices,settings}.ts`, `packages/server/migrations/07xx_*.sql` | All interfaces (composes the real `create*` from each package) | Integration suite with mock-llm; SSE replay with Last-Event-ID; `/v1` proxy contract; MCP server tools |
| 12 | **Notify + ambient** | `packages/notify/src/{webpush,telegram,ntfy,policy,http,index}.ts`, `packages/ambient/src/{states,wled,homeassistant,tools,index}.ts` | 0 | Mock push service decrypt test; quiet hours; state-mapping tests |
| 13a | **Web: shell + Convo** | `packages/web/{index.html,vite.config.ts,package.json}`, `packages/web/src/{main.tsx,router.tsx,sw.ts,theme.css}`, `packages/web/src/lib/**`, `packages/web/src/components/ui/**`, `packages/web/src/shell/**`, `packages/web/src/views/convo/**`, `packages/web/src/views/login/**` | 0 (api.ts and events.ts) | Playwright: send, stream, steer, approve, branch, search, voice (mocked mic) |
| 13b | **Web: Home** | `packages/web/src/views/home/**` | 13a (shell, lib) | Card renderer stories via Playwright screenshots; card ask flow |
| 13c | **Web: Map** | `packages/web/src/views/map/**` | 13a | Zoom, breadcrumb, constellation, ask highlight |
| 13d | **Web: Dream** | `packages/web/src/views/dream/**` | 13a | Gallery, detail, reject lesson, rollback |
| 13e | **Web: Settings + onboarding** | `packages/web/src/views/{settings,onboarding}/**` | 13a | Onboarding end to end on the mock; permissions UI; schedules editor |
| 14 | **CLI + agent docs** | `packages/cli/src/**`, `docs/agent-skills/**`, `docs/llms.txt` | 11 (HTTP API) | `ot convo --json` exit codes; `ot apps deploy --dry-run`; `ot models pull` |
| 15 | **Deploy** | `deploy/install.sh`, `deploy/lib/*.sh`, `deploy/quadlets/{ot-llm-core,ot-llm-embed,ot-gufo}.container`, `deploy/quadlets/ot-apps.network`, `deploy/systemd/*`, `deploy/nftables/airgap.nft`, `deploy/polkit/50-opentruffle.rules`, `deploy/containers/{llama-vulkan,gufo}.Containerfile`, `deploy/engines/*.env`, `.github/workflows/{release,images}.yml`, `docs/install.md` | 1 (engine args generator emits the same flags; shared constants in `shared/config.ts`) | shellcheck; bats tests for preflight parsing (kernel, firmware, config); a Fedora/Ubuntu container dry run with `--dry-run` |
| 16 | **E2E + devworld** | `packages/devworld/**`, `tests/e2e/**`, `playwright.config.ts` | 11, 13a | Seed generator; cross-view journeys (Home card, ask, Convo, Map, Dream) |

**Parallel schedule:**
- **Wave 1 (after 0):** 1, 10b, 12, 15, 13a.
- **Wave 2:** 2, 3, 5, 8.
- **Wave 3:** 4, 6a–c, 7, 9, 10a, 13b–e.
- **Wave 4:** 11 (composition), 14, 16.

Chunk 11 can start in wave 2 against stubs, because every package exports a `create*` factory whose signature is fixed in `shared/interfaces.ts`.

**Overlap rules:**
- Only Chunk 0 edits `packages/shared`. Later contract changes go through a small "contracts PR" that every chunk rebases onto.
- Only Chunk 11 edits `packages/server/src/main.ts`.
- `packages/connectors/src/index.ts` has a single owner (6c).
- Web chunks touch only their own `views/*` directory. They add a route by creating a file under `views/<x>/route.tsx`, which TanStack's file routing picks up, so `router.tsx` needs no edit.

---

## 9. Key risks and mitigations
| Risk | Mitigation |
|---|---|
| QLoRA on Qwen4's MoE and Gated DeltaNet fails on gfx1151 (MoE kernels, FLA, bitsandbytes) | Routed experts are frozen; the install smoke test runs; insights-only fallback; the trainer image is pinned; LoRA targets are configurable. Dream stays fully functional as a pipeline (lessons, review, gallery) even without weight updates. |
| `convert_lora_to_gguf` lacks Qwen4 support | Patch kept in `python/dream-trainer/patches/`; the CI conversion test on the tiny model fails loudly |
| Slow prefill on llama.cpp makes agent turns slow | Stable-prefix assembly, `--cache-reuse`, slot save and restore, compaction at 96K, and recall appended after the user message. The `turbo` profile is available. Switch the default to Gufo once Gufo supports LoRA. |
| Regressions in llama.cpp builds | Build tag pinned per release; contract and perf baselines (`test:hw`) gate each release |
| Qwen4 is new (released Dec 4) | Repo revision pinned; `lean` and gpt-oss-120b fallback profiles documented |
| Google OAuth friction | IMAP app-password path; a documented "publish app" step |
| Unified-memory OOM freezes the box | Supervisor admission control (refuses to load beyond the budget); the trainer `MemoryMax` cap; the GTT limit leaves 16 GiB for the OS |
| Prompt injection from ingested content triggers actions | Proactive writes default to approval; per-account read-only default; auto-review reviewer; context items reach the model inside `<context …>` blocks (recall, digests and summaries inside `<recall>`, `<bulletin_digest>` and `<conversation_summaries>`), which the system prompt marks as background written by the system and not as the user speaking; attribute values are escaped, and a closing tag inside the content is escaped so the text cannot end its own block (`packages/agent/src/context.ts`); tools never see raw credentials |
