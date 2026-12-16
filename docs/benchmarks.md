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
| **Dream peak memory** (NF4 QLoRA, 8K seq) | ~70–85 GiB | Trainer peak 41.2 GiB (larger of peak process RSS and device allocation). Total unified memory usage remains unmeasured. |
| **Dream night duration** (teacher pre-pass + train + 18 evals + GGUF) | 2–6 hours (time-boxed window) | Five-step smoke tests at 8K took 19m 38s and 20m 27s. A full training night remains unmeasured. |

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
| Full 7-Night Personalization Experiment | **0 of 7 trained nights verified** | Waiting for enough eligible material for the first training night |

---

## 3. Community benchmark log

Submitted via [Hardware reports](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml):

| Date | Machine | Profile | Prefill (tok/s) | Decode (tok/s) | TTFT (ms) | Dream smoke | Report |
| --- | --- | --- | --- | --- | --- | --- | --- |
| *—* | *Be the first to submit a real hardware run* | — | — | — | — | — | [Submit](https://github.com/cgaspart/opentruffle/issues/new?template=hardware_report.yml) |
