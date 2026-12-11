"""Shared fixtures: a tiny random Qwen4 model laid out like ``Qwen/Qwen4-35B-A3B``.

It has what the real checkpoint has: the multimodal config, hybrid Gated DeltaNet linear attention +
indexed full attention, routed experts plus a shared expert, hyper-connections, the n-gram "engram"
table in shards, and the fast tokenizer in ``tokenizer-compat/``. Only the sizes are small and the
tokenizer is byte-level. ``dense=True`` builds the dense Qwen3.5 sibling for the converter tests.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any

import pytest

os.environ.setdefault("OT_DREAM_DEVICE", "cpu")
os.environ.setdefault("OT_DREAM_QUANTIZE", "0")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("HF_HUB_OFFLINE", "1")  # as in the image; bitsandbytes fetches CPU kernels otherwise
# Remote-code models (test_modeling.py) are copied into the modules cache; keep it out of ~/.cache.
os.environ.setdefault("HF_MODULES_CACHE", tempfile.mkdtemp(prefix="ot-dream-hf-modules-"))

TESTS = Path(__file__).resolve().parent
REPO_ROOT = TESTS.parents[2]
SHARED_SCHEMAS = REPO_ROOT / "packages" / "shared" / "schemas"
FIXTURES = TESTS / "fixtures"
FAKE_LLAMA_CPP = FIXTURES / "fake_llama_cpp"

SPECIAL_TOKENS = [
    "<|endoftext|>",
    "<|im_start|>",
    "<|im_end|>",
    "<think>",
    "</think>",
    "<tool_call>",
    "</tool_call>",
    "<tool_response>",
    "</tool_response>",
]

# A compact Qwen-style template: system + tools block, reasoning, tool calls, tool responses.
CHAT_TEMPLATE = (
    "{% if tools %}"
    "<|im_start|>system\n"
    "{% if messages[0].role == 'system' %}{{ messages[0].content }}\n\n{% endif %}"
    "# Tools\n<tools>"
    "{% for tool in tools %}{{ '\\n' }}{{ tool | tojson }}{% endfor %}"
    "{{ '\\n' }}</tools><|im_end|>\n"
    "{% elif messages[0].role == 'system' %}"
    "<|im_start|>system\n{{ messages[0].content }}<|im_end|>\n"
    "{% endif %}"
    "{% for m in messages %}"
    "{% if m.role == 'system' and loop.first %}"
    "{% elif m.role == 'user' or m.role == 'system' %}"
    "<|im_start|>{{ m.role }}\n{{ m.content }}<|im_end|>\n"
    "{% elif m.role == 'assistant' %}"
    "<|im_start|>assistant\n"
    "{% if m.reasoning_content %}<think>\n{{ m.reasoning_content }}\n</think>\n\n{% endif %}"
    "{{ m.content }}"
    "{% if m.tool_calls %}{% for tc in m.tool_calls %}"
    "{{ '\\n' }}"
    '<tool_call>\n{"name": "{{ tc.function.name }}", "arguments": {{ tc.function.arguments | tojson }}}\n</tool_call>'
    "{% endfor %}{% endif %}"
    "<|im_end|>\n"
    "{% elif m.role == 'tool' %}"
    "<|im_start|>user\n<tool_response>\n{{ m.content }}\n</tool_response><|im_end|>\n"
    "{% endif %}"
    "{% endfor %}"
    "{% if add_generation_prompt %}<|im_start|>assistant\n{% endif %}"
)

TINY_CONFIG: dict[str, Any] = {
    "hidden_size": 64,
    "num_hidden_layers": 4,
    "layer_types": ["linear_attention", "linear_attention", "linear_attention", "full_attention"],
    "num_attention_heads": 4,
    "num_key_value_heads": 2,
    "head_dim": 16,
    "linear_num_key_heads": 2,
    "linear_num_value_heads": 4,
    "linear_key_head_dim": 16,
    "linear_value_head_dim": 16,
    "num_experts": 8,
    "num_experts_per_tok": 2,
    "moe_intermediate_size": 32,
    "shared_expert_intermediate_size": 32,
    "max_position_embeddings": 4096,
    # Real Qwen3.5/Qwen4 configs declare their MTP block; llama.cpp's converter requires it.
    "mtp_num_hidden_layers": 1,
}

#: What Qwen4 adds to Qwen3.5-MoE.
TINY_QWEN4: dict[str, Any] = {
    "hc_count": 4,
    "hc_lowrank": 8,
    "ple_layer_ids": [2],
    "ple_embed_dim": 64,
    "ngram_vocab_size_base": 101,
    "make_ngram_vocab_size_divisible_by": 16,
    "split_ngram_parts": 4,
    "indexer_n_heads": 2,
    "indexer_head_dim": 16,
    "indexer_budget": 512,
    "indexer_compress_ratio": 4,
    "output_gate_type": "sigmoid",
    "rope_parameters": {
        "rope_type": "default",
        "rope_theta": 10000000,
        "partial_rotary_factor": 0.25,
        "mrope_interleaved": True,
        "mrope_section": [1, 1, 0],
    },
}

TINY_VISION: dict[str, Any] = {
    "depth": 1,
    "hidden_size": 16,
    "intermediate_size": 32,
    "num_heads": 2,
    "out_hidden_size": 64,
    "num_position_embeddings": 16,
}


def build_tokenizer() -> Any:
    from tokenizers import Tokenizer, decoders, models, pre_tokenizers
    from transformers import PreTrainedTokenizerFast

    alphabet = pre_tokenizers.ByteLevel.alphabet()
    vocab = {ch: i for i, ch in enumerate(sorted(alphabet))}
    tok = Tokenizer(models.BPE(vocab=vocab, merges=[]))
    tok.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False, use_regex=True)
    tok.decoder = decoders.ByteLevel()
    tok.add_special_tokens(SPECIAL_TOKENS)
    fast = PreTrainedTokenizerFast(
        tokenizer_object=tok,
        eos_token="<|im_end|>",
        pad_token="<|endoftext|>",
    )
    fast.chat_template = CHAT_TEMPLATE
    return fast


def build_tiny_model(vocab_size: int, seed: int = 0, dense: bool = False, **overrides: Any) -> Any:
    """``dense=True`` builds the dense Qwen3.5 sibling (same hybrid attention, plain MLP)."""
    import torch

    torch.manual_seed(seed)
    if dense:
        from transformers import Qwen3_5TextConfig
        from transformers.models.qwen3_5.modeling_qwen3_5 import Qwen3_5ForCausalLM

        cfg = {k: v for k, v in TINY_CONFIG.items() if "expert" not in k}
        cfg["intermediate_size"] = 64
        return Qwen3_5ForCausalLM(Qwen3_5TextConfig(vocab_size=vocab_size, **{**cfg, **overrides}))
    from transformers import Qwen4MoeConfig, Qwen4MoeForConditionalGeneration

    text = {"vocab_size": vocab_size, "eos_token_id": 0, **TINY_CONFIG, **TINY_QWEN4, **overrides}
    return Qwen4MoeForConditionalGeneration(Qwen4MoeConfig(text_config=text, vision_config=TINY_VISION))


def save_tiny_base(path: Path, dense: bool = False, **overrides: Any) -> Path:
    """Write a tiny model + tokenizer as a Hugging Face model directory; ``overrides`` patch the config."""
    tok = build_tokenizer()
    vocab = ((len(tok) + 15) // 16) * 16
    # The eos id feeds Qwen4's n-gram hash, so the model is built with the real one.
    ids = {"eos_token_id": tok.convert_tokens_to_ids("<|im_end|>"), "pad_token_id": tok.pad_token_id}
    model = build_tiny_model(vocab, dense=dense, **{**ids, **overrides})
    model.save_pretrained(str(path))
    tok.save_pretrained(str(path if dense else path / "tokenizer-compat"))
    return path


@pytest.fixture(scope="session")
def tiny_base(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return save_tiny_base(tmp_path_factory.mktemp("tiny-qwen4"))


@pytest.fixture(scope="session")
def tokenizer(tiny_base: Path) -> Any:
    from ot_dream.modeling import load_tokenizer

    return load_tokenizer(tiny_base)


@pytest.fixture(scope="session")
def schemas() -> dict[str, dict[str, Any]]:
    if not SHARED_SCHEMAS.is_dir():
        pytest.skip(f"{SHARED_SCHEMAS} not found (tests run from the opentruffle repository)")
    return {p.name.removesuffix(".schema.json"): json.loads(p.read_text()) for p in SHARED_SCHEMAS.glob("*.json")}


def dataset_lines() -> list[dict[str, Any]]:
    return [json.loads(line) for line in (FIXTURES / "dataset.jsonl").read_text().splitlines() if line.strip()]


def write_night(
    root: Path,
    base: Path,
    *,
    pack: Path | None,
    adapter_id: str = "a1",
    init: str | None = None,
    teacher: str | None = None,
    best: str | None = None,
    deadline_ms: int | None = None,
    **extra: Any,
) -> Path:
    """Lay out ``dream/<night>`` + ``adapters`` like the orchestrator does and return config.json."""
    import time

    work = root / "work"
    work.mkdir(parents=True, exist_ok=True)
    (root / "adapters").mkdir(exist_ok=True)
    (work / "dataset.jsonl").write_text((FIXTURES / "dataset.jsonl").read_text())
    cfg = {
        "schema_version": 1,
        "night": "2026-12-08",
        "base_model_dir": str(base),
        "work_dir": str(work),
        "adapters_dir": str(root / "adapters"),
        "output_adapter_id": adapter_id,
        "init_adapter_dir": init,
        "teacher_adapter_dir": teacher,
        "best_adapter_dir": best,
        "deadline": deadline_ms if deadline_ms is not None else int((time.time() + 3600) * 1000),
        "lora": {"r": 4, "alpha": 8},
        "optim": {"effective_batch": 2, "max_seq_len": 1024},
        "evals": {"pack_dir": str(pack) if pack else str(root / "no-pack"), "bootstrap": 200},
        **extra,
    }
    path = work / "config.json"
    path.write_text(json.dumps(cfg, indent=2))
    return path


@pytest.fixture(scope="session")
def eval_pack(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """A small eval pack built by scripts/build-evals-pack.py from local fixture rows."""
    sys.path.insert(0, str(TESTS))
    from pack_fixture import build_fixture_pack

    return build_fixture_pack(tmp_path_factory.mktemp("evals-pack"))


#: The llama.cpp tag the trainer image pins (deploy/containers/dream-trainer.Containerfile) and its commit.
LLAMA_CPP_TAG = "b13146"
LLAMA_CPP_COMMIT = "ade310008647ae40fd48287d0eab6563c061fc31"
LLAMA_CPP_REPO = "https://github.com/ggml-org/llama.cpp.git"
#: Only what the converter needs (the same files the image copies to /opt/llama.cpp).
LLAMA_CPP_PATHS = ("/convert_lora_to_gguf.py", "/convert_hf_to_gguf.py", "/conversion/", "/gguf-py/", "/LICENSE")


def _git(*args: str, cwd: Path | None = None) -> str:
    import subprocess

    proc = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True, timeout=600)
    if proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {proc.stderr.strip()}")
    return proc.stdout.strip()


def fetch_llama_cpp(dest: Path) -> Path:
    """A sparse, shallow checkout of llama.cpp at :data:`LLAMA_CPP_TAG` with only the converter files."""
    import shutil
    import tempfile

    if (dest / "convert_lora_to_gguf.py").is_file():
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=dest.name + ".", dir=dest.parent))
    try:
        _git("clone", "--quiet", "--depth", "1", "--branch", LLAMA_CPP_TAG, "--filter=blob:none", "--sparse",
             LLAMA_CPP_REPO, str(tmp / "src"))  # fmt: skip
        src = tmp / "src"
        _git("sparse-checkout", "set", "--no-cone", *LLAMA_CPP_PATHS, cwd=src)
        commit = _git("rev-parse", "HEAD", cwd=src)
        if commit != LLAMA_CPP_COMMIT:
            raise RuntimeError(f"llama.cpp {LLAMA_CPP_TAG} resolved to {commit}, expected {LLAMA_CPP_COMMIT}")
        try:
            src.rename(dest)
        except OSError:
            if not (dest / "convert_lora_to_gguf.py").is_file():  # not a concurrent fetch that won the race
                raise
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return dest


@pytest.fixture(scope="session")
def real_llama_cpp() -> Path:
    """llama.cpp's real converter for ``llamacpp`` tests.

    ``OT_LLAMA_CPP_DIR`` wins (the image's ``/opt/llama.cpp`` or any b13146 checkout). Otherwise a
    sparse checkout of the pinned tag is fetched once into ``$XDG_CACHE_HOME/ot-dream`` (set
    ``OT_LLAMA_CPP_FETCH=0`` to forbid the network). If no converter is available the tests skip
    locally and fail in CI, so they can never silently stop running there.
    """
    explicit = os.environ.get("OT_LLAMA_CPP_DIR")
    if explicit and (Path(explicit) / "convert_lora_to_gguf.py").is_file():
        return Path(explicit)
    problem = f"OT_LLAMA_CPP_DIR={explicit} has no convert_lora_to_gguf.py" if explicit else None
    if problem is None:
        if os.environ.get("OT_LLAMA_CPP_FETCH", "1") == "0":
            problem = "OT_LLAMA_CPP_FETCH=0 and OT_LLAMA_CPP_DIR is not set"
        else:
            cache = Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "ot-dream"
            try:
                return fetch_llama_cpp(cache / f"llama.cpp-{LLAMA_CPP_TAG}")
            except (OSError, RuntimeError) as e:
                problem = f"cannot fetch llama.cpp {LLAMA_CPP_TAG}: {e}"
    if os.environ.get("CI"):
        pytest.fail(f"the real llama.cpp converter is required in CI: {problem}")
    pytest.skip(problem)


@pytest.fixture
def fake_llama_cpp(monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("OT_LLAMA_CPP_DIR", str(FAKE_LLAMA_CPP))
    return FAKE_LLAMA_CPP
