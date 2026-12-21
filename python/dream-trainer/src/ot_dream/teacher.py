"""Teacher pre-pass (spec §4.7.4 step 1).

For every training lesson, with no grad, run ``teacher_prompt + completion`` with the *active*
adapter enabled (the teacher is the current self, given the lesson) and keep, per completion token,
the top-k (k=64) log-probabilities plus the log of the remaining "other" mass. The cache is written
to ``/work/teacher_topk.safetensors`` and reused on a restart when its fingerprint matches. A stop
(SIGTERM / memory watchdog) mid-pass saves the entries computed so far as a partial cache, and the
next run with the same fingerprint computes only the missing ones.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import time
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
    """A stop was requested (SIGTERM / memory watchdog) while a phase was running.

    ``saved`` says what was persisted before stopping, for the fatal ``error`` line and the exit
    message; None means nothing was.
    """

    def __init__(self, reason: str, saved: str | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.saved = saved

    def describe(self) -> str:
        return f"{self.reason}; {self.saved or 'nothing was saved'}"


def stop_reason(probe: Callable[[], bool], where: str) -> str:
    reason = getattr(probe, "reason", None) or "stop requested"
    return f"{reason} {where}"


@dataclass(frozen=True)
class TeacherEntry:
    idx: torch.Tensor  # [T, k] int64
    logp: torch.Tensor  # [T, k] float32
    other: torch.Tensor  # [T] float32


class TeacherCache:
    def __init__(
        self,
        entries: dict[str, TeacherEntry],
        fingerprint: str,
        k: int,
        complete: bool = True,
        forward_tok_per_s: float | None = None,
    ) -> None:
        self.entries = entries
        self.fingerprint = fingerprint
        self.k = k
        self.complete = complete
        self.forward_tok_per_s = forward_tok_per_s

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
        meta = {
            "format": FORMAT,
            "fingerprint": self.fingerprint,
            "k": str(self.k),
            "ids": json.dumps(ids),
            "complete": "1" if self.complete else "0",
        }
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
        return cls(entries, meta["fingerprint"], int(meta["k"]), complete=meta.get("complete", "1") == "1")


def _file_signature(p: Path) -> str:
    st = p.stat()
    return f"{p.name}:{st.st_size}:{st.st_mtime_ns}"


def adapter_signature(adapter_dir: str | None) -> str:
    if not adapter_dir:
        return "base"
    d = Path(adapter_dir)
    parts = [str(d.resolve())]
    for name in ("adapter_model.safetensors", "adapter_config.json"):
        p = d / name
        if p.exists():
            parts.append(_file_signature(p))
    return "|".join(parts)


_adapter_signature = adapter_signature


def order_lessons_round_robin(examples: Sequence[LessonExample]) -> list[LessonExample]:
    """Order lesson records round-robin by ``lesson_id`` so every distinct lesson is covered first.

    Preserves the first-seen order of distinct lessons and within-lesson moment order. When a night's
    teacher budget caps the number of expanded ``applies_to`` records, every distinct lesson still
    gets its primary moment before any lesson gets a second or third expansion.
    """
    buckets: dict[str, list[LessonExample]] = {}
    for ex in examples:
        buckets.setdefault(ex.lesson_id, []).append(ex)
    ordered: list[LessonExample] = []
    round_idx = 0
    while True:
        added = False
        for group in buckets.values():
            if round_idx < len(group):
                ordered.append(group[round_idx])
                added = True
        if not added:
            break
        round_idx += 1
    return ordered


def base_signature(base_dir: str | Path) -> str:
    """Identity of the base weights: the config's hash plus size and mtime of every weight shard and index.

    An update that swaps the weights in ``/base`` (same path, same tokenizer) changes this, so a stale
    teacher cache is never reused against new weights.
    """
    d = Path(base_dir)
    parts = [str(d.resolve())]
    cfg = d / "config.json"
    if cfg.is_file():
        parts.append("config:" + hashlib.sha256(cfg.read_bytes()).hexdigest())
    for p in sorted([*d.glob("*.safetensors"), *d.glob("*.safetensors.index.json")]):
        parts.append(_file_signature(p))
    return "|".join(parts)


def fingerprint(examples: Sequence[LessonExample], k: int, adapter_dir: str | None, base_dir: str) -> str:
    h = hashlib.sha256()
    h.update(f"{FORMAT}|k={k}|base={base_signature(base_dir)}|{_adapter_signature(adapter_dir)}".encode())
    for ex in examples:
        h.update(ex.id.encode())
        h.update(str(ex.teacher.span_start).encode())
        h.update(",".join(map(str, ex.teacher.input_ids)).encode())
    return h.hexdigest()


def _load_reusable(cache_path: Path, fp: str) -> dict[str, TeacherEntry]:
    if not cache_path.exists():
        return {}
    try:
        cached = TeacherCache.load(cache_path)
    except (OSError, ValueError, KeyError, SafetensorError) as e:
        log.warning("ignoring unreadable teacher cache %s: %s", cache_path, e)
        return {}
    if cached.fingerprint != fp:
        log.info("teacher cache %s is stale; recomputing", cache_path)
        return {}
    return cached.entries


def teacher_prepass(
    model: Any,
    examples: Sequence[LessonExample],
    k: int,
    adapter_name: str | None,
    fp: str,
    cache_path: Path | None = None,
    progress: Callable[[int, int], None] | None = None,
    should_stop: Callable[[], bool] = lambda: False,
    *,
    budget_s: float | Callable[[float], float] | None = None,
    min_examples: int = 0,
    clock: Callable[[], float] = time.time,
) -> TeacherCache:
    """Compute (or reuse) the teacher top-k cache for ``examples``.

    ``adapter_name`` is the PEFT adapter holding the active adapter, or None for the bare base model
    (first night, when there is no active adapter yet). When ``budget_s`` is given, extra examples
    beyond ``min_examples`` are capped once the teacher pass has spent its share of the night, so
    large ``applies_to`` expansions do not starve LoRA training steps.
    """
    reused = _load_reusable(cache_path, fp) if cache_path is not None else {}
    entries: dict[str, TeacherEntry] = {ex.id: reused[ex.id] for ex in examples if ex.id in reused}
    total = len(examples)
    if len(entries) == total:
        if cache_path is not None:
            log.info("reusing teacher cache %s (%d examples)", cache_path, total)
        if progress:
            progress(total, total)
        return TeacherCache(entries, fp, k)
    if entries:
        log.info("resuming the teacher pre-pass: %d/%d examples cached", len(entries), total)

    t0 = clock()
    computed_tokens = 0
    computed_s = 0.0
    budget_stopped = False
    was_training = model.training
    model.eval()
    try:
        with torch.no_grad(), active_adapter(model, adapter_name):
            for ex in examples:
                if ex.id in entries:
                    continue
                if budget_s is not None and len(entries) >= min_examples and computed_s > 0.0:
                    tok_s = computed_tokens / computed_s
                    limit = budget_s(tok_s) if callable(budget_s) else budget_s
                    if clock() - t0 >= limit:
                        budget_stopped = True
                        log.info(
                            "teacher pre-pass budgeted at %d/%d examples (%.1fs, %.0f tok/s)",
                            len(entries),
                            total,
                            clock() - t0,
                            tok_s,
                        )
                        break
                if should_stop():
                    saved = None
                    if cache_path is not None and entries:
                        TeacherCache(entries, fp, k, complete=False).save(cache_path)
                        saved = f"teacher cache with {len(entries)}/{total} examples saved"
                    raise Interrupted(stop_reason(should_stop, "during the teacher pre-pass"), saved)
                ts = clock()
                logits = span_logits(model, ex.teacher)
                idx, logp, other = topk_with_other(logits, k)
                entries[ex.id] = TeacherEntry(idx.cpu(), logp.cpu(), other.cpu())
                dt = max(0.0, clock() - ts)
                computed_s += dt
                computed_tokens += len(ex.teacher.input_ids)
                if progress:
                    progress(len(entries), total)
    finally:
        model.train(was_training)
    if budget_stopped and progress:
        progress(total, total)
    fwd_tok_s = (computed_tokens / computed_s) if computed_s > 0.0 and computed_tokens > 0 else None
    ordered_entries = {ex.id: entries[ex.id] for ex in examples if ex.id in entries}
    cache = TeacherCache(ordered_entries, fp, k, complete=len(ordered_entries) == total, forward_tok_per_s=fwd_tok_s)
    if cache_path is not None:
        cache.save(cache_path)
    return cache
