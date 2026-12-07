"""Model, tokenizer and adapter plumbing shared by the teacher pass, training, evals and the doctor.

Spec §4.7.3 "Model load": the base model is loaded in bf16 with linear layers quantised to NF4
(double quant, bf16 compute), eager attention and gradient checkpointing. NF4 needs bitsandbytes on
a GPU (ROCm in the trainer image); on CPU (tests, dev machines) the model loads unquantised.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import torch

from .data import TokenSeq

log = logging.getLogger("ot_dream.model")

CANDIDATE = "default"  # PEFT saves the "default" adapter at the top level of save_pretrained()
TEACHER = "teacher"
BEST = "best"

#: Modules kept in bf16 when quantising: embeddings (incl. Qwen4 n-gram tables), the LM head, MoE
#: routers and the vision tower.
QUANT_SKIP_MODULES = [
    "lm_head",
    "embed_tokens",
    "ngram",
    "engram",
    "per_layer",
    "mlp.gate",
    "shared_expert_gate",
    "visual",
    "mtp",
]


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
        if not have_bnb or device.type != "cuda":
            raise RuntimeError("OT_DREAM_QUANTIZE=1 needs bitsandbytes and a GPU")
        return True
    return have_bnb and device.type == "cuda"


def load_tokenizer(base_dir: str | Path) -> Any:
    from transformers import AutoTokenizer

    tok = AutoTokenizer.from_pretrained(str(base_dir))
    if not getattr(tok, "is_fast", False):
        raise RuntimeError(f"{base_dir}: a fast tokenizer (tokenizer.json) is required")
    if not getattr(tok, "chat_template", None):
        raise RuntimeError(f"{base_dir}: the tokenizer has no chat template")
    return tok


def load_base_model(base_dir: str | Path, device: torch.device, quantize: bool) -> Any:
    from transformers import AutoModelForCausalLM

    dtype = select_dtype(device)
    kwargs: dict[str, Any] = {"dtype": dtype, "attn_implementation": "eager"}
    if os.environ.get("OT_DREAM_TRUST_REMOTE_CODE") == "1":
        kwargs["trust_remote_code"] = True
    if quantize:
        from transformers import BitsAndBytesConfig

        kwargs["quantization_config"] = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_use_double_quant=True,
            bnb_4bit_compute_dtype=torch.bfloat16,
            llm_int8_skip_modules=QUANT_SKIP_MODULES,
        )
        kwargs["device_map"] = {"": device.index or 0}
    model = AutoModelForCausalLM.from_pretrained(str(base_dir), **kwargs)
    if not quantize:
        model.to(device)
    model.config.use_cache = False
    for p in model.parameters():
        p.requires_grad_(False)
    return model


def enable_checkpointing(model: Any, quantized: bool) -> Any:
    if quantized:
        from peft import prepare_model_for_kbit_training

        return prepare_model_for_kbit_training(
            model, use_gradient_checkpointing=True, gradient_checkpointing_kwargs={"use_reentrant": False}
        )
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
