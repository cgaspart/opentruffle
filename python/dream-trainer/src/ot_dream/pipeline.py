"""One night's trainer run (spec §4.7.1 "training"): teacher pre-pass → train (time-boxed) →
likelihood + personalization evals (candidate vs best) → export GGUF → ``metrics.json``.

Inputs: ``/work/config.json`` (:class:`TrainerConfig`) and ``/work/dataset.jsonl``.
Outputs: ``/adapters/<id>/{adapter_model.safetensors, adapter_config.json, adapter.gguf, lessons.jsonl,
metrics.json}`` (``metrics.json`` written last marks a complete adapter), ``/work/evals.json``,
``/work/teacher_topk.safetensors``, ``/work/train.log`` and the JSONL stream on stdout.
"""

from __future__ import annotations

import json
import logging
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import torch

from . import memory_guard
from .config import AdapterMetrics, EvalResult, TrainerConfig, TrainerEvalsFile, TrainerMetricsFile, load_dataset
from .data import lessons_manifest, prepare
from .evals_likelihood import EvalTask, PackError, build_pack_tasks, compare, score_tasks, write_json
from .export_gguf import Runner, convert_adapter, subprocess_runner
from .loss import LossParams
from .modeling import (
    BEST,
    CANDIDATE,
    TEACHER,
    attach_candidate,
    enable_checkpointing,
    load_base_model,
    load_frozen_adapter,
    load_tokenizer,
    quantization_wanted,
    save_candidate,
    select_device,
)
from .personalization import build_personalization_tasks
from .protocol import Emitter
from .targets import resolve_for_model
from .teacher import Interrupted, fingerprint, teacher_prepass
from .train import Checkpointer, StopFlags, Trainer, TrainPlan, eval_reserve_seconds

log = logging.getLogger("ot_dream.pipeline")

#: Seconds kept free at the end of the run for the GGUF conversion and writing the outputs.
EXPORT_RESERVE_S = 300.0
SAVE_RESERVE_S = 60.0


class RunError(RuntimeError):
    """A fatal, explained failure of the trainer run."""


@dataclass
class RunOptions:
    max_steps: int | None = None
    deadline_ms: int | None = None
    run_evals: bool = True
    llama_cpp_dir: str | None = None
    convert_runner: Runner = subprocess_runner
    stop: StopFlags = field(default_factory=StopFlags)
    clock: Callable[[], float] = time.time
    watchdog: bool = True
    load_model: Callable[[str, torch.device, bool], Any] = load_base_model


@dataclass
class RunOutcome:
    metrics: TrainerMetricsFile
    evals: TrainerEvalsFile | None
    targets: tuple[str, ...]
    stop_reason: str


def _seed_everything(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed % (2**32))
    torch.manual_seed(seed)


def _progress_cb(emitter: Emitter, phase: Any, every: int = 1) -> Callable[[int, int], None]:
    def cb(done: int, total: int) -> None:
        if total <= 0:
            return
        if done == total or done % every == 0:
            emitter.progress(phase, 100.0 * done / total, f"{done}/{total}")

    return cb


def _run_evals(
    model: Any,
    tasks: list[EvalTask],
    best_name: str | None,
    cfg: TrainerConfig,
    emitter: Emitter,
    stop: StopFlags,
    clock: Callable[[], float],
    eval_deadline_s: float,
) -> TrainerEvalsFile:
    results: list[EvalResult] = []
    total = max(1, sum(len(t.units) for t in tasks) * 2)
    done = 0

    def reporter(base: int, metric: str) -> Callable[[int, int], None]:
        def prog(d: int, _t: int) -> None:
            emitter.progress("evals_likelihood", 100.0 * (base + d) / total, metric)

        return prog

    for i, task in enumerate(tasks):
        if clock() >= eval_deadline_s:
            for rest in tasks[i:]:
                emitter.error(f"eval {rest.metric} skipped: out of time before the deadline", fatal=False)
            break
        # Candidate and best back to back per metric, so a deadline cut leaves complete pairs.
        cand = score_tasks(model, [task], CANDIDATE, reporter(done, task.metric), stop)
        done += len(task.units)
        best = score_tasks(model, [task], best_name, reporter(done, task.metric), stop)
        done += len(task.units)
        res = compare([task], cand, best, cfg.evals.bootstrap, cfg.seed)
        for r in res:
            emitter.eval(r)
            results.append(r)
    emitter.progress("evals_likelihood", 100.0)
    return TrainerEvalsFile(
        schema_version=1,
        likelihood=[r for r in results if r.kind == "likelihood"],
        personalization=[r for r in results if r.kind == "personalization"],
    )


def run(cfg: TrainerConfig, emitter: Emitter, opts: RunOptions | None = None) -> RunOutcome:
    opts = opts or RunOptions()
    clock = opts.clock
    t_start = clock()
    deadline_s = (opts.deadline_ms if opts.deadline_ms is not None else cfg.deadline) / 1000.0
    if clock() >= deadline_s:
        raise RunError("the deadline has already passed")
    work = Path(cfg.work_dir)
    work.mkdir(parents=True, exist_ok=True)
    out_dir = cfg.output_adapter_dir
    base_dir = Path(cfg.base_model_dir)
    _seed_everything(cfg.seed)

    # -- data ----------------------------------------------------------------------------------
    records = load_dataset(work / "dataset.jsonl")
    device = select_device()
    quantize = quantization_wanted(device)
    memory_guard.check_budget(base_dir, quantize)
    tokenizer = load_tokenizer(base_dir)
    data = prepare(records, tokenizer, cfg.optim.max_seq_len, cfg.loss.edge_mask)
    if data.skipped:
        emitter.error(f"{len(data.skipped)} dataset records could not be scored and were skipped", fatal=False)
    if not data.train_lessons:
        raise RunError("the dataset has no trainable lessons")
    emitter.metric("train_lessons", len(data.train_lessons))
    emitter.metric("anchors", len(data.anchors))
    emitter.metric("scored_tokens", data.scored_tokens)

    tasks: list[EvalTask] = []
    if opts.run_evals:
        try:
            tasks = build_pack_tasks(
                cfg.evals.pack_dir,
                tokenizer,
                cfg.optim.max_seq_len,
                cfg.evals.metrics,
                data.heldout_chat,
                on_error=lambda msg: emitter.error(msg, fatal=False),
            )
        except PackError as e:
            emitter.error(f"likelihood evals unavailable: {e}", fatal=False)
        tasks += build_personalization_tasks(data.personalization)
    eval_tokens = 2 * sum(t.tokens for t in tasks)

    # -- model ---------------------------------------------------------------------------------
    emitter.progress("teacher", 0.0, "loading the base model")
    model = opts.load_model(str(base_dir), device, quantize)
    targets = resolve_for_model(model, cfg.lora.target_regex)
    log.info("LoRA targets: %d modules %s", len(targets), targets.groups)
    emitter.metric("lora_targets", len(targets))
    model = enable_checkpointing(model, quantize)
    model = attach_candidate(
        model, list(targets.names), cfg.lora.r, cfg.lora.alpha, cfg.lora.dropout, cfg.init_adapter_dir
    )
    alpha = float(model.peft_config[CANDIDATE].lora_alpha)

    watchdog = memory_guard.MemoryWatchdog() if opts.watchdog else None
    if watchdog is not None:
        watchdog.start()
        opts.stop.extra.append(lambda: watchdog.reason if watchdog.tripped.is_set() else None)
    try:
        # -- teacher pre-pass ----------------------------------------------------------------------
        same_as_init = (
            cfg.teacher_adapter_dir is not None
            and cfg.init_adapter_dir is not None
            and Path(cfg.teacher_adapter_dir).resolve() == Path(cfg.init_adapter_dir).resolve()
        )
        teacher_name: str | None = None
        if cfg.teacher_adapter_dir and same_as_init:
            # The untrained candidate *is* the active adapter: no second copy needed.
            teacher_name = CANDIDATE
        elif cfg.teacher_adapter_dir:
            load_frozen_adapter(model, cfg.teacher_adapter_dir, TEACHER)
            teacher_name = TEACHER
        fp = fingerprint(data.train_lessons, cfg.loss.topk, cfg.teacher_adapter_dir, str(base_dir))
        teacher = teacher_prepass(
            model,
            data.train_lessons,
            cfg.loss.topk,
            teacher_name,
            fp,
            work / "teacher_topk.safetensors",
            progress=_progress_cb(emitter, "teacher", every=max(1, len(data.train_lessons) // 50)),
            should_stop=opts.stop,
        )
        if teacher_name == TEACHER:
            model.delete_adapter(TEACHER)
            model.set_adapter(CANDIDATE)

        # -- training ------------------------------------------------------------------------------
        params = LossParams(
            gamma=cfg.loss.gamma,
            beta=cfg.loss.beta,
            future_window=cfg.loss.future_window,
            edge_mask=cfg.loss.edge_mask,
            signal_top_frac=cfg.loss.signal_top_frac,
            random_frac=cfg.loss.random_frac,
        )
        run_key = f"{cfg.night}|{cfg.output_adapter_id}|{fp}"
        export_reserve = (EXPORT_RESERVE_S if cfg.export.gguf else 0.0) + SAVE_RESERVE_S
        trainer = Trainer(
            model,
            data.train_lessons,
            data.anchors,
            teacher,
            params=params,
            lr=cfg.optim.lr,
            warmup_frac=cfg.optim.warmup_frac,
            grad_clip=cfg.optim.grad_clip,
            effective_batch=cfg.optim.effective_batch,
            anchor_frac=cfg.loss.anchor_frac,
            seed=cfg.seed,
            checkpointer=Checkpointer(work / "checkpoint", run_key),
            stop=opts.stop,
            on_metric=lambda n, v, s: emitter.metric(n, v, s),
            on_progress=lambda d, t: emitter.progress("training", 100.0 * d / max(1, t), f"step {d}/{t}"),
            clock=clock,
        )
        emitter.progress("training", 0.0, f"{len(data.train_lessons)} lessons, {len(data.anchors)} anchors")
        result = trainer.train(
            TrainPlan(
                max_steps=opts.max_steps,
                deadline_s=deadline_s,
                reserve_fn=eval_reserve_seconds(eval_tokens, export_reserve),
            )
        )
        emitter.progress("training", 100.0, f"{result.steps} steps ({result.stop_reason})")
        save_candidate(model, out_dir, str(base_dir))
        with (out_dir / "lessons.jsonl").open("w", encoding="utf-8") as f:
            for entry in lessons_manifest(records):
                f.write(json.dumps(entry, ensure_ascii=False) + "\n")

        # -- evals ---------------------------------------------------------------------------------
        evals: TrainerEvalsFile | None = None
        if opts.run_evals:
            best_name: str | None = None
            if cfg.best_adapter_dir:
                load_frozen_adapter(model, cfg.best_adapter_dir, BEST)
                best_name = BEST
            emitter.progress("evals_likelihood", 0.0, f"{len(tasks)} metrics")
            evals = _run_evals(model, tasks, best_name, cfg, emitter, opts.stop, clock, deadline_s - export_reserve)
            write_json(work / "evals.json", evals.model_dump(mode="json"))
    finally:
        if watchdog is not None:
            watchdog.stop()

    # -- export --------------------------------------------------------------------------------
    gguf_path: str | None = None
    if cfg.export.gguf:
        emitter.progress("converting", 0.0, "convert_lora_to_gguf")
        exported = convert_adapter(
            out_dir,
            base_dir,
            expected_alpha=alpha,
            llama_cpp=opts.llama_cpp_dir,
            runner=opts.convert_runner,
        )
        gguf_path = str(exported.gguf_path)
        emitter.progress("converting", 100.0, exported.gguf_path.name)

    metrics = TrainerMetricsFile(
        schema_version=1,
        adapter_dir=str(out_dir),
        gguf_path=gguf_path,
        steps=result.steps,
        scored_tokens=data.scored_tokens,
        wall_s=round(clock() - t_start, 3),
        peak_mem_gb=memory_guard.peak_mem_gb(),
        consolidation=cfg.consolidation,
        **({"train_loss": result.train_loss} if result.train_loss is not None else {}),
    )
    write_json(out_dir / "metrics.json", metrics.model_dump(mode="json"))
    Checkpointer(work / "checkpoint", run_key).clear()
    emitter.done(
        str(out_dir),
        gguf_path,
        AdapterMetrics.model_validate(metrics.model_dump(exclude={"schema_version", "adapter_dir", "gguf_path"})),
    )
    return RunOutcome(metrics, evals, targets.names, result.stop_reason)


__all__ = ["Interrupted", "RunError", "RunOptions", "RunOutcome", "run"]
