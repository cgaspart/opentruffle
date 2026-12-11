"""NF4 quantisation of the frozen base (spec §4.7.3 "Model load", §2.6), on CPU with bitsandbytes.

The tiny Qwen3.5-MoE keeps its routed experts as fused 3D parameters, exactly like Qwen4, so these
tests exercise the real loader path: transformers' bitsandbytes quantizer plus the fused-experts hook.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import torch
from transformers.quantizers.quantizers_utils import should_convert_module

from ot_dream.memory_guard import checkpoint_breakdown
from ot_dream.modeling import attach_candidate, enable_checkpointing, load_base_model
from ot_dream.quant import (
    SKIP_PATTERNS,
    Nf4Experts,
    QuantizationError,
    assert_quantized,
    audit_quantization,
    checkpoint_param_quantized,
    is_skipped,
)
from ot_dream.targets import resolve_for_model

pytest.importorskip("bitsandbytes")


@pytest.mark.parametrize(
    ("name", "skipped"),
    [
        ("lm_head", True),
        ("model.embed_tokens", True),
        ("model.language_model.embed_tokens", True),
        ("model.layers.3.engram.proj", True),
        ("model.layers.3.engram", True),
        ("model.ngram_embeddings.0", True),
        ("model.layers.1.per_layer_input_gate", True),
        ("model.visual.blocks.0.attn.qkv", True),
        ("model.mtp.layers.0.mlp.gate_proj", True),
        ("model.layers.0.mlp.gate", True),
        ("model.layers.0.mlp.shared_expert_gate", True),
        # Unanchored substrings used to catch these too and leave them in bf16:
        ("model.layers.0.mlp.gate_proj", False),
        ("model.layers.0.mlp.shared_expert.gate_proj", False),
        ("model.layers.0.self_attn.q_proj", False),
        ("model.layers.0.linear_attn.in_proj_qkv", False),
        ("model.layers.0.mlp.experts", False),
        ("model.layers.0.mlp.gateway", False),
        ("model.lm_head_adapter.proj", False),
    ],
)
def test_skip_patterns_agree_with_transformers(name: str, skipped: bool) -> None:
    assert is_skipped(name) is skipped
    assert should_convert_module(name, SKIP_PATTERNS) is (not skipped)


def test_checkpoint_param_quantized() -> None:
    assert checkpoint_param_quantized("model.layers.0.self_attn.q_proj.weight", (16, 8))
    assert checkpoint_param_quantized("model.layers.0.mlp.experts.gate_up_proj", (4, 32, 8))
    assert not checkpoint_param_quantized("model.layers.0.mlp.experts.gate_up_proj", (32, 8))
    assert not checkpoint_param_quantized("model.layers.0.linear_attn.conv1d.weight", (128, 1, 4))
    assert not checkpoint_param_quantized("model.layers.0.input_layernorm.weight", (8,))
    assert not checkpoint_param_quantized("model.layers.0.mlp.gate.weight", (8, 64))
    assert not checkpoint_param_quantized("model.embed_tokens.weight", (64, 8))
    assert not checkpoint_param_quantized("model.layers.0.self_attn.q_proj.bias", (16,))


@pytest.fixture(scope="module")
def loaded(tiny_base: Path) -> dict[str, Any]:
    mp = pytest.MonkeyPatch()
    # On CPUs with AVX512-BF16 (some CI runners), bitsandbytes repacks NF4 weights at the first forward
    # and requires 32-row blocks, which the tiny model's layers are not. The trainer runs on the GPU.
    mp.setattr("bitsandbytes.nn.modules.has_avx512bf16", lambda: False)
    mp.setenv("OT_DREAM_DTYPE", "bf16")
    try:
        ref = load_base_model(str(tiny_base), torch.device("cpu"), quantize=False)
        nf4 = load_base_model(str(tiny_base), torch.device("cpu"), quantize=True)
    finally:
        mp.undo()
    return {"ref": ref, "nf4": nf4}


def _quantized_names(model: Any) -> set[str]:
    names = set()
    for mod_name, module in model.named_modules():
        for leaf, p in module.named_parameters(recurse=False):
            if type(p).__name__ == "Params4bit" or (isinstance(module, Nf4Experts) and leaf in module.quant_states):
                names.add(f"{mod_name}.{leaf}")
    return names


def test_nf4_load_quantises_linear_layers_and_fused_experts(loaded: dict[str, Any]) -> None:
    model = loaded["nf4"]
    layer = model.model.layers[0]
    experts = layer.mlp.experts
    assert isinstance(experts, Nf4Experts) and experts.quantized
    assert experts.gate_up_proj.dtype == torch.uint8 and experts.down_proj.dtype == torch.uint8
    assert type(layer.linear_attn.in_proj_qkv.weight).__name__ == "Params4bit"
    assert type(layer.mlp.shared_expert.up_proj.weight).__name__ == "Params4bit"
    # Routers, embeddings and the head stay bf16; nothing frozen escaped quantisation.
    assert layer.mlp.gate.weight.dtype == torch.bfloat16
    assert model.model.embed_tokens.weight.dtype == torch.bfloat16
    audit = audit_quantization(model)
    assert audit.unquantized == () and audit.quantized_bytes > 0
    assert assert_quantized(model) == audit


def test_nf4_forward_tracks_the_bf16_model(loaded: dict[str, Any]) -> None:
    ref, nf4 = loaded["ref"], loaded["nf4"]
    w = ref.model.layers[0].mlp.experts.gate_up_proj[3].float()
    deq = nf4.model.layers[0].mlp.experts.expert_weight("gate_up_proj", 3).float()
    assert deq.shape == w.shape
    assert (deq - w).abs().mean() < 0.15 * w.abs().mean()  # NF4 error, not a layout mix-up
    ids = torch.tensor([[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]])
    with torch.no_grad():
        a = ref(input_ids=ids).logits.float().flatten()
        b = nf4(input_ids=ids).logits.float().flatten()
    assert torch.nn.functional.cosine_similarity(a, b, dim=0) > 0.95


def test_memory_estimate_counts_what_the_loader_quantises(loaded: dict[str, Any], tiny_base: Path) -> None:
    ref_params = dict(loaded["ref"].named_parameters())
    quantized = _quantized_names(loaded["nf4"])
    assert quantized and quantized <= set(ref_params)
    assert checkpoint_breakdown(tiny_base).quantized_params == sum(ref_params[n].numel() for n in quantized)


def test_plain_bitsandbytes_config_is_caught_by_the_audit(tiny_base: Path) -> None:
    from transformers import AutoModelForCausalLM, BitsAndBytesConfig

    cfg = BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=torch.bfloat16,
        llm_int8_skip_modules=SKIP_PATTERNS,
    )
    model = AutoModelForCausalLM.from_pretrained(
        str(tiny_base), quantization_config=cfg, device_map={"": "cpu"}, dtype=torch.bfloat16
    )
    audit = audit_quantization(model)
    assert {n.rsplit(".", 1)[-1] for n, _ in audit.unquantized} == {"gate_up_proj", "down_proj"}
    with pytest.raises(QuantizationError, match=r"not quantised to NF4 .*mlp\.experts\.(gate_up|down)_proj"):
        assert_quantized(model)


def test_lora_trains_on_the_nf4_base_without_upcasting(tiny_base: Path) -> None:
    mp = pytest.MonkeyPatch()
    mp.setenv("OT_DREAM_DTYPE", "bf16")
    try:
        model = load_base_model(str(tiny_base), torch.device("cpu"), quantize=True)
    finally:
        mp.undo()
    before = {n: p.dtype for n, p in model.named_parameters() if p.is_floating_point()}
    model = enable_checkpointing(model, quantized=True)
    after = {n: p.dtype for n, p in model.named_parameters() if p.is_floating_point()}
    assert after == before and torch.float32 not in set(after.values())  # no fp32 copies of frozen weights
    targets = resolve_for_model(model)
    peft = attach_candidate(model, list(targets.names), r=4, alpha=8, dropout=0.0, init_adapter_dir=None)
    peft.train()
    ids = torch.tensor([[1, 2, 3, 4, 5, 6, 7, 8]])
    out = peft(input_ids=ids, labels=ids)
    assert torch.isfinite(out.loss)
    out.loss.backward()
    grads = [p.grad for n, p in peft.named_parameters() if "lora_B" in n]  # lora_B starts at 0: A gets none
    assert grads and all(g is not None for g in grads)
    assert any(g.abs().sum() > 0 for g in grads)
