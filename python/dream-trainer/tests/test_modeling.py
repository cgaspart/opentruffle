"""Base model loading: Qwen4, architectures the pinned transformers lacks, and remote-code policy."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
import torch

from conftest import save_tiny_base
from ot_dream.modeling import (
    UnsupportedArchitectureError,
    build_meta_model,
    load_base_model,
    load_tokenizer,
    resolve_trust_remote_code,
    tokenizer_dir,
)

CONFIG_PY = """
from transformers import Qwen3_5TextConfig


class OtNextConfig(Qwen3_5TextConfig):
    model_type = "ot_next_moe"
"""

MODELING_PY = """
from transformers import Qwen3_5ForCausalLM

from .configuration_ot_next import OtNextConfig


class OtNextForCausalLM(Qwen3_5ForCausalLM):
    config_class = OtNextConfig
"""


def _next_arch(dest: Path, *, with_code: bool = True) -> Path:
    """The tiny model relabelled as an architecture transformers does not know."""
    save_tiny_base(dest, dense=True)
    cfg = json.loads((dest / "config.json").read_text())
    cfg["model_type"] = "ot_next_moe"
    cfg["architectures"] = ["OtNextForCausalLM"]
    cfg["auto_map"] = {
        "AutoConfig": "configuration_ot_next.OtNextConfig",
        "AutoModelForCausalLM": "modeling_ot_next.OtNextForCausalLM",
    }
    (dest / "config.json").write_text(json.dumps(cfg))
    if with_code:
        (dest / "configuration_ot_next.py").write_text(CONFIG_PY)
        (dest / "modeling_ot_next.py").write_text(MODELING_PY)
    return dest


def test_qwen4_tokenizer_comes_from_its_compat_directory(tiny_base: Path) -> None:
    assert not (tiny_base / "tokenizer.json").exists()
    tok = load_tokenizer(tiny_base)
    assert tok.is_fast and tok.chat_template


def test_tokenizer_dir_requires_a_tokenizer_and_prefers_the_base(tmp_path: Path) -> None:
    compat = tmp_path / "tokenizer-compat"
    compat.mkdir()
    assert tokenizer_dir(tmp_path) == tmp_path
    (compat / "tokenizer.json").touch()
    assert tokenizer_dir(tmp_path) == compat
    (tmp_path / "tokenizer.json").touch()
    assert tokenizer_dir(tmp_path) == tmp_path


def test_known_architecture_never_needs_remote_code(tiny_base: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OT_DREAM_TRUST_REMOTE_CODE", raising=False)
    assert resolve_trust_remote_code(tiny_base) is False
    monkeypatch.setenv("OT_DREAM_TRUST_REMOTE_CODE", "never")
    assert resolve_trust_remote_code(tiny_base) is False
    monkeypatch.setenv("OT_DREAM_TRUST_REMOTE_CODE", "1")
    assert resolve_trust_remote_code(tiny_base) is True


def test_unknown_architecture_without_code_is_explained(tmp_path: Path) -> None:
    base = _next_arch(tmp_path / "base", with_code=False)
    with pytest.raises(UnsupportedArchitectureError, match=r"model_type 'ot_next_moe' is not in transformers 5\."):
        resolve_trust_remote_code(base)
    with pytest.raises(UnsupportedArchitectureError, match=r"modeling code \(configuration_ot_next\.py, modeling"):
        load_base_model(str(base), torch.device("cpu"), quantize=False)
    cfg = json.loads((base / "config.json").read_text())
    del cfg["auto_map"]
    (base / "config.json").write_text(json.dumps(cfg))
    with pytest.raises(UnsupportedArchitectureError, match="ships no modeling code"):
        resolve_trust_remote_code(base)
    (base / "config.json").write_text("{")
    with pytest.raises(UnsupportedArchitectureError, match="cannot read the base model config"):
        resolve_trust_remote_code(base)


def test_unknown_architecture_loads_with_its_shipped_code(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    base = _next_arch(tmp_path / "base")
    monkeypatch.delenv("OT_DREAM_TRUST_REMOTE_CODE", raising=False)
    assert resolve_trust_remote_code(base) is True
    model = load_base_model(str(base), torch.device("cpu"), quantize=False)
    assert type(model).__name__ == "OtNextForCausalLM"
    assert not any(p.requires_grad for p in model.parameters())
    meta = build_meta_model(base)
    assert next(meta.parameters()).device.type == "meta"
    assert {n for n, _ in meta.named_modules()} == {n for n, _ in model.named_modules()}
    assert load_tokenizer(base).chat_template
    monkeypatch.setenv("OT_DREAM_TRUST_REMOTE_CODE", "0")
    with pytest.raises(UnsupportedArchitectureError, match="set OT_DREAM_TRUST_REMOTE_CODE=auto or 1"):
        resolve_trust_remote_code(base)


def test_streaming_concatenate_streams_shards_in_order() -> None:
    import transformers.core_model_loading as cml

    from ot_dream.modeling import _streaming_load_guards

    class DummyModel(torch.nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.ngram_embedding = torch.nn.Embedding(6, 4)

    with torch.device("meta"):
        meta = DummyModel()

    s0 = torch.arange(8, dtype=torch.float32).reshape(2, 4)
    s1 = torch.arange(8, 16, dtype=torch.float32).reshape(2, 4)
    s2 = torch.arange(16, 24, dtype=torch.float32).reshape(2, 4)
    conv = cml.WeightConverter(
        source_patterns="ngram_embedding.shard_*.weight",
        target_patterns="ngram_embedding.weight",
        operations=[cml.Concatenate(dim=0)],
    )
    for i, shard in enumerate((s0, s1, s2)):
        conv.add_tensor(
            "ngram_embedding.weight",
            f"ngram_embedding.shard_{i}.weight",
            "ngram_embedding.shard_*.weight",
            lambda t=shard: t.clone(),  # type: ignore[arg-type]
        )
    with _streaming_load_guards(quantize=True):
        out = conv.convert("ngram_embedding.weight", model=meta)
    assert torch.equal(out["ngram_embedding.weight"], torch.cat([s0, s1, s2], dim=0))


def test_chunked_prefill_matches_single_shot_on_peft_qwen4(tiny_base: Path) -> None:
    from ot_dream.data import TokenSeq
    from ot_dream.modeling import _span_token_logprobs_chunked, attach_candidate, span_token_logprobs
    from ot_dream.targets import resolve_for_model

    model = load_base_model(str(tiny_base), torch.device("cpu"), quantize=False)
    targets = resolve_for_model(model, None)
    peft_model = attach_candidate(model, list(targets.names), 4, 8, 0.0, None).eval()

    torch.manual_seed(0)
    ids = tuple(torch.randint(3, 200, (160,)).tolist())
    for span_start in (150, 90, 50):
        seq = TokenSeq(input_ids=ids, span_start=span_start)
        full = span_token_logprobs(peft_model, seq)
        chunked = _span_token_logprobs_chunked(peft_model, seq, chunk_size=64)
        assert chunked.shape == full.shape
        assert torch.allclose(chunked, full, atol=1e-4, rtol=1e-4)
