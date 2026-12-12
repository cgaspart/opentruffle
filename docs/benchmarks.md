# Benchmarks & 7-Night Dream Experiment

> [!IMPORTANT]
> **Only the figures under [Measured](#measured) come from real hardware.** Every
> target below comes from upstream engine benchmarks and model-size arithmetic (documented in
> [docs/research/](research)). Verified measurements will replace `Awaiting report` cells as soon as
> real Strix Halo runs are submitted via [Hardware reports](../CONTRIBUTING.md#reporting-results-from-real-hardware).

## 1. Inference & system targets (reference: AMD Strix Halo 128 GB)

Default profile (`standard`): `Qwen4-35B-A3B` (GGUF via `llama.cpp` Vulkan + LoRA hot-swap),
`harrier-oss-v1-0.6b` embeddings, optional `mxbai-rerank`, CPU `sherpa-onnx` speech, and nightly
ROCm NF4 QLoRA via `ot-dream`.

| Metric | Target (unverified upstream baseline) | Measured on opentruffle |
| --- | --- | --- |
| **Decode speed** (`Qwen4-35B-A3B`, base / with MTP) | ~41–65 tok/s (~56 tok/s with MTP) | 62.3–74.5 tok/s (Q4_K_M + MTP; 65.1 tok/s with LoRA loaded) |
| **Prefill speed** (2K / 32K context) | ~920 tok/s (2K) · ~708 tok/s (32K) | 1,015–1,294 tok/s (3,186-token prompt) |
| **Time to first token (TTFT)** | *TBD on box* | *Awaiting report* |
| **Idle power draw** (wall meter) | ~15–25 W | *Awaiting report* |
| **Sustained inference power** (wall meter) | ~85 W reference cTDP | *Awaiting report* |
| **Dream peak unified memory** (NF4 QLoRA, 8K seq) | ~70–85 GiB | 41.2 GiB CPU RSS (`ngram_embedding` in bf16) + 15.8 GiB NF4 GPU weights (~57 GiB resident; fits `--memory 96g`) |
| **Dream night duration** (teacher pre-pass + train + 18 evals + GGUF) | 2–6 hours (time-boxed window) | `ot dream doctor` (5 steps, 8K seq): 19m 38s (161.8 s/step, 101 tok/s); full night *in progress* |

### Measured

One box on 11 December 2026: Ryzen AI MAX+ 395, 128 GB, Omarchy (Linux 7.3), desktop install with
external engines, llama.cpp `b13146` (Vulkan). The model is **not** the default one: a Q4_K_M
finetune of Qwen4-35B-A3B, with MTP drafting.

| Metric | Measured (`ot doctor`, 3,186-token prompt) |
| --- | --- |
| Prefill speed | 1,294 tok/s |
| Decode speed | 74.5 tok/s |
| Engine contract suite | 10 of 10 passed |
| Tool-call canary | passed |

Same machine (**GMKtec EVO-X3**, Ryzen AI MAX+ 395, 128 GB, 116.4 GiB GTT, Omarchy / Linux 7.3.6) on 12 December 2026 running supervised `llama-vulkan:b13146` containers (`ot-llm-core` + `ot-llm-embed`), `Qwen4-35B-A3B` Q4_K_M + MTP for serving, and the full 106 GB `Qwen4-35B-A3B` BF16 checkpoint for Dream (`dream-trainer` ROCm 7.13 + `transformers 5.27` + `bitsandbytes 0.50.0.dev0` + `flash-linear-attention 0.5.0`):

| Metric | Measured (`pnpm test:hw` + `ot dream doctor`) |
| --- | --- |
| Prefill / decode (`ot doctor`, idle, no LoRA) | 1,270.1 tok/s prefill · 72.8 tok/s decode |
| Prefill / decode (`ot doctor`, with 51.7 MiB LoRA loaded) | 1,283.6 tok/s prefill · 65.1 tok/s decode |
| KV + compute memory (`c=524288`, `-np 4`) | 11.8–11.9 GiB (GTT estimate) |
| Engine contract suite (`contract.real`) | 10 of 10 passed (5.8s) |
| LoRA hot-swap (`POST /lora-adapters` on/off/restore) | passed (`qwen4exp`, 250 tensor pairs, 51.71 MiB) |
| Dream model load (106 GB BF16 → NF4 + CPU `ngram_embedding`) | 60s (`15.83 GiB` NF4 + `40.08 GiB` 16-bit, 0 unquantized leaks) |
| Dream LoRA targets resolved | 310 (`deltanet: 150`, `shared_expert: 120`, `attention: 40`) |
| Dream training (`ot dream doctor`, 5 steps @ 8,192 tokens) | 161.8 s/step (`101 tok/s`), loss `0.3668`, RSS peak `41.23 GiB` |
| GGUF LoRA export (`convert_lora_to_gguf.py` f16) | 3.4s (`51.71 MiB`) |
| `ot dream doctor` total (incl. engine stop/serve/restore) | **19m 38s — passed** (`mode: weights`) |

### How to collect reproducible hardware benchmarks

On an installed opentruffle box:

```sh
# 1. System diagnostics + inference speed benchmark
sudo -u opentruffle ot doctor --json

# 2. Hardware contract suite: engine contract, baseline comparison, LoRA hot-swap, Dream smoke
pnpm test:hw

# 3. Dream trainer standalone smoke test (5 training steps + GGUF export + serve check)
sudo -u opentruffle ot dream doctor
```

Outputs are written to `/var/lib/opentruffle/doctor.json` and
`/var/lib/opentruffle/engines/benchmark.json` (`prefill_tok_s`, `decode_tok_s`, `ttft_ms`,
`kv_compute_bytes`). For electricity measurements, log wall wattage via a smart plug or inline
meter across: (a) 30 min idle, (b) 10 min interactive chat, and (c) one full Dream night (total kWh).

---

## 2. 7-Night Dream Personalization Experiment

The central technical claim of opentruffle is that **a personal AI running entirely on a single
consumer mini-PC can become measurably more personalized through autonomous overnight fine-tuning —
without relying on RAG or prompt injection, and without degrading general reasoning.**

This section defines the open, reproducible evaluation protocol we are running as our primary
real-hardware benchmark.

### Experimental design

- **Hardware:** Single AMD Ryzen AI MAX+ 395 mini-PC (128 GB unified memory, Omarchy desktop,
  no cloud inference, offline trainer container).
- **Duration:** realistic daily assistant usage until 7 autonomous overnight Dream windows
  (01:00–07:00 local time) have trained. Nights with too few lessons are skipped and do not count.
- **Control vs. Treatment:**
  - **Night 0 (Base):** Unmodified `Qwen4-35B-A3B` base checkpoint.
  - **Nights 1–7 (Dream):** Cumulative NF4 QLoRA adapters trained nightly by `ot-dream`
    (`python/dream-trainer`):
    1. Daily corrections and behavioural insights distilled into lessons and filtered by lesson lint.
    2. Top-64 teacher log-prob pre-pass cached from the active adapter conditioned on the lesson.
    3. Time-boxed self-distillation with JS-gated forward/reverse KL loss + anchor replay KL.
    4. Automated promotion gate across 15 general-capability likelihood metrics + 3 personalization
       metrics using paired bootstrap testing (`evals/manifest.json`).
    5. Promoted adapter converted to GGUF and hot-swapped into `llama-server`.

### Critical anti-cheating rule: No RAG during personalization evaluation

To prove genuine weight-level learning (and not retrieval or system-prompt stuffing):

- All held-out personalization prompts are evaluated **with memory retrieval (RAG) disabled and
  without injecting the learned preference into the system prompt**.
- Base model (Night 0) and Dream adapters (Nights 1–7) receive the **exact same bare prompt**.
- Prompts test held-out paraphrases and novel contexts — never verbatim copies of training lessons.

### Measurements to publish

Every run publishes the full artifact bundle so anyone can audit or reproduce the result:

1. **Personalization curve (Nights 0 → 7):** Held-out personalization score with RAG off, paired
   bootstrap confidence intervals, and concrete side-by-side before/after transcripts.
2. **Capability retention:** All 15 general likelihood metrics (`evals.json`) comparing Night 0 vs
   Night 7 to verify reasoning, coding, and tool-use did not regress.
3. **Promotion gate log:** Which nights passed, which (if any) were automatically rejected, and why.
4. **Compute & electricity ledger:** Per-night training duration, peak unified memory (GiB), wall
   power (W), total kWh for 7 nights, and estimated electricity cost.
5. **Reproducible code & scripts:** Exact commit SHA, `config.json` hyperparameters, eval manifest
   hash, and screen recording of a live before/after query against Night 0 vs Night 7.

| Experiment stage | Status | Artifacts |
| --- | --- | --- |
| Trainer pipeline & paired-bootstrap gate (CPU synthetic test) | Passing in CI | `python/dream-trainer/tests/` |
| Single-night Dream smoke test on Strix Halo (`ot dream doctor`) | **Passed (12 Dec 2026, GMKtec EVO-X3, 19m 38s)** | `doctor.json` |
| Full 7-Night Personalization Experiment | **Armed (starting 12 Dec 2026)** | *Will be linked after Night 7* |

---

## 3. Community benchmark log

Submitted via [Hardware reports](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml):

| Date | Machine | Profile | Prefill (tok/s) | Decode (tok/s) | TTFT (ms) | Dream smoke | Report |
| --- | --- | --- | --- | --- | --- | --- | --- |
| *—* | *Be the first to submit a real hardware run* | — | — | — | — | — | [Submit](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |
