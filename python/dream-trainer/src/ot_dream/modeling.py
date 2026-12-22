"""Model, tokenizer and adapter plumbing shared by the teacher pass, training, evals and the doctor.

Spec §4.7.3 "Model load": the base model is loaded in bf16 with linear layers *and the fused routed
experts* quantised to NF4 (double quant, bf16 compute; see :mod:`ot_dream.quant`), eager attention and
gradient checkpointing. NF4 needs bitsandbytes (ROCm in the trainer image); by default it is used on a
GPU only, and CPU runs (tests, dev machines) load unquantised.
"""

from __future__ import annotations

import inspect
import json
import logging
import os
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import torch

from .data import TokenSeq
from .memory_guard import GPU_CACHE_FLUSH_SLACK_BYTES, release_gpu_cache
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
    return compat if not (base / "tokenizer.json").is_file() and (compat / "tokenizer.json").is_file() else base


def load_tokenizer(base_dir: str | Path) -> Any:
    from transformers import AutoTokenizer

    trust = resolve_trust_remote_code(base_dir)
    tok_dir = tokenizer_dir(base_dir)
    if tok_dir != Path(base_dir):
        log.info("loading fast tokenizer from %s (no tokenizer.json at %s)", tok_dir, base_dir)
    tok = AutoTokenizer.from_pretrained(str(tok_dir), trust_remote_code=trust)
    if not getattr(tok, "is_fast", False):
        raise RuntimeError(f"{tok_dir}: a fast tokenizer (tokenizer.json) is required")
    if not getattr(tok, "chat_template", None):
        raise RuntimeError(f"{tok_dir}: the tokenizer has no chat template")
    return tok


def _large_ngram_modules(base_dir: str | Path, min_bytes: int = 1024**3) -> list[str]:
    """Names of frozen n-gram embedding tables >= ``min_bytes`` (placed on CPU during quantized GPU load).

    Qwen4's n-gram table is ~38 GiB in bf16 and its ``forward`` natively handles CPU placement (a pure
    index lookup per step). Keeping it on CPU avoids GPU allocator pressure on unified memory and lets
    the NF4 base (~19 GiB) fit on 24–48 GB discrete GPUs too.
    """
    meta = build_meta_model(base_dir)
    out: list[str] = []
    for name, module in meta.named_modules():
        if isinstance(module, torch.nn.Embedding) and name.endswith("ngram_embedding"):
            nbytes = module.weight.numel() * 2
            if nbytes >= min_bytes:
                out.append(name)
    return out


@contextmanager
def _streaming_load_guards(
    quantize: bool, cpu_modules: list[str] | None = None, gpu_device: torch.device | None = None
) -> Iterator[None]:
    """Avoid multi-tens-of-GB transient load spikes on unified memory.

    1. Skip ``caching_allocator_warmup`` when quantising: ``Nf4Experts`` holds 16-bit meta placeholders
       whose real NF4 footprint is ~4x smaller, so warmup pre-reserves ~3x too much GPU memory before
       shards stream in.
    2. Use ``safe_open(..., backend="pread")`` instead of ``mmap`` when quantising: on AMD ROCm/KFD,
       ``tensor.to("cuda")`` on a ``MAP_PRIVATE`` mmap slice triggers Copy-on-Write page faults across
       the shard, converting 60+ GiB of read-only shards into unreclaimable anon RAM until all files close.
    3. Stream single-op ``Concatenate(dim=0)`` conversions over lazy callables (e.g. Qwen4's 128-shard
       38 GiB ``ngram_embedding``) directly into one pre-allocated tensor instead of materialising all
       shards and calling ``torch.cat`` (which doubles peak RAM from 38 GiB to 76 GiB).
    4. When large frozen n-gram tables are kept on CPU, skip ``accelerate.dispatch_model`` (which would
       either copy the 38 GiB table onto GPU or install CPU-offload hooks that stream 38 GiB per step)
       and instead move only non-CPU buffers (e.g. RoPE ``inv_freq``) onto ``gpu_device``.
    """
    import transformers.core_model_loading as cml
    import transformers.modeling_utils as mu

    orig_warmup = getattr(mu, "caching_allocator_warmup", None)
    orig_safe_open = getattr(mu, "safe_open", None)
    orig_dispatch = getattr(mu, "accelerate_dispatch", None)
    orig_convert = cml.WeightConverter.convert

    if quantize and orig_warmup is not None:
        mu.caching_allocator_warmup = lambda *_a, **_k: None

    if quantize and orig_safe_open is not None:

        def pread_safe_open(*args: Any, **kwargs: Any) -> Any:
            if kwargs.get("backend") == "mmap":
                kwargs = {**kwargs, "backend": "pread"}
            return orig_safe_open(*args, **kwargs)

        mu.safe_open = pread_safe_open

    cpu_prefixes = tuple(cpu_modules or ())
    if cpu_prefixes and gpu_device is not None and orig_dispatch is not None:

        def place_buffers_only(model: Any, *_args: Any, **_kwargs: Any) -> None:
            for name, buf in model.named_buffers():
                if any(name == p or name.startswith(p + ".") for p in cpu_prefixes):
                    continue
                if buf.device != gpu_device:
                    mod_path, _, attr = name.rpartition(".")
                    mod = model.get_submodule(mod_path) if mod_path else model
                    mod.register_buffer(
                        attr, buf.to(gpu_device), persistent=attr not in mod._non_persistent_buffers_set
                    )

        mu.accelerate_dispatch = place_buffers_only

    def streaming_convert(
        self: Any,
        layer_name: str,
        model: Any = None,
        config: Any = None,
        hf_quantizer: Any = None,
        loading_info: Any = None,
    ) -> dict[str, torch.Tensor]:
        if (
            len(self.operations) == 1
            and isinstance(self.operations[0], cml.Concatenate)
            and self.operations[0].dim == 0
            and self.quantization_operation is None
            and model is not None
        ):
            full_name = layer_name.replace("*.", "0.") if "*." in layer_name else layer_name
            try:
                param = model.get_parameter(full_name)
            except AttributeError:
                param = None
            if param is not None:
                callables: list[Any] = []
                all_lazy = True
                for pat in self.source_patterns:
                    if pat not in self.collected_tensors:
                        continue
                    items = self.collected_tensors[pat]
                    if not items or not all(callable(x) for x in items):
                        all_lazy = False
                        break
                    callables.extend(items)
                if all_lazy and len(callables) > 1:
                    for pat in list(self.source_patterns):
                        self.collected_tensors.pop(pat, None)
                    first = callables[0]()
                    if first is not None and param.dim() == first.dim() and param.shape[1:] == first.shape[1:]:
                        out_dtype = param.dtype if param.is_floating_point() else first.dtype
                        out = torch.empty(param.shape, dtype=out_dtype, device=first.device)
                        log.info(
                            "streaming %d shards into %s (%s, %s->%s, %.2f GiB) in place",
                            len(callables),
                            full_name,
                            tuple(param.shape),
                            first.dtype,
                            out_dtype,
                            out.nbytes / (1024**3),
                        )
                        offset = first.shape[0]
                        out[:offset].copy_(first)
                        del first
                        for fn in callables[1:]:
                            t = fn()
                            if t is None:
                                continue
                            n = t.shape[0]
                            out[offset : offset + n].copy_(t)
                            offset += n
                            del t
                        if offset != param.shape[0]:
                            out = out[:offset].clone()
                        from .memory_guard import GIB, _read_stat

                        stats = _read_stat(Path("/sys/fs/cgroup/memory.stat"))
                        if stats:
                            log.info(
                                "finished streaming %s (anon=%.2f GiB, file=%.2f GiB)",
                                full_name,
                                stats.get("anon", 0) / GIB,
                                stats.get("file", 0) / GIB,
                            )
                        return {full_name: out}
                    rest = [t for t in (fn() for fn in callables[1:]) if t is not None]
                    tensors = ([first] if first is not None else []) + rest
                    return {full_name: torch.cat(tensors, dim=0)}
        return orig_convert(
            self,
            layer_name,
            model=model,
            config=config,
            hf_quantizer=hf_quantizer,
            loading_info=loading_info,
        )

    cml.WeightConverter.convert = streaming_convert  # type: ignore[method-assign]
    try:
        yield
    finally:
        if quantize and orig_warmup is not None:
            mu.caching_allocator_warmup = orig_warmup
        if quantize and orig_safe_open is not None:
            mu.safe_open = orig_safe_open
        if cpu_prefixes and gpu_device is not None and orig_dispatch is not None:
            mu.accelerate_dispatch = orig_dispatch
        cml.WeightConverter.convert = orig_convert  # type: ignore[method-assign]


def load_base_model(base_dir: str | Path, device: torch.device, quantize: bool) -> Any:
    """Load the frozen base; with ``quantize`` every linear layer and the fused routed experts are NF4."""
    from transformers import AutoModelForCausalLM

    dtype = select_dtype(device)
    kwargs: dict[str, Any] = {"dtype": dtype, "attn_implementation": "eager", "use_kernels": False}
    if resolve_trust_remote_code(base_dir):
        kwargs["trust_remote_code"] = True
    cpu_modules: list[str] = []
    if quantize:
        from .quant import nf4_config

        dmap: dict[str, int | str] = {"": (device.index or 0) if device.type == "cuda" else str(device)}
        cpu_modules = _large_ngram_modules(base_dir) if device.type == "cuda" else []
        for mod_name in cpu_modules:
            dmap[mod_name] = "cpu"
            log.info("placing large frozen n-gram table %s on CPU", mod_name)
        kwargs["quantization_config"] = nf4_config(
            torch.bfloat16 if dtype == torch.float32 else dtype,
            cpu_offload=bool(cpu_modules),
        )
        kwargs["device_map"] = dmap
    with _streaming_load_guards(
        quantize, cpu_modules=cpu_modules, gpu_device=device if device.type == "cuda" else None
    ):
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


def _pad_token_id(model: Any) -> int:
    cfg = getattr(model, "config", None)
    for attr in ("pad_token_id", "eos_token_id", "bos_token_id"):
        val = getattr(cfg, attr, None)
        if isinstance(val, (list, tuple)) and val:
            val = val[0]
        if isinstance(val, int) and val >= 0:
            return val
    return 0


#: Sequences longer than this are scored via chunked KV-cached prefill during evals so
#: O(H * Q * K) dense masked-SDPA buffers (e.g. Qwen4's indexed attention on 16K needle evals)
#: stay well within unified-memory limits. Chunk size is a multiple of 64 to match GatedDeltaNet.
EVAL_CHUNK_PREFILL_THRESHOLD = 8192
EVAL_CHUNK_PREFILL_SIZE = 4096


def _cache_kwarg_name(model: Any) -> str:
    base_fn = getattr(model, "get_base_model", None)
    target = base_fn() if callable(base_fn) else model
    try:
        params = inspect.signature(target.forward).parameters
    except (TypeError, ValueError):
        return "past_key_values"
    return "cache" if "cache" in params else "past_key_values"


@torch.no_grad()
def _span_token_logprobs_chunked(model: Any, seq: TokenSeq, chunk_size: int = EVAL_CHUNK_PREFILL_SIZE) -> torch.Tensor:
    """Chunked KV-cached prefill for sequences exceeding :data:`EVAL_CHUNK_PREFILL_THRESHOLD`."""
    device = model_device(model)
    cache_kwarg = _cache_kwarg_name(model)
    pred_start = seq.span_start - 1
    pred_end = seq.span_start + seq.span_len - 1
    past: Any = None
    lps: list[torch.Tensor] = []
    for start in range(0, pred_end, chunk_size):
        end = min(start + chunk_size, pred_end)
        chunk_ids = torch.tensor([seq.input_ids[start:end]], dtype=torch.long, device=device)
        ov_start = max(start, pred_start)
        ov_end = min(end, pred_end)
        keep = (end - ov_start) if ov_start < ov_end else 1
        out = model(input_ids=chunk_ids, **{cache_kwarg: past, "use_cache": True, "logits_to_keep": keep})
        past = getattr(out, "cache", None)
        if past is None:
            past = getattr(out, "past_key_values", None)
        if past is None and end < pred_end:
            raise RuntimeError("chunked prefill requires the model to return a KV cache when use_cache=True")
        if ov_start < ov_end:
            row = out.logits[0, : ov_end - ov_start].float()
            targets = torch.tensor(
                seq.scored_ids[ov_start - pred_start : ov_end - pred_start],
                dtype=torch.long,
                device=row.device,
            )
            lp = torch.log_softmax(row, dim=-1).gather(-1, targets.unsqueeze(-1)).squeeze(-1)
            lps.append(lp.cpu())
        del out
        release_gpu_cache(GPU_CACHE_FLUSH_SLACK_BYTES)
    del past
    return torch.cat(lps, dim=0)


@torch.no_grad()
def span_token_logprobs(model: Any, seq: TokenSeq) -> torch.Tensor:
    """Log-probabilities of the scored tokens, ``[span_len]`` float32 on CPU."""
    if len(seq.input_ids) > EVAL_CHUNK_PREFILL_THRESHOLD:
        return _span_token_logprobs_chunked(model, seq)
    logits = span_logits(model, seq).float()
    targets = torch.tensor(seq.scored_ids, dtype=torch.long, device=logits.device)
    lp = torch.log_softmax(logits, dim=-1).gather(-1, targets.unsqueeze(-1)).squeeze(-1)
    return lp.cpu()


@torch.no_grad()
def span_token_logprobs_batch(model: Any, seqs: Sequence[TokenSeq]) -> list[torch.Tensor]:
    """Right-padded batched :func:`span_token_logprobs` for causal models.

    Right-padding appends pad tokens strictly after each sequence's real tokens, so causal
    attention, causal conv1d, Gated DeltaNet recurrences and causal n-gram tables produce
    identical hidden states at every real position ``0..len(seq)-1`` as batch size 1 without
    passing a 2D ``attention_mask`` (avoiding left-padding-only mask paths such as Qwen4's
    ``create_compression_mask`` and slow masked recurrent fallbacks).
    """
    if not seqs:
        return []
    if len(seqs) == 1:
        return [span_token_logprobs(model, seqs[0])]
    device = model_device(model)
    pad_id = _pad_token_id(model)
    max_len = max(len(s.input_ids) for s in seqs)
    min_pred_pos = min(s.span_start - 1 for s in seqs)
    keep = max_len - min_pred_pos
    ids = torch.full((len(seqs), max_len), pad_id, dtype=torch.long, device=device)
    for i, seq in enumerate(seqs):
        ids[i, : len(seq.input_ids)] = torch.tensor(seq.input_ids, dtype=torch.long, device=device)
    out = model(input_ids=ids, logits_to_keep=keep, use_cache=False)
    logits = out.logits
    if logits.shape[1] != keep:
        raise RuntimeError(f"model returned {logits.shape[1]} positions for logits_to_keep={keep}")
    results: list[torch.Tensor] = []
    for i, seq in enumerate(seqs):
        offset = (seq.span_start - 1) - min_pred_pos
        row = logits[i, offset : offset + seq.span_len].float()
        targets = torch.tensor(seq.scored_ids, dtype=torch.long, device=row.device)
        lp = torch.log_softmax(row, dim=-1).gather(-1, targets.unsqueeze(-1)).squeeze(-1)
        results.append(lp.cpu())
    return results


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
