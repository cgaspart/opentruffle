"""LoRA target allowlist (spec §4.7.3): attention, Gated DeltaNet in/out, shared expert; nothing else."""

from __future__ import annotations

from typing import Any

import pytest
import torch

from conftest import build_tiny_model
from ot_dream.targets import (
    DEFAULT_TARGET_REGEX,
    TargetError,
    assert_coverage,
    check_pairs,
    group_of,
    is_frozen,
    resolve_for_model,
    resolve_targets,
)


@pytest.fixture(scope="module")
def model() -> Any:
    from transformers import AutoModelForCausalLM

    return AutoModelForCausalLM.from_config(build_tiny_model(64).config)


def test_resolves_attention_deltanet_and_shared_expert(model: Any) -> None:
    t = resolve_for_model(model, strict=True)
    # 1 full-attention layer x 4 + 3 DeltaNet layers x 3 (qkv, z, out; b/a omitted for Gufo)
    # + 4 layers x 3 shared-expert projections.
    assert t.groups == {"attention": 4, "deltanet": 9, "shared_expert": 12}
    assert "model.layers.3.self_attn.q_proj" in t.names
    assert "model.layers.0.linear_attn.in_proj_qkv" in t.names
    assert "model.layers.0.linear_attn.in_proj_b" not in t.names
    assert "model.layers.0.linear_attn.in_proj_a" not in t.names
    assert "model.layers.0.linear_attn.out_proj" in t.names
    assert "model.layers.2.mlp.shared_expert.down_proj" in t.names


def test_routed_experts_router_embeddings_and_head_stay_frozen(model: Any) -> None:
    names = set(resolve_for_model(model).names)
    for frozen in ("lm_head", "model.embed_tokens", "model.layers.0.mlp.gate", "model.layers.0.mlp.shared_expert_gate"):
        assert frozen not in names
    assert not any(".experts" in n for n in names)
    linear = {n for n, m in model.named_modules() if isinstance(m, torch.nn.Linear)}
    assert names <= linear


def test_deny_list_beats_an_override_regex(model: Any) -> None:
    t = resolve_for_model(model, [r".*"])
    assert not any(is_frozen(n) for n in t.names)
    assert "lm_head" not in t.names and "model.layers.0.mlp.shared_expert_gate" not in t.names


@pytest.mark.parametrize(
    "name",
    [
        "model.layers.0.mlp.experts.3.down_proj",
        "model.layers.0.mlp.experts",
        "model.language_model.ngram_embedding.shard_0",
        "model.layers.7.per_layer_input_gate",
        "model.embed_tokens",
        "lm_head",
        "mtp.layers.0.self_attn.q_proj",
        "model.visual.blocks.0.attn.qkv",
        "model.layers.0.mlp.gate",
    ],
)
def test_frozen_patterns(name: str) -> None:
    assert is_frozen(name)


def test_qwen3_next_fused_names_and_vl_prefixes_match() -> None:
    fake = [
        ("model.language_model.layers.0.linear_attn.in_proj_qkvz", torch.nn.Linear(2, 2)),
        ("model.language_model.layers.0.linear_attn.in_proj_ba", torch.nn.Linear(2, 2)),
        ("model.language_model.layers.3.self_attn.o_proj", torch.nn.Linear(2, 2)),
        ("model.language_model.layers.3.mlp.shared_expert.up_proj", torch.nn.Linear(2, 2)),
        ("model.visual.blocks.0.attn.proj", torch.nn.Linear(2, 2)),
        ("model.language_model.layers.3.self_attn.q_norm", torch.nn.LayerNorm(2)),
    ]
    t = resolve_targets(fake)
    assert len(t) == 4
    assert t.groups == {"deltanet": 2, "attention": 1, "shared_expert": 1}


def test_merged_projection_pairs_are_enforced(model: Any) -> None:
    names = [n for n, _ in model.named_modules()]
    only_qkv = resolve_targets(model.named_modules(), [r"linear_attn\.in_proj_qkv$"])
    with pytest.raises(TargetError, match="in pairs"):
        check_pairs(only_qkv, names)
    both = resolve_targets(model.named_modules(), [r"linear_attn\.in_proj_(qkv|z|a|b)$"])
    check_pairs(both, names)


def test_coverage_assertion_names_the_missing_group(model: Any) -> None:
    names = [n for n, _ in model.named_modules()]
    attn_only = resolve_targets(model.named_modules(), [DEFAULT_TARGET_REGEX[0]])
    with pytest.raises(TargetError, match="deltanet, shared_expert"):
        assert_coverage(attn_only, names)


def test_no_match_is_an_error(model: Any) -> None:
    with pytest.raises(TargetError, match="no LoRA target"):
        resolve_targets(model.named_modules(), [r"does_not_exist$"])


def test_group_of() -> None:
    assert group_of("a.self_attn.q_proj") == "attention"
    assert group_of("a.linear_attn.out_proj") == "deltanet"
    assert group_of("a.mlp.shared_expert.up_proj") == "shared_expert"
    assert group_of("a.mlp.experts.1.up_proj") is None
