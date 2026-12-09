# Structured memory

Design notes from 2026-12-08 on structured memory architectures for always-on personal and SMB AI agents, mapped onto opentruffle's single-SQLite + Strix Halo 128 GB stack. They are not maintained. The benchmark scores below are the ones each system's or model's authors published (LongMemEval, LoCoMo, BEIR, CoIR); this project did not reproduce them.

## Executive summary

- **Flat vector RAG stalls at ~58–68%** on LongMemEval and LoCoMo because it breaks on state changes (contradictions), temporal queries, multi-hop entity reasoning, pronoun/relative-date decay, and abstention.
- **Structured memory systems reach ~91–96%** (Hindsight ~91–95%, OMEGA 95.4%, Zep/Graphiti and Mem0 low-to-mid 90s).
- **No external graph or vector database is required.** OMEGA hit 95.4% on LongMemEval using a single SQLite file (`FTS5` + `sqlite-vec` + relational tables). The accuracy jump comes from **typed bi-temporal schemas, ADD-only superseding, write-time coreference/date resolution, entity canonicalization, 4-way hybrid retrieval, and cross-encoder reranking**.
- **Best local reranker for Strix Halo (Apache-2.0, SMB-safe):** `mixedbread-ai/mxbai-rerank-large-v2` (1.5B, Q8_0 ~1.6 GB, BEIR ~61.44, 100+ languages, strong on JSON/code/MCP tools) served via `llama-server --reranking --pooling rank`. `Qwen3-Reranker-4B` (Apache-2.0, ~4.3 GB Q8_0, BEIR ~61.16, CoIR 73.91) is the heavier multilingual/instruction-aware upgrade. `jina-reranker-v3` is rejected due to its CC-BY-NC-4.0 non-commercial license and non-standard external projector.

---

## 1. Benchmark landscape (LongMemEval & LoCoMo, late 2026)

| System / Paradigm | Storage | Core mechanism | Benchmark tier | Trade-offs |
|---|---|---|---|---|
| **Naive vector RAG** | Vector DB | Fixed chunks + cosine top-k | ~58–68% | Fails contradictions, temporal math, multi-hop, pronouns |
| **Hindsight** (TEMPR + CARA) | Embedded Postgres / SQL | 4 memory banks (World, Experience, Entities, Beliefs) + 4-way retrieval (vector, BM25, graph, temporal) + RRF + cross-encoder reranker | ~91–95% LongMemEval | Strongest all-round retrieval architecture; Python/Postgres footprint |
| **OMEGA** | Single SQLite (`FTS5` + `sqlite-vec`) | Typed memories, decision/constraint weighting, versioned updates, hybrid search, compact context packs | 95.4% LongMemEval | Proves single-file SQLite matches heavy graph/vector clusters |
| **Zep / Graphiti** | Graph DB (Neo4j / FalkorDB) | Bi-temporal knowledge graph (`valid_from`/`valid_to` + `created_at`/`expired_at`) | Low–mid 90s | Best temporal state tracking; LLM-heavy ingest and external graph ops |
| **Mem0** | Hybrid vector + entity links | Dynamic ADD/UPDATE/DELETE fact extraction per user/session | Low–mid 90s | Fast and token-efficient; destructive updates lose historical state unless versioned |
| **HippoRAG 2** | KG + Personalized PageRank | Entity-fact bipartite graph traversal via PPR | Top multi-hop QA | Great multi-hop recall; extra graph complexity |
| **Letta (MemGPT)** | Core RAM + archival + sleep-time compute | OS-style paging + async background consolidation | Strong continuity | Paging latency if agent drives all memory ops synchronously |

---

## 2. Six architectural pillars of SOTA structured memory

### Pillar 1: Cognitive separation of memory types (CoALA / Hindsight)
Separate durable knowledge by epistemic role rather than storing a flat pool of chunks:
- **Profile (`profile_entries`)** — canonical user/org facts (always in the prompt prefix).
- **Typed memories (`memories.kind`)**:
  - `fact` — objective world/domain state (*"Acme uses PostgreSQL 16 in production"*).
  - `decision` — explicit commitments/constraints (*"We standardized on pnpm 10 and MIT-licensed models"*); weighted highest in retrieval.
  - `preference` — stable tastes, working styles, and beliefs (with `confidence` in `[0, 1]`).
  - `episode` — dated experiences and outcomes (*"2026-12-03: ROCm 7.2.3 failed with invalid device function on gfx1151"*); subject to time decay.
- **Entities & links (`entities`, `entity_aliases`, `entity_links`)** — canonical people, projects, orgs, places, events, topics, and temporal typed edges between them.
- **Procedural insights (`insights` + `insight_changes`)** — behavioral lessons feeding Layer 3 Dream.

### Pillar 2: Bi-temporal versioning & ADD-only updates (Zep/Graphiti)
Every structured fact and edge carries two independent timelines:
- **Valid time (`valid_from`, `valid_to`)** — when the statement was true in reality (`valid_to IS NULL` means currently true).
- **Transaction time (`created_at`, `retired_at`)** — when the system learned or retracted it.

**ADD-only rule:** Updating a changed fact never overwrites `text` in place. The writer closes the old row (`valid_to = event_ts`, `retired_at = now`, `superseded_by = new_id`) and inserts a new row (`valid_from = event_ts`, `valid_to = NULL`). Near-identical restatements (cosine > 0.92 with unchanged semantics) reinforce `confidence` and `updated_at` instead of creating duplicates. This simultaneously solves *"what is true now?"*, *"what was true in Q1?"*, and SMB auditability.

### Pillar 3: Write-time coreference & absolute-date normalization
Raw conversational snippets decay rapidly because pronouns (*"he"*, *"it"*, *"that service"*) and relative dates (*"yesterday"*, *"next Tuesday"*) lose meaning outside the immediate turn.
- The async Reflector must rewrite every extracted memory as a **self-contained proposition** with canonical entity names and absolute ISO-8601 dates anchored to the message timestamp.

### Pillar 4: Canonical entity resolution (anti-fragmentation)
Entity splitting (*"Sarah"*, *"Sarah C."*, `"sarah@acme.com"` becoming three graph nodes) destroys multi-hop recall.
- Maintain a normalized `entity_aliases(alias_norm, entity_id)` index (lowercased, diacritic-stripped, trimmed).
- Before inserting a new entity, resolve against `entity_aliases` exact match, then vector cosine > 0.88 over same-kind entity embeddings. Merge new aliases onto the existing entity instead of minting duplicates.

### Pillar 5: 4-way TEMPR retrieval + cross-encoder reranking
Retrieve in four parallel legs over SQLite before fusing:
1. **Lexical (`FTS5` BM25)** — catches exact identifiers, names, error codes, ticket numbers (top 50).
2. **Semantic (`sqlite-vec`, Harrier 1024-d)** — catches conceptual paraphrases (top 50).
3. **Graph / entity hop (`entity_links`)** — match entities mentioned in the query via `entity_aliases` / FTS, traverse 1–2 hops along active (or time-window-matching) edges with per-hop decay (`0.65`), surfacing up to 30 multi-hop connected memories and nodes.
4. **Temporal filtering** — extract explicit or relative time bounds from the query (*"last month"*, *"in October"*, *"before March"*). Default to active truths (`valid_to IS NULL`); include superseded historical rows when the query targets a past point or range (`as_of` / `include_historical`).

Fuse with Reciprocal Rank Fusion (`k=60`) → kind/type & trust weighting → recency decay (45-day half-life on raw nodes and `episode` memories; none on active `fact`/`decision`/`preference`) → **Cross-encoder reranking** of top 40 candidates → MMR diversity (`λ=0.7`) → token-budget packing with explicit `[valid_from..valid_to]` tags on historical facts.

### Pillar 6: Provenance & trust boundaries (memory-poisoning defense)
External inputs (emails, Slack messages from strangers, scraped web pages) are prime vectors for persistent prompt injection into long-term memory.
- Tag every memory and profile entry with `trust ∈ {'user', 'agent', 'external'}` derived from its source.
- **Hard rule:** `external`-trust ingestion may create `external`-trust memories/episodes, but **may never directly overwrite or retire `user`-trust profile entries, decisions, or behavioral insights**. Conflicting external claims are stored separately or surfaced as an approval/review prompt.

---

## 3. Local reranker selection (Dec 2026)

| Model | Params | Size (Q8_0 GGUF) | BEIR NDCG@10 | CoIR (Code) | Languages | License | `llama-server --reranking` |
|---|---:|---:|---:|---:|---|---|---|
| **`mixedbread-ai/mxbai-rerank-large-v2`** *(chosen)* | 1.5B | ~1.6 GB | **61.44** | 70.87 | 100+ | **Apache-2.0** | Native GGUF (`mradermacher` / `tensorblock`) |
| `Qwen/Qwen3-Reranker-4B` *(upgrade option)* | 4.0B | ~4.3 GB | 61.16 | **73.91** | 100+ | **Apache-2.0** | Native GGUF (`--pooling rank --embedding`; verify `cls.output.weight`) |
| `mixedbread-ai/mxbai-rerank-base-v2` | 0.5B | ~0.55 GB | 58.40 | 65.71 | 100+ | **Apache-2.0** | Native GGUF |
| `Qwen/Qwen3-Reranker-0.6B` | 0.6B | ~0.64 GB | 56.28 | 65.18 | 100+ | **Apache-2.0** | Native GGUF (`--pooling rank --embedding`) |
| `jina-reranker-v3` *(rejected)* | 0.6B | ~0.7 GB | High | Good | Multilingual | **CC-BY-NC-4.0** | Needs custom fork + external `projector.safetensors` |

**Decision:** `mxbai-rerank-large-v2` (Q8_0, ~1.6 GB) wins for Strix Halo: it matches or beats `Qwen3-Reranker-4B` on BEIR at 2.6× lower prefill compute (critical on bandwidth/prefill-bound Strix Halo when scoring 40 candidates per turn), excels at JSON/code/MCP tool retrieval, carries Apache-2.0 for commercial/SMB distribution, and fits comfortably inside our ~50 GB steady-state headroom. Reranking is optional and degrades gracefully to 4-way RRF + MMR if the reranker container is disabled (`lean` profile) or offline (during Dream).

---

## 4. Sources

- LongMemEval benchmark (ICLR 2025) and 2026 leaderboard analyses (Hindsight TEMPR/CARA, OMEGA SQLite 95.4%, Mem0, EverMemOS)
- *Memory in the Age of AI Agents* (arXiv:2512.13564) and CoALA cognitive taxonomy
- Zep / Graphiti bi-temporal knowledge graph architecture
- Mixedbread `mxbai-rerank-large-v2` (Apache-2.0) and Alibaba `Qwen3-Reranker` (Apache-2.0) benchmarks and `llama.cpp` `/v1/rerank` documentation
