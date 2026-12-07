"""Teacher pre-pass (spec §4.7.4 step 1).

For every training lesson, with no grad, run ``teacher_prompt + completion`` with the *active*
adapter enabled (the teacher is the current self, given the lesson) and keep, per completion token,
the top-k (k=64) log-probabilities plus the log of the remaining "other" mass. The cache is written
to ``/work/teacher_topk.safetensors`` and reused on a restart when its fingerprint matches.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import torch
from safetensors import SafetensorError, safe_open
from safetensors.torch import save_file

from .data import LessonExample
from .loss import topk_with_other
from .modeling import active_adapter, span_logits

log = logging.getLogger("ot_dream.teacher")

FORMAT = "ot-dream-teacher-topk/1"


class Interrupted(RuntimeError):
    """A stop was requested (SIGTERM / memory watchdog) while a phase was running."""


def stop_reason(probe: Callable[[], bool], where: str) -> str:
    reason = getattr(probe, "reason", None) or "stop requested"
    return f"{reason} {where}"


@dataclass(frozen=True)
class TeacherEntry:
    idx: torch.Tensor  # [T, k] int64
    logp: torch.Tensor  # [T, k] float32
    other: torch.Tensor  # [T] float32


class TeacherCache:
    def __init__(self, entries: dict[str, TeacherEntry], fingerprint: str, k: int) -> None:
        self.entries = entries
        self.fingerprint = fingerprint
        self.k = k

    def __len__(self) -> int:
        return len(self.entries)

    def __contains__(self, example_id: str) -> bool:
        return example_id in self.entries

    def get(self, example_id: str) -> TeacherEntry:
        return self.entries[example_id]

    def save(self, path: Path) -> None:
        ids = list(self.entries)
        tensors: dict[str, torch.Tensor] = {}
        for i, ex_id in enumerate(ids):
            e = self.entries[ex_id]
            tensors[f"{i}.idx"] = e.idx.to(torch.int32).contiguous()
            tensors[f"{i}.logp"] = e.logp.to(torch.float32).contiguous()
            tensors[f"{i}.other"] = e.other.to(torch.float32).contiguous()
        meta = {"format": FORMAT, "fingerprint": self.fingerprint, "k": str(self.k), "ids": json.dumps(ids)}
        tmp = path.with_name(path.name + ".tmp")
        save_file(tensors, str(tmp), metadata=meta)
        os.replace(tmp, path)

    @classmethod
    def load(cls, path: Path) -> TeacherCache:
        with safe_open(str(path), framework="pt") as f:
            meta = f.metadata() or {}
            if meta.get("format") != FORMAT:
                raise ValueError(f"{path}: not a teacher top-k cache")
            ids: list[str] = json.loads(meta["ids"])
            entries = {
                ex_id: TeacherEntry(
                    idx=f.get_tensor(f"{i}.idx").to(torch.int64),
                    logp=f.get_tensor(f"{i}.logp"),
                    other=f.get_tensor(f"{i}.other"),
                )
                for i, ex_id in enumerate(ids)
            }
        return cls(entries, meta["fingerprint"], int(meta["k"]))


def _adapter_signature(adapter_dir: str | None) -> str:
    if not adapter_dir:
        return "base"
    d = Path(adapter_dir)
    parts = [str(d.resolve())]
    for name in ("adapter_model.safetensors", "adapter_config.json"):
        p = d / name
        if p.exists():
            st = p.stat()
            parts.append(f"{name}:{st.st_size}:{st.st_mtime_ns}")
    return "|".join(parts)


def fingerprint(examples: Sequence[LessonExample], k: int, adapter_dir: str | None, base_dir: str) -> str:
    h = hashlib.sha256()
    h.update(f"{FORMAT}|k={k}|base={Path(base_dir).resolve()}|{_adapter_signature(adapter_dir)}".encode())
    for ex in examples:
        h.update(ex.id.encode())
        h.update(str(ex.teacher.span_start).encode())
        h.update(",".join(map(str, ex.teacher.input_ids)).encode())
    return h.hexdigest()


def teacher_prepass(
    model: Any,
    examples: Sequence[LessonExample],
    k: int,
    adapter_name: str | None,
    fp: str,
    cache_path: Path | None = None,
    progress: Callable[[int, int], None] | None = None,
    should_stop: Callable[[], bool] = lambda: False,
) -> TeacherCache:
    """Compute (or reuse) the teacher top-k cache for ``examples``.

    ``adapter_name`` is the PEFT adapter holding the active adapter, or None for the bare base model
    (first night, when there is no active adapter yet).
    """
    if cache_path is not None and cache_path.exists():
        try:
            cached = TeacherCache.load(cache_path)
            if cached.fingerprint == fp and all(ex.id in cached for ex in examples):
                log.info("reusing teacher cache %s (%d examples)", cache_path, len(cached))
                if progress:
                    progress(len(examples), len(examples))
                return cached
            log.info("teacher cache %s is stale; recomputing", cache_path)
        except (OSError, ValueError, KeyError, SafetensorError) as e:
            log.warning("ignoring unreadable teacher cache %s: %s", cache_path, e)

    was_training = model.training
    model.eval()
    entries: dict[str, TeacherEntry] = {}
    try:
        with torch.no_grad(), active_adapter(model, adapter_name):
            for i, ex in enumerate(examples):
                if should_stop():
                    raise Interrupted(stop_reason(should_stop, "during the teacher pre-pass"))
                logits = span_logits(model, ex.teacher)
                idx, logp, other = topk_with_other(logits, k)
                entries[ex.id] = TeacherEntry(idx.cpu(), logp.cpu(), other.cpu())
                if progress:
                    progress(i + 1, len(examples))
    finally:
        model.train(was_training)
    cache = TeacherCache(entries, fp, k)
    if cache_path is not None:
        cache.save(cache_path)
    return cache
