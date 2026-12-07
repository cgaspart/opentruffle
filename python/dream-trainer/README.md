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

| File                             | Written by    | Shape                                                               |
| -------------------------------- | ------------- | ------------------------------------------------------------------- |
| `/work/config.json`              | orchestrator  | `TrainerConfig`                                                     |
| `/work/dataset.jsonl`            | orchestrator  | `DatasetRecord` per line (lesson, anchor, personalization)          |
| stdout                           | trainer       | `TrainerLine` per line (progress, metric, eval, done, error)        |
| `/work/evals.json`               | trainer       | `TrainerEvalsFile`                                                  |
| `/adapters/<id>/metrics.json`    | trainer, last | `TrainerMetricsFile`                                                |
| `/work/teacher_topk.safetensors` | trainer       | teacher cache, reused on restart when its fingerprint matches       |
| `/work/checkpoint/`              | trainer       | adapter + optimizer + step, written on SIGTERM and every 15 minutes |

stdout carries only the protocol; logs go to stderr and `/work/train.log`.

## Command line

```
ot-dream run --config /work/config.json [--deadline <unix ms>] [--max-steps N] [--llama-cpp DIR]
ot-dream doctor --base /base --work /work/doctor [--steps 5] [--llama-server BIN --base-gguf FILE]
ot-dream targets --base /base [--regex PATTERN ...]
ot-dream validate (--config FILE | --dataset FILE)
```

Exit codes: `0` success, `1` failure (a fatal `error` line explains it), `2` usage error, `143`
stopped by SIGTERM or the memory watchdog after saving a checkpoint. Running `run` again with the
same config resumes from that checkpoint.

`doctor` is the install and post-update smoke test: it loads the model, asserts the LoRA targets
cover attention, Gated DeltaNet and the shared expert, trains 5 steps on synthetic lessons through the
real pipeline, saves, converts to GGUF and, given `--llama-server` and `--base-gguf`, loads the adapter
in llama-server and sends one chat. It writes `<work>/doctor.json`; any failed check exits 1 and the
orchestrator switches Dream to insights-only mode.

## Environment

| Variable                     | Default                         | Meaning                                                                                                |
| ---------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `OT_DREAM_DEVICE`            | `cuda` if available, else `cpu` | torch device (ROCm builds expose HIP as `cuda`)                                                        |
| `OT_DREAM_DTYPE`             | `bf16` on GPU, `fp32` on CPU    | compute dtype (`bf16`/`bfloat16`, `fp32`/`float32`)                                                    |
| `OT_DREAM_QUANTIZE`          | `auto`                          | `1` forces NF4 (bitsandbytes), `0` disables it; `auto` quantises on GPU when bitsandbytes is installed |
| `OT_DREAM_TRUST_REMOTE_CODE` | `0`                             | `1` allows model code shipped in the base directory (for architectures newer than transformers 5.4)    |
| `OT_LLAMA_CPP_DIR`           | `/opt/llama.cpp`                | llama.cpp checkout with `convert_lora_to_gguf.py` and `gguf-py`                                        |

## Container

`deploy/containers/dream-trainer.Containerfile` builds the image on Ubuntu 24.04 / Python 3.12 with
torch 2.11.0+rocm7.13 from TheRock's gfx1151 index, bitsandbytes 0.50.0.dev0 compiled for ROCm,
flash-linear-attention 0.5.x, transformers 5.4.0 and peft 0.18.1, and copies llama.cpp's converter from
the engine's pinned tag (`b12969`) with `patches/` applied.

### patches/

`0001-lora-merged-shared-input.patch`: Qwen3.5 dense and Qwen4 GGUFs fuse `in_proj_qkv` + `in_proj_z`
into `attn_qkv_gate` and `in_proj_b` + `in_proj_a` into `ssm_beta_alpha`. Upstream
`convert_lora_to_gguf.py` skips that merge for LoRA tensors, so the adapter names tensors the base model
does not have and llama-server refuses to load it. The patch merges LoRA pairs too: for parts with
different `A`, the merged adapter uses `A = [A_0; A_1]` and `B = blockdiag(B_0·R/r_0, B_1·R/r_1)`
with `R = r_0 + r_1`, which reproduces each part's `alpha/r_i · B_i A_i` under llama.cpp's
`alpha/rank` scaling. `tests/test_export_gguf.py` checks the merged deltas numerically when
`OT_LLAMA_CPP_DIR` is set.

## Development

```
cd python/dream-trainer
uv sync
uv run pytest                     # CPU, ~1 minute
uv run ruff check . && uv run ruff format --check .
OT_LLAMA_CPP_DIR=~/src/llama.cpp uv run pytest -m llamacpp   # real converter (tag b12969)
```

The tests build a tiny random `Qwen3_5MoeForCausalLM` (hidden 64, 3 Gated DeltaNet layers + 1 gated
full-attention layer, 8 routed experts + a shared expert) with a byte-level tokenizer and a Qwen-style
chat template. Qwen4 is not in transformers 5.4; Qwen3.5-MoE is the closest available class: the same
hybrid attention, module names and llama.cpp `qwen35moe` conversion path. It lacks Qwen4's n-gram
embeddings and MTP head, which the trainer freezes and the adapter converter skips.

The eval pack is built with `uv run scripts/build-evals-pack.py --out /var/lib/opentruffle/evals`
from the pinned dataset revisions in `evals/manifest.json` (FLORES+ is gated: set `HF_TOKEN`). The
tests build a small pack from fixture rows with the same script.
