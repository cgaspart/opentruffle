"""LoRA target resolution (spec §4.7.3 "LoRA").

Targets come from a regex allowlist matched against ``named_modules()`` at start: attention q/k/v/o,
the Gated DeltaNet input/output projections and the shared-expert MLP. Routed experts, the engram
(n-gram / per-layer) embeddings, token embeddings, the LM head, MTP and the vision tower are frozen;
the deny list wins over any allowlist, including a ``lora.target_regex`` override from the config.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

#: Default allowlist (matched with ``re.search`` on the full module name).
DEFAULT_TARGET_REGEX: tuple[str, ...] = (
    # Full (gated) attention.
    r"(^|\.)self_attn\.(q_proj|k_proj|v_proj|o_proj)$",
    # Gated DeltaNet linear attention. Qwen3.5/Qwen4 split the input projection into qkv, z, b and a;
    # in_proj_b/in_proj_a (merged as ssm_beta_alpha) are omitted from the default allowlist because
    # Gufo's Qwen4 LoRA loader declares sites for attn_qkv_gate + ssm_out but not ssm_beta_alpha,
    # keeping Dream adapters portable across llama.cpp and Gufo (220 pairs on Qwen4-35B-A3B).
    # Qwen3-Next fuses them as qkvz and ba.
    r"(^|\.)linear_attn\.(in_proj_qkv|in_proj_z|in_proj_qkvz|in_proj_ba|out_proj)$",
    # Shared expert MLP.
    r"(^|\.)mlp\.shared_experts?\.(gate_proj|up_proj|down_proj)$",
)

#: Never trained, whatever the allowlist says.
FROZEN_REGEX: tuple[str, ...] = (
    r"(^|\.)experts\.",  # routed experts (per-expert modules)
    r"(^|\.)experts$",  # routed experts (fused 3D parameters)
    r"ngram|engram|per_layer|ple_",  # Qwen4 n-gram "engram" embeddings
    r"embed",  # token embeddings
    r"(^|\.)lm_head$",
    r"(^|\.)mtp(\.|$)",  # multi-token-prediction head
    r"(^|\.)(visual|vision_tower|vision_model)(\.|$)",
    r"(^|\.)mlp\.gate$",  # MoE router
    r"shared_expert_gate$",
)

#: Projections the llama.cpp Qwen3.5/Qwen4 GGUF stores as one merged matmul. An adapter must target
#: both halves or neither (see patches/0001-lora-merged-shared-input.patch).
PAIRED_SUFFIXES: tuple[tuple[str, str], ...] = (
    ("linear_attn.in_proj_qkv", "linear_attn.in_proj_z"),
    ("linear_attn.in_proj_b", "linear_attn.in_proj_a"),
)

GROUPS: dict[str, re.Pattern[str]] = {
    "attention": re.compile(r"(^|\.)self_attn\."),
    "deltanet": re.compile(r"(^|\.)linear_attn\."),
    "shared_expert": re.compile(r"(^|\.)mlp\.shared_experts?\."),
}

_LINEAR_CLASSES = {"Linear", "Linear4bit", "Linear8bitLt", "QuantLinear"}


class TargetError(RuntimeError):
    """The LoRA target set is empty, touches a frozen module or breaks a merged pair."""


@dataclass(frozen=True)
class TargetSet:
    names: tuple[str, ...]
    groups: dict[str, int] = field(default_factory=dict)

    def __len__(self) -> int:
        return len(self.names)


def _is_linear(module: Any) -> bool:
    return type(module).__name__ in _LINEAR_CLASSES and hasattr(module, "weight")


def is_frozen(name: str) -> bool:
    return any(re.search(p, name) for p in FROZEN_REGEX)


def group_of(name: str) -> str | None:
    for g, pat in GROUPS.items():
        if pat.search(name):
            return g
    return None


def resolve_targets(
    named_modules: Iterable[tuple[str, Any]],
    patterns: Sequence[str] | None = None,
) -> TargetSet:
    """Resolve LoRA target module names from ``model.named_modules()``."""
    pats = [re.compile(p) for p in (patterns or DEFAULT_TARGET_REGEX)]
    names: list[str] = []
    for name, module in named_modules:
        if not name or not _is_linear(module):
            continue
        if not any(p.search(name) for p in pats):
            continue
        if is_frozen(name):
            continue
        names.append(name)
    if not names:
        raise TargetError(f"no LoRA target modules matched {[p.pattern for p in pats]}")
    groups: dict[str, int] = {}
    for n in names:
        g = group_of(n) or "other"
        groups[g] = groups.get(g, 0) + 1
    return TargetSet(tuple(sorted(names)), groups)


def check_pairs(targets: TargetSet, all_module_names: Iterable[str]) -> None:
    """Both halves of a merged llama.cpp projection must be targeted together."""
    existing = set(all_module_names)
    chosen = set(targets.names)
    broken: list[str] = []
    for a, b in PAIRED_SUFFIXES:
        for n in chosen:
            for x, y in ((a, b), (b, a)):
                if n.endswith(x):
                    partner = n[: -len(x)] + y
                    if partner in existing and partner not in chosen:
                        broken.append(f"{n} without {partner}")
    if broken:
        raise TargetError("merged GGUF projections must be targeted in pairs: " + "; ".join(sorted(broken)))


def assert_coverage(targets: TargetSet, all_module_names: Iterable[str]) -> None:
    """Smoke-test assertion: every target group present in the model is covered by the targets."""
    present = {g for n in all_module_names if (g := group_of(n)) is not None}
    missing = sorted(g for g in present if targets.groups.get(g, 0) == 0)
    if missing:
        raise TargetError(f"LoRA targets miss module groups present in the model: {', '.join(missing)}")
    frozen = [n for n in targets.names if is_frozen(n)]
    if frozen:
        raise TargetError(f"frozen modules in the target set: {frozen[:5]}")


def resolve_for_model(model: Any, patterns: Sequence[str] | None = None, strict: bool = False) -> TargetSet:
    modules = list(model.named_modules())
    targets = resolve_targets(modules, patterns)
    all_names = [n for n, _ in modules]
    check_pairs(targets, all_names)
    if strict:
        assert_coverage(targets, all_names)
    return targets
