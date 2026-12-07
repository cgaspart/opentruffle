"""Shared fixtures: a tiny random Qwen3.5-MoE model with a byte-level tokenizer and chat template.

Qwen4 (``Qwen/Qwen4-35B-A3B``) is not in transformers 5.4. The closest architecture available is
``Qwen3_5MoeForCausalLM`` (``qwen3_5_moe_text``): hybrid Gated DeltaNet linear attention + gated full
attention, routed experts plus a shared expert, the same module names the LoRA allowlist targets,
and the ``qwen35moe`` path in llama.cpp's converters. It lacks Qwen4's n-gram "engram" embeddings and
MTP head, which the trainer never trains (they are frozen) and the converter skips for adapters.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest

os.environ.setdefault("OT_DREAM_DEVICE", "cpu")
os.environ.setdefault("OT_DREAM_QUANTIZE", "0")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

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
    from transformers import Qwen3_5MoeTextConfig
    from transformers.models.qwen3_5_moe.modeling_qwen3_5_moe import Qwen3_5MoeForCausalLM

    return Qwen3_5MoeForCausalLM(Qwen3_5MoeTextConfig(vocab_size=vocab_size, **{**TINY_CONFIG, **overrides}))


def save_tiny_base(path: Path, dense: bool = False, **overrides: Any) -> Path:
    """Write a tiny model + tokenizer as a Hugging Face model directory; ``overrides`` patch the config."""
    tok = build_tokenizer()
    vocab = ((len(tok) + 15) // 16) * 16
    model = build_tiny_model(vocab, dense=dense, **overrides)
    model.config.eos_token_id = tok.convert_tokens_to_ids("<|im_end|>")
    model.config.pad_token_id = tok.pad_token_id
    model.save_pretrained(str(path))
    tok.save_pretrained(str(path))
    return path


@pytest.fixture(scope="session")
def tiny_base(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return save_tiny_base(tmp_path_factory.mktemp("tiny-qwen35moe"))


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


@pytest.fixture
def fake_llama_cpp(monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("OT_LLAMA_CPP_DIR", str(FAKE_LLAMA_CPP))
    return FAKE_LLAMA_CPP
