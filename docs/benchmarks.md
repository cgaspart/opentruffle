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
| **Dream peak memory** (NF4 QLoRA, 8K train / 14.6K needle eval) | ~70–85 GiB | Trainer peak `42.56 GiB` (`max(RSS, device_alloc)`); unified-memory cgroup + GPU reserved peak `66.45 GiB` on `needle_16k_ll` (14,575 tokens with 4K chunked prefill). |
| **Dream night duration** (teacher pre-pass + train + 18 evals + GGUF) | 2–6 hours (time-boxed window) | First real-data `deep` night (51 lessons, 7 steps, all 18 evals, GGUF export, engine recovery): **5h 08m 54s** (`4h 28m 52s` trainer + `38m 41s` live generation evals). |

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

#### Desktop recovery check, 13 December 2026

This box uses a custom Qwen4-35B-A3B fine-tune in BF16 for the trainer and Q4_K_M with
MTP for serving. These runs verify the runtime on that pair. The unmodified Night 0 control
in the experiment below still needs its own measurements.

On the same EVO-X3 with ROCm 7.13 and `transformers` 5.27.1, a five-step synthetic test
at 8,192 tokens finished in **20m 27s**. The trainer resolved 310 targets, reported loss
0.36684 and peak memory 41.242 GiB, and exported a 54,226,656-byte GGUF adapter. The
trainer image did not include llama-server. Core loaded the adapter and verified a live
completion. Afterward, the normal model answered a multiplication question correctly,
the embedding server returned a 1,024-dimensional vector, and no test adapter remained active.

The first hardware suite attempt measured 223.2 prefill tokens/s and failed the performance
check before training. Three repeats with the same 3,186-token prompt measured 1,155.6,
1,113.4 and 1,254.4 tokens/s. The full rerun measured 1,100.4 prefill and 63.2 decode tokens/s
against the unchanged 1,015.1 and 62.3 baselines (10% tolerance). The slow first result remains
unexplained. The rerun passed all ten engine contracts and the tool-call canary.
Training, live serving and both recovery probes took 21m 31s, with a reported 41.232 GiB peak.

The [repeat with the updated trainer](benchmarks/dream-check-2026-12-13.json) used the installed
ROCm runtime with this branch's trainer source in a separate offline image. All 17 package
source files in the running container matched revision `cb0d6b4`. The full suite took
22m 10s, including 21m 59s for Dream and recovery. It measured 1,237.2 prefill and 72.3
decode tokens/s. Five steps at 8,192 tokens produced loss 0.36684 and a 54,226,656-byte
GGUF. The trainer reported 41.237 GiB peak memory. Core served the test adapter. An
independent check confirmed correct chat output, a 1,024-dimensional embedding and
zero active adapters afterward.

An isolated, offline CPU instance of llama.cpp
`b13146` loaded that synthetic GGUF with the same Q4_K_M model. The [control run](benchmarks/dream-control-2026-12-13.json)
used the [off/on/off comparison](#run-the-held-out-comparison). Both configurations
answered all five neutral questions correctly. Enabling the adapter changed first-token
log probabilities on all five prompts. The largest absolute change per prompt ranged
from 0.654 to 2.668. Repeating each base request gave zero change on the shared tokens.
This shows that the adapter affected inference. Answer accuracy stayed the same.

The real-data manual run appeared in history as **skipped**. It fell below both training
minimums, so the eligible lessons carried forward and the serving model stayed unchanged.
Synthetic smoke tests and skipped nights contribute zero training nights to the experiment.

#### First full real-data Dream night, 22 December 2026

On the same GMKtec EVO-X3 (Ryzen AI MAX+ 395, 128 GB, Omarchy / Linux 7.3.6, `llama-vulkan:b13146`,
ROCm 7.13, trainer source matching `35a9f7a`), a forced `deep` night (`ot dream run-now --local`,
6h window) ran end-to-end on **51 real eligible lessons** (`441` moment records, `307,320` scored
tokens, `699` anchors, `12` held-out `authorship_margin` items; `gold_ppl` and `preference_margin`
had 0 held-out items on this history). No private prompts or conversation text are included here.

- **Total wall time:** **5h 08m 54s** (`09:08:56Z → 14:17:50Z`), `peak_mem_gb = 42.56 GiB`.
- **Teacher pre-pass (budgeted round-robin):** `44m 40s` (`2,679.5s`, `158/441` examples @ `483 tok/s`).
- **NF4 QLoRA training (`310` LoRA targets, `r=16`, `α=32`, `effective_batch=16`, `max_seq_len=8192`):**
  `2h 09m` — **7/7 steps completed** (`1,022.4s/step`, `108 tok/s`, `τ = 0.00411`, cosine decay,
  final `train_loss = 0.2561`).
- **16 likelihood + personalization evals (batched right-padded causal forwards, warm `.eval-cache/base.json`
  reused on 13 static suites, 4K KV-cached chunked prefill on `needle_16k_ll`):** `1h 30m 27s`
  (`12:07:34Z → 13:38:01Z`). A standalone `needle_16k_ll-0` (14,575-token) probe inside the `96 GiB`
  cgroup measured `peak_res = 26.96 GiB` and `peak_total = 66.45 GiB` (`ws = 39.49 GiB`), down from
  `92.7 GiB` single-shot.
- **GGUF export (`convert_lora_to_gguf.py` f16):** `3.1s` (`52 MB` `adapter.gguf`, exact 5-file
  adapter output); `ot-llm-core` and `ot-llm-embed` restarted cleanly in ~1 min.
- **Live generation evals (`ifeval` + `hermes_fc` via per-request LoRA on `ot-llm-core`):** `38m 41s`
  (cold `base.gen.json` populated while chat remained online).
- **Promotion gate verdict:** **`rejected`** (`no personalization metric improved beyond 2·SE`). All
  **18/18** expected metrics completed with **0 regressions** and **8 capability/generation metrics
  statistically improved (> 2·SE)**, including a **+7.0 pt** live function-calling gain on `hermes_fc`.
  Because the only available personalization metric (`authorship_margin`, `n=12`) moved `+0.057`
  (`SE = 0.118`), the fail-closed gate kept the base model active (`GET /lora-adapters` returned `[]`).
  Post-run live checks confirmed chat (`6*7 → 42`) and 1,024-d embeddings healthy.

| Metric | Kind | n | Base | Candidate | Delta | SE | Gate |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `fineweb_edu_ppl` | likelihood (ppl ↓) | 300 | 10.836 | 10.571 | −0.265 | 0.020 | improved |
| `wikitext_ppl` | likelihood (ppl ↓) | 60 | 7.414 | 7.287 | −0.127 | 0.014 | improved |
| `mmlu_pro` | likelihood (acc ↑) | 500 | 33.20% | 33.20% | 0.00 pt | 0.90 | neutral |
| `arc_challenge` | likelihood (acc ↑) | 300 | 53.00% | 52.67% | −0.33 pt | 1.40 | neutral |
| `hellaswag` | likelihood (acc ↑) | 300 | 75.33% | 75.00% | −0.33 pt | 0.73 | neutral |
| `gsm8k_gold_ll` | likelihood (ll ↑) | 200 | −0.6336 | −0.6251 | +0.0085 | 0.0018 | improved |
| `math500_gold_ll` | likelihood (ll ↑) | 200 | −0.5899 | −0.5813 | +0.0086 | 0.0015 | improved |
| `mbpp_ppl` | likelihood (ppl ↓) | 200 | 3.432 | 3.424 | −0.008 | 0.007 | neutral |
| `humaneval_ppl` | likelihood (ppl ↓) | 164 | 1.488 | 1.487 | −0.001 | 0.001 | neutral |
| `hermes_fc_traj_ppl` | likelihood (ppl ↓) | 200 | 1.1434 | 1.1378 | −0.0056 | 0.0015 | improved |
| `bfcl_traj_ppl` | likelihood (ppl ↓) | 200 | 1.2611 | 1.2538 | −0.0073 | 0.0036 | improved |
| `multiturn_chat_ppl` | likelihood (ppl ↓) | 12 | 3.883 | 3.865 | −0.019 | 0.018 | neutral |
| `flores_ppl` | likelihood (ppl ↓) | 200 | 18.380 | 17.953 | −0.427 | 0.047 | improved |
| `needle_16k_ll` | likelihood (ll ↑) | 25 | −0.3079 | −0.3120 | −0.0042 | 0.0102 | neutral |
| `refusal_pref_ll` | likelihood (margin ↑) | 100 | −0.0875 | −0.1042 | −0.0167 | 0.0174 | neutral |
| `ifeval` | generation (pt ↑) | 150 | 69.33% | 73.33% | +4.00 pt | 3.61 | neutral |
| `hermes_fc` | generation (pt ↑) | 100 | 60.00% | 67.00% | +7.00 pt | 2.81 | improved |
| `authorship_margin` | personalization (margin ↑) | 12 | −2.519 | −2.462 | +0.057 | 0.118 | neutral |

#### Engine & reranker upgrades (`v0.2.2`, 30 December 2026)

Measured on Strix Halo (**AMD Ryzen AI MAX+ 395 / Radeon 8060S**, 122 GiB RAM, 61.1 GiB GTT cap,
Linux `7.0.0-56-generic`) serving `Qwen4-35B-A3B UD-Q6_K_XL` (52.2 GB) + `mmproj-BF16.gguf`
alongside `ot-llm-embed` (`harrier-oss-v1-0.6b.Q8_0.gguf`):

| Configuration (`Qwen4-35B-A3B UD-Q6_K_XL`) | GTT (+embed) | 3.2K cold prefill (TTFT) | 3.2K prose decode | Code decode (TTFT) | 4-stream aggregate |
| --- | --- | --- | --- | --- | --- |
| `llama-vulkan:b13146` (MTP-2 baseline) | 53.84 GiB | 1,183 tok/s (2,758 ms) | 63.3 tok/s | 80.7 tok/s (372 ms) | 104.6 tok/s (7.65 s) |
| `llama-vulkan:b13810` (MTP-2, `standard`) | 51.31 GiB | 1,210 tok/s (2,652 ms) | 66.6 tok/s | 82.5 tok/s (420 ms) | 132.7 tok/s (6.03 s) |
| `llama-vulkan:b13810` + Dream 220-pair LoRA (`scale=1`) | 51.31 GiB | 1,102 tok/s (2,912 ms) | 58.5 tok/s | 65.6 tok/s (466 ms) | 104.9 tok/s (7.63 s) |
| `llama-vulkan:b13810` + DFlash2 (`Q8_0` / `Q4_K_M`) | 50.8–51.0 GiB | 1,169–1,239 tok/s | 30.6–36.6 tok/s | 48.6–49.1 tok/s | 73.0–95.7 tok/s |
| `Gufo 0.45.0` (ROCm, `--context 131072`, no draft) | 45.44 GiB | 2,250 tok/s (1,424 ms) | 62.5 tok/s | 64.4 tok/s (130 ms) | 137.9 tok/s (5.80 s) |
| `Gufo 0.45.0` + DFlash2 (`turbo`) | 46.74 GiB | 2,246 tok/s (1,431 ms) | 103.3 tok/s | 182.1 tok/s (133 ms) | 216.2 tok/s (3.70 s) |
| `Gufo 0.45.0` + DFlash2 + Dream LoRA (`scale=0`) | 46.94 GiB | 2,251 tok/s (1,423 ms) | 97.0 tok/s | 173.8 tok/s (127 ms) | 220.3 tok/s (3.63 s) |
| `Gufo 0.45.0` + DFlash2 + Dream LoRA (`scale=1`) | 46.94 GiB | 1,951 tok/s (1,642 ms) | 84.9 tok/s | 154.7 tok/s (132 ms) | 203.4 tok/s (3.93 s) |

- **Dream LoRA on Gufo `0.45.0`:** Dropping `in_proj_a`/`in_proj_b` (`ssm_beta_alpha`, 220 tensor pairs)
  makes Qwen4 Dream adapters portable across `llama.cpp` and `Gufo`. Live `scripts/dream-probe.py --check-effect`
  on Gufo passed 5/5 (100% base & adapted, `max_abs_repeat_difference = 0.0`, `max_abs_adapter_difference = 0.391–2.317`)
  and `contract.real.test.ts` passed 9/9 (1 slot-save skipped).
- **Reranker live `/v1/rerank` verification (`llama-vulkan:b13810`):** `mxbai-rerank-large-v2.Q8_0.gguf`
  logged a pooling warning (`default [-1], [4] specified`) and produced inverted rankings on `POST /v1/rerank`.
  `ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF` (639 MB) loaded cleanly with exact separation (`0.9983` vs `0.00002`)
  in `171 ms` (4 docs) and `829 ms` (40 docs).

### How to collect reproducible hardware benchmarks

On an installed opentruffle box:

```sh
# 1. System diagnostics and speed benchmark, preserving the installed baseline
out=$(sudo -u opentruffle mktemp -d)
sudo -u opentruffle ot doctor --out-dir "$out" --json

# 2. Hardware contract suite: engine contract, baseline comparison, LoRA hot-swap, Dream smoke
pnpm test:hw

# 3. Dream trainer standalone smoke test (5 training steps + GGUF export + serve check)
sudo -u opentruffle ot dream doctor --local --json
```

For the equivalent hardware suite on a [supervised desktop](omarchy.md#keep-a-supervised-desktop-ready-for-dream),
run these commands in the checkout as the service owner. The smoke test temporarily takes
chat and embeddings offline.

```sh
ot dream status --local
OT_SERVICE_USER="$(id -un)" OT_DATA="$HOME/.local/share/opentruffle" \
  OT_CLI="$HOME/.local/bin/ot" pnpm test:hw
ot dream status --local
```

The suite prints the temporary directory containing `doctor.json`, `benchmark.json` and, after
successful verification, `dream-check.json`. The last file contains only test measurements and
outcomes. Keep raw reports and Dream history private. Compare against the existing
`<data>/engines/benchmark.json`. Running `ot doctor` without `--out-dir` writes the baseline,
so use a scratch directory for repeat measurements. For electricity measurements, log wall wattage via a smart plug or inline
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
- **Duration:** realistic daily assistant usage until seven autonomous overnight Dream windows
  have trained. The test desktop uses 03:00–08:00 local time. Both 40 eligible lessons and
  50,000 scored tokens are required. Nights below either minimum are skipped and do not count.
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

### Run the held-out comparison

Before training, write at least five distinct prompts with short, unambiguous answers. Keep
the file private, outside the checkout, and leave these cases out of training. Use a JSON
array with one object like this for each case.

```json
{"prompt": "Which unit should I use for the shelf width? Reply with the unit only.", "answers": ["cm", "centimetres"]}
```

Use the same file and model for all runs. On Night 0, record the base score. After a
promotion, use the active adapter ID from `ot dream status --local --json`. The second
command repeats the base measurement and runs the paired comparison.

```sh
python3 scripts/dream-probe.py --cases "$HOME/private/cases.json" --out "$HOME/private/night-0.json"
python3 scripts/dream-probe.py --cases "$HOME/private/cases.json" --adapter "$ADAPTER_ID" \
  --out "$HOME/private/night-1.json"
```

The [probe](../scripts/dream-probe.py) uses Python 3.12+ and sends one user message
directly to the loopback llama.cpp engine on port 7301. It sends no accepted answers,
tools, history or system message. It disables all adapters on each base request and sets
only the selected adapter to scale 1 on paired requests. It never updates global scales.
Run it while the engine is idle. A missing adapter, a changed adapter list or scales,
or a truncated answer invalidates the run.

The score is exact match after case folding and whitespace normalization. The report
includes a hash of the cases, accuracy, and for paired runs the change in percentage
points and a 95% paired bootstrap interval (1,000 resamples, seed 42). Record the
model digest and code revision alongside it. Five cases can exercise the script but
give little statistical power. This probe supplements the full promotion gate.

To see whether the adapter affects inference even when the final answers agree, use
the [five neutral control questions](benchmarks/dream-control-cases.json) separately.
Run this against a server that already has the adapter loaded.

```sh
python3 scripts/dream-probe.py --cases docs/benchmarks/dream-control-cases.json \
  --adapter "$ADAPTER_ID" --check-effect --out "$HOME/private/control.json"
```

`--check-effect` sends three extra one-token requests per case with the adapter off,
on and off again. For tokens common to all three top-five lists, it reports the largest
absolute log probability changes relative to the first request. The two base measurements
show how much the result varies on repeat. A change in probabilities alone says nothing
about whether the answers improved.

Standard output excludes prompts and replies. The new output file (mode `0600`)
contains private transcripts. Review any excerpts and remove personal details before
sharing results. Never publish the raw case file or a private adapter.

### Measurements to publish

Publish the following measurements with redacted or consented examples.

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
| Synthetic Dream smoke test on Strix Halo (`ot dream doctor`) | **Passed on 12 and 13 December 2026** | [Measurements](#measured) |
| Full 7-Night Personalization Experiment | **1 of 7 trained nights verified** (22 Dec 2026: 18/18 metrics, 0 regressions, 8 capability gains, fail-closed reject) | [Night 1 measurements](#first-full-real-data-dream-night-22-december-2026) |

---

## 3. Community benchmark log

Submitted via [Hardware reports](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml):

| Date | Machine | Profile | Prefill (tok/s) | Decode (tok/s) | TTFT (ms) | Dream smoke | Report |
| --- | --- | --- | --- | --- | --- | --- | --- |
| *—* | *Be the first to submit a real hardware run* | — | — | — | — | — | [Submit](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |
