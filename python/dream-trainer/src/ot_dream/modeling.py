"""Model, tokenizer and adapter plumbing shared by the teacher pass, training, evals and the doctor.

Spec §4.7.3 "Model load": the base model is loaded in bf16 with linear layers *and the fused routed
experts* quantised to NF4 (double quant, bf16 compute; see :mod:`ot_dream.quant`), eager attention and
gradient checkpointing. NF4 needs bitsandbytes (ROCm in the trainer image); by default it is used on a
GPU only, and CPU runs (tests, dev machines) load unquantised.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import torch

from .data import TokenSeq
from .quant import SKIP_PATTERNS

log = logging.getLogger("ot_dream.model")

CANDIDATE = "default"  # PEFT saves the "default" adapter at the top level of save_pretrained()
TEACHER = "teacher"
BEST = "best"

#: Modules kept in bf16 when quantising: embeddings (incl. Qwen4 n-gram tables), the LM head, MoE
#: routers, the vision tower and the MTP head (anchored regexes, see :data:`ot_dream.quant.SKIP_PATTERNS`).
QUANT_SKIP_MODULES = SKIP_PATTERNS


class UnsupportedArchitectureError(RuntimeError):
    """The base model's architecture cannot be loaded by the pinned transformers."""


def select_device() -> torch.device:
    forced = os.environ.get("OT_DREAM_DEVICE")
    if forced:
        return torch.device(forced)
    return torch.device("cuda" if torch.cuda.is_available() else "cpu")


def select_dtype(device: torch.device) -> torch.dtype:
    forced = os.environ.get("OT_DREAM_DTYPE")
    if forced:
        return {"bf16": torch.bfloat16, "bfloat16": torch.bfloat16, "fp32": torch.float32, "float32": torch.float32}[
            forced
        ]
    return torch.bfloat16 if device.type == "cuda" else torch.float32


def quantization_wanted(device: torch.device) -> bool:
    mode = os.environ.get("OT_DREAM_QUANTIZE", "auto").lower()
    if mode in ("0", "false", "no", "off"):
        return False
    have_bnb = True
    try:
        import bitsandbytes  # noqa: F401
    except ImportError:
        have_bnb = False
    if mode in ("1", "true", "yes", "on"):
        if not have_bnb:
            raise RuntimeError("OT_DREAM_QUANTIZE=1 needs bitsandbytes")
        return True
    return have_bnb and device.type == "cuda"


def _trust_mode() -> str:
    mode = os.environ.get("OT_DREAM_TRUST_REMOTE_CODE", "auto").strip().lower()
    if mode in ("1", "true", "yes", "on"):
        return "always"
    if mode in ("0", "false", "no", "off"):
        return "never"
    return "auto"


def _auto_map_files(auto_map: dict[str, Any]) -> set[str]:
    files: set[str] = set()
    for ref in auto_map.values():
        for r in ref if isinstance(ref, list) else [ref]:
            if not isinstance(r, str) or not r:
                continue
            module = r.split("--", 1)[-1].rsplit(".", 1)[0]
            files.add(module.replace(".", "/") + ".py")
    return files


def resolve_trust_remote_code(base_dir: str | Path) -> bool:
    """Whether loading ``base_dir`` needs (and may use) the modeling code shipped next to its weights.

    Architectures known to the pinned transformers (Qwen4 included) load without remote code. A newer
    one loads only when its ``config.json`` has an ``auto_map`` whose modules exist in
    ``base_dir`` and ``OT_DREAM_TRUST_REMOTE_CODE`` is ``auto`` (the default) or ``1``; nothing is fetched
    from the Hub (the image sets ``HF_HUB_OFFLINE=1``). Anything else raises
    :class:`UnsupportedArchitectureError` with an explanation instead of a raw ``from_pretrained`` traceback.
    """
    import transformers
    from transformers.models.auto.configuration_auto import CONFIG_MAPPING

    mode = _trust_mode()
    cfg_path = Path(base_dir) / "config.json"
    try:
        cfg = json.loads(cfg_path.read_text())
    except (OSError, ValueError) as e:
        raise UnsupportedArchitectureError(f"{cfg_path}: cannot read the base model config: {e}") from e
    model_type = cfg.get("model_type")
    if model_type in CONFIG_MAPPING:
        return mode == "always"
    auto_map = cfg.get("auto_map") or {}
    files = _auto_map_files(auto_map) if isinstance(auto_map, dict) else set()
    missing = sorted(f for f in files if not (Path(base_dir) / f).is_file())
    if not files or missing:
        what = f"its modeling code ({', '.join(missing)}) is missing" if missing else "it ships no modeling code"
        raise UnsupportedArchitectureError(
            f"unsupported architecture: model_type {model_type!r} is not in transformers "
            f"{transformers.__version__} and {what} in {base_dir} (config.json auto_map)"
        )
    if mode == "never":
        raise UnsupportedArchitectureError(
            f"unsupported architecture: model_type {model_type!r} needs the modeling code shipped in {base_dir}; "
            "set OT_DREAM_TRUST_REMOTE_CODE=auto or 1 to allow it"
        )
    log.info("model_type %s is not built into transformers; using the modeling code in %s", model_type, base_dir)
    return True


def tokenizer_dir(base_dir: str | Path) -> Path:
    """Where the fast tokenizer and chat template are: Qwen4 ships them in ``tokenizer-compat/``, and only
    remote code (tiktoken) next to the weights."""
    base = Path(base_dir)
    compat = base / "tokenizer-compat"
    return compat if not (base / "tokenizer.json").is_file() and compat.is_dir() else base


def load_tokenizer(base_dir: str | Path) -> Any:
    from transformers import AutoTokenizer

    trust = resolve_trust_remote_code(base_dir)
    tok = AutoTokenizer.from_pretrained(str(tokenizer_dir(base_dir)), trust_remote_code=trust)
    if not getattr(tok, "is_fast", False):
        raise RuntimeError(f"{base_dir}: a fast tokenizer (tokenizer.json) is required")
    if not getattr(tok, "chat_template", None):
        raise RuntimeError(f"{base_dir}: the tokenizer has no chat template")
    return tok


def load_base_model(base_dir: str | Path, device: torch.device, quantize: bool) -> Any:
    """Load the frozen base; with ``quantize`` every linear layer and the fused routed experts are NF4."""
    from transformers import AutoModelForCausalLM

    dtype = select_dtype(device)
    kwargs: dict[str, Any] = {"dtype": dtype, "attn_implementation": "eager"}
    if resolve_trust_remote_code(base_dir):
        kwargs["trust_remote_code"] = True
    if quantize:
        from .quant import nf4_config

        kwargs["quantization_config"] = nf4_config(torch.bfloat16 if dtype == torch.float32 else dtype)
        kwargs["device_map"] = {"": (device.index or 0) if device.type == "cuda" else str(device)}
    model = AutoModelForCausalLM.from_pretrained(str(base_dir), **kwargs)
    if quantize:
        from .quant import assert_quantized

        assert_quantized(model)
    else:
        model.to(device)
    model.config.use_cache = False
    for p in model.parameters():
        p.requires_grad_(False)
    return model


def build_meta_model(base_dir: str | Path) -> Any:
    """The model skeleton on the meta device: module names and shapes, no weights and no memory."""
    from transformers import AutoConfig, AutoModelForCausalLM

    trust = resolve_trust_remote_code(base_dir)
    config = AutoConfig.from_pretrained(str(base_dir), trust_remote_code=trust)
    with torch.device("meta"):
        return AutoModelForCausalLM.from_config(config, trust_remote_code=trust)


def enable_checkpointing(model: Any, quantized: bool) -> Any:
    """Non-reentrant gradient checkpointing, with input grads enabled for the LoRA path.

    ``peft.prepare_model_for_kbit_training`` is deliberately not used: it casts every parameter that
    is not 4-bit (embeddings, LM head, Qwen4's n-gram tables, norms) to fp32, which roughly doubles the
    bf16 share of the resident model on unified memory. Frozen weights keep their load dtype in both
    the quantised and the unquantised case.
    """
    del quantized
    model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    model.enable_input_require_grads()
    return model


def model_device(model: Any) -> torch.device:
    return next(p.device for p in model.parameters())


def span_logits(model: Any, seq: TokenSeq) -> torch.Tensor:
    """``[span_len, V]`` logits at the positions that predict the scored tokens."""
    device = model_device(model)
    ids = torch.tensor([seq.input_ids], dtype=torch.long, device=device)
    out = model(input_ids=ids, logits_to_keep=seq.span_len + 1, use_cache=False)
    logits = out.logits[0, :-1]
    if logits.shape[0] != seq.span_len:
        raise RuntimeError(f"model returned {logits.shape[0]} positions for a span of {seq.span_len}")
    return logits


@torch.no_grad()
def span_token_logprobs(model: Any, seq: TokenSeq) -> torch.Tensor:
    """Log-probabilities of the scored tokens, ``[span_len]`` float32 on CPU."""
    logits = span_logits(model, seq).float()
    targets = torch.tensor(seq.scored_ids, dtype=torch.long, device=logits.device)
    lp = torch.log_softmax(logits, dim=-1).gather(-1, targets.unsqueeze(-1)).squeeze(-1)
    return lp.cpu()


@contextmanager
def active_adapter(model: Any, name: str | None) -> Iterator[None]:
    """Run with only adapter ``name`` enabled, or the bare base model when ``name`` is None."""
    if name is None:
        with model.disable_adapter():
            yield
        return
    previous = model.active_adapter
    model.set_adapter(name)
    try:
        yield
    finally:
        model.set_adapter(previous)
        # PEFT's set_adapter marks the active adapter trainable; keep only the candidate trainable.
        for pname, p in model.named_parameters():
            if f".{CANDIDATE}." not in pname and ("lora_" in pname):
                p.requires_grad_(False)


def trainable_parameters(model: Any) -> list[torch.nn.Parameter]:
    return [p for n, p in model.named_parameters() if p.requires_grad and f".{CANDIDATE}." in n]


def attach_candidate(
    model: Any,
    target_names: list[str],
    r: int,
    alpha: int,
    dropout: float,
    init_adapter_dir: str | None,
) -> Any:
    """Wrap ``model`` with the trainable candidate adapter (fresh, or initialised from the active one)."""
    from peft import LoraConfig, PeftModel, get_peft_model

    if init_adapter_dir:
        peft_model = PeftModel.from_pretrained(model, init_adapter_dir, adapter_name=CANDIDATE, is_trainable=True)
        cfg = peft_model.peft_config[CANDIDATE]
        if cfg.r != r or cfg.lora_alpha != alpha:
            log.warning(
                "init adapter has r=%s alpha=%s; keeping them over the configured r=%s alpha=%s",
                cfg.r,
                cfg.lora_alpha,
                r,
                alpha,
            )
        return peft_model
    config = LoraConfig(
        r=r,
        lora_alpha=alpha,
        lora_dropout=dropout,
        target_modules=list(target_names),
        bias="none",
        task_type="CAUSAL_LM",
    )
    return get_peft_model(model, config)


def load_frozen_adapter(model: Any, adapter_dir: str, name: str) -> None:
    model.load_adapter(adapter_dir, adapter_name=name, is_trainable=False)
    for pname, p in model.named_parameters():
        if f".{name}." in pname:
            p.requires_grad_(False)


def save_candidate(model: Any, out_dir: Path, base_model_dir: str) -> None:
    """Write ``adapter_model.safetensors`` + ``adapter_config.json`` for the candidate adapter."""
    out_dir.mkdir(parents=True, exist_ok=True)
    cfg = model.peft_config[CANDIDATE]
    cfg.base_model_name_or_path = str(base_model_dir)
    cfg.inference_mode = True
    try:
        model.save_pretrained(str(out_dir), selected_adapters=[CANDIDATE], safe_serialization=True)
    finally:
        cfg.inference_mode = False
    readme = out_dir / "README.md"
    if readme.exists():
        readme.unlink()
