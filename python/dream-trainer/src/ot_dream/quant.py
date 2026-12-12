"""NF4 quantisation of the frozen base, routed experts included (spec §4.7.3 "Model load", §2.6).

transformers' bitsandbytes integration only swaps ``nn.Linear``/``Conv1D`` modules for ``Linear4bit``.
Qwen3.5-MoE (and Qwen4, same layout) store the routed experts as *fused 3D parameters*
(``mlp.experts.gate_up_proj`` ``[E, 2I, H]`` and ``mlp.experts.down_proj`` ``[E, H, I]``), which hold
most of the 35B parameters; plain ``BitsAndBytesConfig`` leaves them in bf16 and the model no longer
fits the 96 GB budget. This module adds the missing piece:

* :class:`Nf4Experts` replaces each fused experts module on the meta model before the weights load.
  Its fused parameters are quantised to NF4 (double quant, one quant state per expert) *while the
  checkpoint streams in*: transformers loads synchronously when quantising on the fly, so at most one
  layer's experts exist in bf16 at a time. The forward pass dequantises only the experts the router
  picked.
* :class:`OtNf4Quantizer` is the bitsandbytes 4-bit quantizer plus that experts hook, registered with
  transformers under the ``ot_nf4`` method (:class:`OtNf4Config`).
* :func:`audit_quantization` runs after loading and fails if any frozen weight that should be NF4 is
  still 16-bit, so a layout transformers or this module does not understand fails loudly at load
  time instead of blowing the memory budget mid-night.
* :data:`SKIP_PATTERNS` / :func:`is_skipped` decide what stays bf16: the embeddings (incl. Qwen4's
  n-gram tables), the LM head, MoE routers, the vision tower and the MTP head. They are anchored
  regular expressions in the form transformers' ``should_convert_module`` expects, so nested module
  names match too.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any

import torch
from torch import nn

log = logging.getLogger("ot_dream.quant")

OT_NF4 = "ot_nf4"
NF4_BLOCKSIZE = 64

#: Modules kept in bf16 when quantising. Regexes matched against the full module name with
#: ``re.match`` (transformers' ``should_convert_module``), so each one is anchored at both ends.
SKIP_PATTERNS: list[str] = [
    r"(.*\.)?lm_head$",
    r"(.*\.)?embed_tokens$",
    # Qwen4 n-gram ("engram") embedding tables and per-layer embeddings, wherever they sit.
    r"(.*\.)?[^.]*(ngram|engram|per_layer|ple_)[^.]*(\..*)?$",
    # MoE routers.
    r"(.*\.)?mlp\.gate$",
    r"(.*\.)?shared_expert_gate$",
    # Vision tower and the multi-token-prediction head.
    r"(.*\.)?(visual|vision_tower|vision_model|mtp[^.]*)(\..*)?$",
]

#: Names of fused expert parameters, as ``[num_experts, out_features, in_features]``.
FUSED_GATE_UP = "gate_up_proj"
FUSED_DOWN = "down_proj"
FUSED_NAMES = (FUSED_GATE_UP, FUSED_DOWN)


class QuantizationError(RuntimeError):
    """The base model could not be quantised as the memory budget requires."""


def is_skipped(module_name: str, patterns: Iterable[str] = SKIP_PATTERNS) -> bool:
    """True when ``module_name`` stays unquantised (same rule as transformers' ``should_convert_module``)."""
    return any(
        re.match(f"{p}\\.", module_name) or re.match(p, module_name) or module_name.endswith(p) for p in patterns
    )


def is_fused_experts(module: nn.Module) -> bool:
    """A Qwen-style fused experts module: 3D ``gate_up_proj`` and ``down_proj`` parameters."""
    params = dict(module.named_parameters(recurse=False))
    return all(name in params and params[name].dim() == 3 for name in FUSED_NAMES)


def checkpoint_param_quantized(name: str, shape: tuple[int, ...]) -> bool:
    """Whether a checkpoint tensor becomes NF4 under :class:`OtNf4Quantizer` (for the memory estimate).

    Linear weights (2D ``*.weight``) and fused expert tensors (3D ``*.gate_up_proj``/``*.down_proj``, or
    per-expert 2D weights that transformers fuses on load) are quantised unless their module matches
    :data:`SKIP_PATTERNS`. Conv weights (3D ``*.weight``), norms, biases and other 1D tensors are not.
    """
    module, _, leaf = name.rpartition(".")
    if leaf == "weight":
        return len(shape) == 2 and not is_skipped(module)
    if leaf in FUSED_NAMES:
        return len(shape) == 3 and not is_skipped(module)
    return False


# ---------------------------------------------------------------------------
# Fused experts in NF4
# ---------------------------------------------------------------------------


def _bnb_functional() -> Any:
    try:
        import bitsandbytes.functional as bnb_f
    except ImportError as e:  # pragma: no cover - bitsandbytes is in the image and the dev group
        raise QuantizationError("NF4 quantisation needs bitsandbytes") from e
    return bnb_f


class Nf4Experts(nn.Module):
    """Drop-in replacement for a fused experts module whose weights are stored NF4, one quant state per expert.

    Before loading it holds meta placeholders with the original shapes (so the checkpoint keys and the
    loader's bookkeeping are unchanged); :meth:`quantize_` turns each loaded ``[E, out, in]`` tensor into
    a ``uint8`` parameter ``[E, out*in/2]`` plus the per-expert quant states.
    """

    def __init__(
        self,
        num_experts: int,
        act_fn: nn.Module,
        shapes: dict[str, tuple[int, int, int]],
        compute_dtype: torch.dtype,
        *,
        quant_type: str = "nf4",
        double_quant: bool = True,
        blocksize: int = NF4_BLOCKSIZE,
    ) -> None:
        super().__init__()
        self.num_experts = num_experts
        self.act_fn = act_fn
        self.shapes = dict(shapes)
        self.compute_dtype = compute_dtype
        self.quant_type = quant_type
        self.double_quant = double_quant
        self.blocksize = blocksize
        self.quant_states: dict[str, list[Any]] = {}
        for name, shape in self.shapes.items():
            self.register_parameter(
                name, nn.Parameter(torch.empty(shape, dtype=compute_dtype, device="meta"), requires_grad=False)
            )

    @classmethod
    def from_module(cls, module: nn.Module, compute_dtype: torch.dtype, **kw: Any) -> Nf4Experts:
        if getattr(module, "is_transposed", False) or getattr(module, "has_bias", False):
            raise QuantizationError(f"{type(module).__name__}: transposed or biased fused experts are not supported")
        if not getattr(module, "has_gate", True):
            raise QuantizationError(f"{type(module).__name__}: fused experts without a gate are not supported")
        act_fn = getattr(module, "act_fn", None)
        if act_fn is None:
            raise QuantizationError(f"{type(module).__name__}: fused experts module has no act_fn")
        params = dict(module.named_parameters(recurse=False))
        shapes = {name: tuple(params[name].shape) for name in FUSED_NAMES}
        num_experts = int(shapes[FUSED_GATE_UP][0])
        if shapes[FUSED_DOWN][0] != num_experts or shapes[FUSED_GATE_UP][1] != 2 * shapes[FUSED_DOWN][2]:
            raise QuantizationError(f"{type(module).__name__}: unexpected fused expert shapes {shapes}")
        return cls(num_experts, act_fn, shapes, compute_dtype, **kw)  # type: ignore[arg-type]

    @property
    def quantized(self) -> bool:
        return all(name in self.quant_states for name in self.shapes)

    def extra_repr(self) -> str:
        return f"num_experts={self.num_experts}, quant_type={self.quant_type}, shapes={self.shapes}"

    def quantize_(self, name: str, weight: torch.Tensor) -> nn.Parameter:
        """Quantise the loaded ``[E, out, in]`` tensor ``name``; returns the packed parameter to install."""
        if name not in self.shapes:
            raise QuantizationError(f"unknown fused expert parameter {name!r}")
        if tuple(weight.shape) != self.shapes[name]:
            raise QuantizationError(f"{name}: loaded shape {tuple(weight.shape)} != expected {self.shapes[name]}")
        bnb_f = _bnb_functional()
        packed: list[torch.Tensor] = []
        states: list[Any] = []
        with torch.no_grad():
            for e in range(weight.shape[0]):
                q, state = bnb_f.quantize_4bit(
                    weight[e].to(self.compute_dtype).contiguous(),
                    blocksize=self.blocksize,
                    compress_statistics=self.double_quant,
                    quant_type=self.quant_type,
                )
                packed.append(q.reshape(-1))
                states.append(state)
        self.quant_states[name] = states
        return nn.Parameter(torch.stack(packed), requires_grad=False)

    def expert_weight(self, name: str, expert: int) -> torch.Tensor:
        """Dequantised ``[out, in]`` weight of one expert, in the compute dtype."""
        states = self.quant_states.get(name)
        if states is None:
            raise QuantizationError(f"{name} was never quantised (the checkpoint did not provide it)")
        packed = getattr(self, name)[expert]
        with torch.no_grad():
            w = _bnb_functional().dequantize_4bit(packed.reshape(-1, 1), states[expert])
        return w.to(self.compute_dtype)

    def forward(
        self, hidden_states: torch.Tensor, top_k_index: torch.Tensor, top_k_weights: torch.Tensor
    ) -> torch.Tensor:
        final = torch.zeros_like(hidden_states)
        with torch.no_grad():
            expert_mask = torch.nn.functional.one_hot(top_k_index, num_classes=self.num_experts + 1).permute(2, 1, 0)
            expert_hit = torch.greater(expert_mask.sum(dim=(-1, -2)), 0).nonzero()
        for hit in expert_hit:
            e = int(hit[0])
            if e == self.num_experts:
                continue
            top_k_pos, token_idx = torch.where(expert_mask[e])
            x = hidden_states[token_idx].to(self.compute_dtype)
            gate, up = nn.functional.linear(x, self.expert_weight(FUSED_GATE_UP, e)).chunk(2, dim=-1)
            h = nn.functional.linear(self.act_fn(gate) * up, self.expert_weight(FUSED_DOWN, e))
            h = h * top_k_weights[token_idx, top_k_pos, None]
            final.index_add_(0, token_idx, h.to(final.dtype))
        return final


def replace_fused_experts(
    model: nn.Module, compute_dtype: torch.dtype, skip: Iterable[str] = SKIP_PATTERNS, **kw: Any
) -> list[str]:
    """Swap every fused experts module (outside ``skip``) for :class:`Nf4Experts`; returns their names."""
    patterns = list(skip)
    replaced: list[str] = []
    for name, module in list(model.named_modules()):
        if not name or isinstance(module, Nf4Experts) or not is_fused_experts(module) or is_skipped(name, patterns):
            continue
        model.set_submodule(name, Nf4Experts.from_module(module, compute_dtype, **kw))
        replaced.append(name)
    return replaced


# ---------------------------------------------------------------------------
# transformers quantizer
# ---------------------------------------------------------------------------

_classes: tuple[type, type] | None = None


def register() -> tuple[type, type]:
    """Register the ``ot_nf4`` config and quantizer with transformers (idempotent); returns both classes."""
    global _classes
    if _classes is not None:
        return _classes
    from transformers.integrations.bitsandbytes import Bnb4bitQuantize
    from transformers.quantizers.auto import AUTO_QUANTIZATION_CONFIG_MAPPING, AUTO_QUANTIZER_MAPPING
    from transformers.quantizers.quantizer_bnb_4bit import Bnb4BitHfQuantizer
    from transformers.quantizers.quantizers_utils import get_module_from_name
    from transformers.utils.quantization_config import BitsAndBytesConfig

    class OtNf4Config(BitsAndBytesConfig):
        """``BitsAndBytesConfig`` (NF4) routed to ``OtNf4Quantizer``."""

        def __init__(self, **kwargs: Any) -> None:
            super().__init__(**kwargs)
            self.quant_method = OT_NF4

    class OtNf4Quantize:
        """Per-parameter quantisation op: fused experts here, everything else through bitsandbytes."""

        def __init__(self, hf_quantizer: Any) -> None:
            self.hf_quantizer = hf_quantizer
            self._linear = Bnb4bitQuantize(hf_quantizer)

        def convert(
            self,
            input_dict: dict[str, Any],
            full_layer_name: str | None = None,
            model: nn.Module | None = None,
            **kwargs: Any,
        ) -> dict[str, Any]:
            assert full_layer_name is not None and model is not None
            module, leaf = get_module_from_name(model, full_layer_name)
            if isinstance(module, Nf4Experts):
                value = next(iter(input_dict.values()))
                if isinstance(value, list):
                    value = value[0]
                return {full_layer_name: module.quantize_(leaf, value)}
            return self._linear.convert(input_dict, full_layer_name=full_layer_name, model=model, **kwargs)

    class OtNf4Quantizer(Bnb4BitHfQuantizer):
        """bitsandbytes NF4 for linear layers plus :class:`Nf4Experts` for fused routed experts."""

        def _process_model_before_weight_loading(self, model: Any, device_map: Any, **kwargs: Any) -> None:
            super()._process_model_before_weight_loading(model, device_map, **kwargs)
            compute = self.quantization_config.bnb_4bit_compute_dtype or torch.bfloat16
            self.fused_experts = replace_fused_experts(
                model,
                compute,
                self.modules_to_not_convert,
                quant_type=self.quantization_config.bnb_4bit_quant_type,
                double_quant=self.quantization_config.bnb_4bit_use_double_quant,
            )
            log.info("NF4: %d fused experts modules will be quantised on load", len(self.fused_experts))

        def param_needs_quantization(self, model: Any, param_name: str, **kwargs: Any) -> bool:
            module, leaf = get_module_from_name(model, param_name)
            if isinstance(module, Nf4Experts):
                return leaf in module.shapes
            return super().param_needs_quantization(model, param_name, **kwargs)

        def param_element_size(self, model: Any, param_name: str, param: torch.Tensor) -> float:
            module, leaf = get_module_from_name(model, param_name)
            if isinstance(module, Nf4Experts) and leaf in module.shapes:
                return 0.5
            return super().param_element_size(model, param_name, param)

        def get_quantize_ops(self) -> Any:
            return OtNf4Quantize(self)

    AUTO_QUANTIZATION_CONFIG_MAPPING.setdefault(OT_NF4, OtNf4Config)
    AUTO_QUANTIZER_MAPPING.setdefault(OT_NF4, OtNf4Quantizer)
    _classes = (AUTO_QUANTIZATION_CONFIG_MAPPING[OT_NF4], AUTO_QUANTIZER_MAPPING[OT_NF4])
    return _classes


def nf4_config(
    compute_dtype: torch.dtype = torch.bfloat16,
    skip: Iterable[str] = SKIP_PATTERNS,
    *,
    cpu_offload: bool = False,
) -> Any:
    """The quantisation config for ``from_pretrained``: NF4, double quant, ``compute_dtype`` compute."""
    config_cls, _ = register()
    return config_cls(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=compute_dtype,
        llm_int8_skip_modules=list(skip),
        llm_int8_enable_fp32_cpu_offload=cpu_offload,
    )


# ---------------------------------------------------------------------------
# Post-load audit
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class QuantAudit:
    quantized_bytes: int
    kept_bytes: int
    #: Frozen 16/32-bit weights that should have been NF4: ``(parameter name, bytes)``, largest first.
    unquantized: tuple[tuple[str, int], ...]

    @property
    def unquantized_bytes(self) -> int:
        return sum(b for _, b in self.unquantized)


def _is_4bit(param: torch.Tensor) -> bool:
    return type(param).__name__ == "Params4bit"


def audit_quantization(model: nn.Module, skip: Iterable[str] = SKIP_PATTERNS) -> QuantAudit:
    """Account NF4 vs kept bytes and list frozen weights that escaped quantisation."""
    patterns = list(skip)
    quantized = kept = 0
    missed: list[tuple[str, int]] = []
    for mod_name, module in model.named_modules():
        for leaf, p in module.named_parameters(recurse=False):
            size = p.numel() * p.element_size()
            full = f"{mod_name}.{leaf}" if mod_name else leaf
            if _is_4bit(p) or (isinstance(module, Nf4Experts) and leaf in module.quant_states):
                quantized += size
                continue
            kept += size
            if "lora_" in full or not p.is_floating_point() or p.dim() < 2:
                continue
            if isinstance(module, (nn.Embedding, nn.Conv1d, nn.Conv2d, nn.Conv3d)) or is_skipped(mod_name, patterns):
                continue
            missed.append((full, size))
    missed.sort(key=lambda kv: -kv[1])
    return QuantAudit(quantized, kept, tuple(missed))


def assert_quantized(model: nn.Module, skip: Iterable[str] = SKIP_PATTERNS) -> QuantAudit:
    """Fail when any frozen weight outside :data:`SKIP_PATTERNS` is still 16-bit after an NF4 load."""
    audit = audit_quantization(model, skip)
    if audit.unquantized:
        top = ", ".join(f"{n} ({b / 2**20:.1f} MiB)" for n, b in audit.unquantized[:5])
        raise QuantizationError(
            f"{len(audit.unquantized)} frozen weights ({audit.unquantized_bytes / 2**30:.2f} GiB) were not "
            f"quantised to NF4 and would blow the memory budget: {top}"
        )
    log.info(
        "NF4 audit: %.2f GiB quantised, %.2f GiB kept in 16-bit",
        audit.quantized_bytes / 2**30,
        audit.kept_bytes / 2**30,
    )
    return audit
