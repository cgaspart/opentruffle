# ot-dream

The Dream trainer: one nightly run of on-device self-distillation for opentruffle (design spec
§4.7.3–§4.7.5). The `dream` module in the backend writes `dream/<night>/config.json` and
`dataset.jsonl`, starts the `dream-trainer` container and reads the JSONL lines it prints.

```
config.json + dataset.jsonl
  → teacher pre-pass (top-64 log-probs of the active adapter given the lesson, cached)
  → time-boxed training (JS-gated forward/reverse KL distillation + anchor KL, LoRA only)
  → likelihood + personalization evals, candidate vs best, paired bootstrap
  → adapters/<id>/{adapter_model.safetensors, adapter_config.json, adapter.gguf, metrics.json, lessons.jsonl}
```

## Contract

The shapes are owned by `packages/shared/src/dream.ts`; `ot_dream/config.py` mirrors them as pydantic
models and `tests/test_contract_schemas.py` checks the mirror against the generated JSON Schemas in
`packages/shared/schemas`.

| File                             | Written by    | Shape                                                                  |
| -------------------------------- | ------------- | ---------------------------------------------------------------------- |
| `/work/config.json`              | orchestrator  | `TrainerConfig`                                                        |
| `/work/dataset.jsonl`            | orchestrator  | `DatasetRecord` per line (lesson, anchor, personalization)             |
| stdout                           | trainer       | `TrainerLine` per line (progress, metric, eval, done, error)           |
| `/work/evals.json`               | trainer       | `TrainerEvalsFile`                                                     |
| `/adapters/<id>/metrics.json`    | trainer, last | `TrainerMetricsFile`                                                   |
| `/work/teacher_topk.safetensors` | trainer       | teacher cache, reused on restart when its fingerprint matches          |
| `/work/checkpoint/`              | trainer       | adapter + optimizer + step, written on SIGTERM and every 15 minutes    |
| `/evals` (read-only)             | release       | the eval pack from `scripts/build-evals-pack.py`, with `anchors.jsonl` |

stdout carries only the protocol; logs go to stderr and `/work/train.log`.

The eval pack is required: without it (or with a corrupt or incomplete pack) `run` fails before
training with `likelihood evals unavailable: ...`, because the gate could not check the candidate for
regressions. A candidate value that is not finite (NaN/inf perplexity or log-likelihood) while the
best's is finite is the worst regression: it is written to `evals.json` with `regressed: true`,
`candidate: ±1e30` (on the losing side) and `se: 0`, plus a non-fatal `error` line. A metric listed
explicitly in `evals.metrics` but missing from the pack, a metric with no scorable item, a metric cut
by the deadline and a non-finite _best_ value are reported as non-fatal `error` lines and left out of
`evals.json`; the gate must treat any expected metric that is absent as a reason to reject. Metrics
scored on fewer than 5 paired items are reported with `improved: false, regressed: false` (and a note).
When `dataset.jsonl` has no `source: "bundled"` anchors, the pack's `anchors.jsonl` (generic chat and
tool trajectories, disjoint from the eval items) is used for anchor replay.

Over-long conversations are fitted into `optim.max_seq_len` without touching the system section
(system prompt, `<lesson>`, insights and the tool definitions): earlier exchanges are dropped whole,
oldest first, then the oldest assistant/tool turns after the last user message, and only then the
oldest text of the last user message. The student prompt drops exactly what its teacher prompt
dropped. A lesson whose `<lesson>` block still cannot fit next to the completion is skipped (reported
in the non-fatal "records could not be scored" line).

### Contract gaps

- The spec's run command (§4.7.3) lacks the eval pack mount and, under rootless podman, the device
  groups: the orchestrator must add `-v <data>/evals:/evals:ro` (the `TrainerConfig.evals.pack_dir`
  default) and `--group-add keep-groups`, or every night fails with `likelihood evals unavailable`.
  The pack is host data (`<data>/evals/`, built by `scripts/build-evals-pack.py` from pinned dataset
  revisions), not part of the image.
- `TrainerEvalsFile` does not list the metrics the trainer was asked for, so a metric that could not
  be judged is simply absent. The gate must reject a candidate when any of the 15 likelihood and 3
  personalization metrics (or the ones named in `evals.metrics`) is missing from `evals.json`.

## Command line

```
ot-dream run --config /work/config.json [--deadline <unix ms>] [--max-steps N] [--llama-cpp DIR]
ot-dream doctor --base /base --work /work/doctor [--steps 5] [--max-seq-len 8192]
                [--llama-server BIN --base-gguf FILE] [--require-serve]
ot-dream targets --base /base [--regex PATTERN ...]
ot-dream validate (--config FILE | --dataset FILE)
```

The image has no entrypoint; the command names the program (`podman run ... ot-dream-trainer ot-dream
run --config /work/config.json`, spec §4.7.3). A repeated program name (`ot-dream ot-dream run ...`,
from a wrapper that prepends it) is tolerated.

Exit codes: `0` success, `1` failure (a fatal `error` line explains it), `2` usage error, `143`
stopped by SIGTERM or the memory watchdog. The fatal line says what was kept, e.g.
`interrupted: received SIGTERM during training; checkpoint at step 12 saved`,
`...during the teacher pre-pass; teacher cache with 40/96 examples saved`,
`...during the likelihood evals; trained adapter kept (checkpoint marked trained); a rerun resumes at
the evals`, or `...while loading the base model; nothing was saved`. Running `run` again with the same
config resumes from whatever was saved: a partial teacher cache, the step checkpoint, or a finished
training run (which goes straight to the evals and the GGUF export).

`doctor` is the install and post-update smoke test: it loads the model, asserts the LoRA targets
cover attention, Gated DeltaNet and the shared expert, trains 5 steps on synthetic lessons as long as
the night's `max_seq_len` (8192 by default, `--max-seq-len` to change) through the real pipeline,
saves, converts to GGUF and, given `--llama-server` and `--base-gguf`, loads the adapter in
llama-server and sends one chat. It writes `<work>/doctor.json`:

```
{"ok": true, "served": false, "max_seq_len": 8192, "peak_mem_gb": 71.2,
 "checks": [{"name": "model_load", "ok": true, "status": "ok", ...}, ...,
            {"name": "llama_server", "ok": false, "status": "skipped", "detail": "..."}], ...}
```

Each check has `status` `ok`, `failed` or `skipped`. Any `failed` check exits 1 and the orchestrator
switches Dream to insights-only mode. Without a llama-server the serve check is `skipped` and
`served` is false: the orchestrator must then run the serve check itself against its own engine
(or pass `--require-serve` to make a missing server a failure).

## Environment

| Variable                     | Default                         | Meaning                                                                                                                                                                                                 |
| ---------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OT_DREAM_DEVICE`            | `cuda` if available, else `cpu` | torch device (ROCm builds expose HIP as `cuda`)                                                                                                                                                         |
| `OT_DREAM_DTYPE`             | `bf16` on GPU, `fp32` on CPU    | compute dtype (`bf16`/`bfloat16`, `fp32`/`float32`)                                                                                                                                                     |
| `OT_DREAM_QUANTIZE`          | `auto`                          | `1` forces NF4 (bitsandbytes, CPU too), `0` disables it; `auto` quantises on GPU when bitsandbytes is installed                                                                                         |
| `OT_DREAM_TRUST_REMOTE_CODE` | `auto`                          | `auto`: built-in architectures load without remote code, newer ones (Qwen4 on transformers 5.4) with the code shipped in the base directory (`config.json` `auto_map`); `1` always trusts it, `0` never |
| `OT_LLAMA_CPP_DIR`           | `/opt/llama.cpp`                | llama.cpp checkout with `convert_lora_to_gguf.py` and `gguf-py`                                                                                                                                         |

NF4 covers every linear layer _and_ the fused routed experts (`mlp.experts.gate_up_proj` /
`down_proj`, most of the parameters), which transformers' bitsandbytes integration alone leaves in
bf16 (`ot_dream/quant.py`). Embeddings (including Qwen4's n-gram tables), the LM head, MoE routers,
the vision tower and the MTP head stay bf16; a post-load audit fails the run if anything else is
still 16-bit. Frozen weights are never upcast to fp32. Before loading, the peak is estimated from the
checkpoint's shard headers (NF4 vs kept parameters, plus 12 GiB for activations and optimizer) and
checked against the cgroup limit and `MemAvailable`. From the model load to the end of the export a
watchdog trips like a SIGTERM (during the load it aborts at once, mid-tensor) when the cgroup working
set (`memory.current` minus the reclaimable page cache) plus the GPU allocator's reservations reach
95% of the limit, or when `MemAvailable` drops below 2 GiB.

## Container

`deploy/containers/dream-trainer.Containerfile` builds the image on Ubuntu 24.04 / Python 3.13 with
torch 2.11.0+rocm7.13 and Triton 3.6 from TheRock's gfx1151 index, bitsandbytes 0.50.0.dev0 compiled
for ROCm from a pinned commit, flash-linear-attention 0.5.x, transformers 5.4.0, peft 0.18.1 and
accelerate 1.16.0, and copies llama.cpp's converter from the engine's pinned tag (`b13146`, commit
checked) with `patches/` applied (a patch that does not apply fails the build).

The container runs as root, which rootless podman maps to the invoking user, so the bind mounts stay
writable. Run it with `--group-add keep-groups` so that user's `video`/`render` groups reach
`/dev/kfd` and `/dev/dri`, and mount the eval pack read-only at `/evals`:

```
podman run --rm --device /dev/kfd --device /dev/dri --group-add keep-groups --memory 96g --network none \
  -v models/core-hf:/base:ro -v dream/<night>:/work -v adapters:/adapters -v evals:/evals:ro \
  ot-dream-trainer ot-dream run --config /work/config.json
```

### patches/

`0001-lora-merged-shared-input.patch`: Qwen3.5 dense and Qwen4 GGUFs fuse `in_proj_qkv` + `in_proj_z`
into `attn_qkv_gate` and `in_proj_b` + `in_proj_a` into `ssm_beta_alpha`. Upstream
`convert_lora_to_gguf.py` skips that merge for LoRA tensors, so the adapter names tensors the base model
does not have and llama-server refuses to load it. The patch merges LoRA pairs too: for parts with
different `A`, the merged adapter uses `A = [A_0; A_1]` and `B = blockdiag(B_0·R/r_0, B_1·R/r_1)`
with `R = r_0 + r_1`, which reproduces each part's `alpha/r_i · B_i A_i` under llama.cpp's
`alpha/rank` scaling. `tests/test_export_gguf.py` checks the merged deltas numerically with the real
converter.

## Development

```
cd python/dream-trainer
uv sync                           # dev group: pytest, ruff, gguf, bitsandbytes + accelerate (NF4 on CPU)
uv run pytest                     # CPU, ~1 minute
uv run ruff check . && uv run ruff format --check .
uv run pytest -m llamacpp         # the real converter only
```

Tests marked `llamacpp` run llama.cpp's real converter at tag `b13146`: from `OT_LLAMA_CPP_DIR` when
set, otherwise from a sparse checkout (converter files only) fetched once into
`$XDG_CACHE_HOME/ot-dream/llama.cpp-b13146`. `OT_LLAMA_CPP_FETCH=0` forbids the fetch; the tests
then skip locally but fail under `CI=true`, so CI can never silently stop running them.

The tests build a tiny random `Qwen3_5MoeForCausalLM` (hidden 64, 3 Gated DeltaNet layers + 1 gated
full-attention layer, 8 routed experts + a shared expert) with a byte-level tokenizer and a Qwen-style
chat template. Qwen4 is not in transformers 5.4; Qwen3.5-MoE is the closest available class: the same
hybrid attention, module names and llama.cpp `qwen35moe` conversion path. It lacks Qwen4's n-gram
embeddings and MTP head, which the trainer freezes and the adapter converter skips.

The eval pack is built with `uv run scripts/build-evals-pack.py --out <dir>` from the pinned dataset
revisions in `evals/manifest.json` (FLORES+ is gated: set `HF_TOKEN`). Besides the 15 metric files it
writes `anchors.jsonl`, the bundled anchor-replay records (`--only anchors` rebuilds just those). The
tests build a small pack from fixture rows with the same script.

On a box nobody runs the script: the release workflow (`.github/workflows/release.yml`) builds the
pack into the signed release tarball as `evals/`, and the installer's `evals` step
(`deploy/lib/evals.sh`, also run on every update) verifies it against its manifest and copies it into
`/var/lib/opentruffle/evals`. Without a usable pack core reports Dream as insights-only with the
reason, and `ot dream doctor` fails before stopping the engines, instead of letting every night fail
in the trainer. `sudo install.sh --redo evals` repairs a missing or damaged pack.
