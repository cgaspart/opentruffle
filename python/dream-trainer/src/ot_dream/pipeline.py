"""One night's trainer run (spec §4.7.1 "training"): teacher pre-pass → train (time-boxed) →
likelihood + personalization evals (candidate vs best) → export GGUF → ``metrics.json``.

Inputs: ``/work/config.json`` (:class:`TrainerConfig`) and ``/work/dataset.jsonl``; the eval pack
(``evals.pack_dir``, ``/evals`` by default) with the likelihood metrics and the bundled anchors.
Outputs: ``/adapters/<id>/{adapter_model.safetensors, adapter_config.json, adapter.gguf, lessons.jsonl,
metrics.json}`` (``metrics.json`` written last marks a complete adapter), ``/work/evals.json``,
``/work/teacher_topk.safetensors``, ``/work/train.log`` and the JSONL stream on stdout.

Fail-closed rules: an unusable eval pack is fatal (the gate must be able to check every regression
metric). A candidate whose value is not finite (NaN/inf perplexity or log-likelihood) while the best's
is, is the worst regression there is: it is written to ``evals.json`` with ``regressed=true`` and a
finite sentinel value (:data:`NONFINITE_SENTINEL`) plus a non-fatal ``error`` line. Metrics that cannot
be judged at all (deadline, no scorable items, a non-finite *best*) are announced with a non-fatal
``error`` line each and are absent from ``evals.json``; the gate must treat an absent metric as a
reject (contract gap: ``TrainerEvalsFile`` does not list the expected metrics).

Stopping (Wake / memory watchdog): the watchdog runs from the model load to the end of the export.
Loading the model aborts at once (a watchdog trip wakes the main thread), the teacher pre-pass keeps the
entries computed so far, training checkpoints, and a stop during the evals or the GGUF conversion
keeps the finished training (the checkpoint is marked ``trained``). The same config run again
resumes from whatever was saved.
"""

from __future__ import annotations

import gc
import json
import logging
import math
import os
import random
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import torch

from . import evals_likelihood as _evals_mod
from . import memory_guard
from .config import (
    AdapterMetrics,
    AnchorRecord,
    EvalResult,
    LessonRecord,
    PersonalizationRecord,
    TrainerConfig,
    TrainerEvalsFile,
    TrainerMetricsFile,
    load_dataset,
)
from .data import PreparedData, lessons_manifest, prepare
from .evals_likelihood import (
    _DEFAULT_SPAN_TOKEN_LOGPROBS,
    MIN_JUDGE_ITEMS,
    EvalDeadlineReached,
    EvalScoreCache,
    EvalTask,
    PackError,
    build_pack_tasks,
    compare,
    load_pack_anchors,
    result_is_finite,
    score_tasks,
    task_batch_tokens,
    task_fingerprint,
    write_json,
)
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
    select_dtype,
)
from .personalization import METRICS as PERSONALIZATION_METRICS
from .personalization import build_personalization_tasks
from .protocol import Emitter
from .targets import resolve_for_model
from .teacher import (
    Interrupted,
    adapter_signature,
    base_signature,
    fingerprint,
    order_lessons_round_robin,
    teacher_prepass,
)
from .train import Checkpointer, StopFlags, Trainer, TrainPlan, TrainResult, eval_reserve_seconds

log = logging.getLogger("ot_dream.pipeline")

#: Stands in for a non-finite candidate value (JSON has no NaN/inf): ±1e30, on the losing side of the
#: metric's direction, so every reader sees a regression while sums and ratios stay finite.
NONFINITE_SENTINEL = 1e30

#: Seconds kept free at the end of the run for the GGUF conversion and writing the outputs.
EXPORT_RESERVE_S = 300.0
SAVE_RESERVE_S = 60.0
#: Safety multiplier on measured forward throughput when reserving time for batched likelihood evals.
EVAL_RESERVE_SAFETY = 1.15
#: Share of the pre-eval budget the teacher pre-pass may spend on extra ``applies_to`` expansions.
TEACHER_BUDGET_FRAC = 0.25

Record = LessonRecord | AnchorRecord | PersonalizationRecord


class RunError(RuntimeError):
    """A fatal, explained failure of the trainer run."""


WatchdogFactory = Callable[[Callable[[str], None]], memory_guard.MemoryWatchdog]


def default_watchdog(on_trip: Callable[[str], None]) -> memory_guard.MemoryWatchdog:
    return memory_guard.MemoryWatchdog(on_trip=on_trip)


@dataclass
class RunOptions:
    max_steps: int | None = None
    deadline_ms: int | None = None
    run_evals: bool = True
    llama_cpp_dir: str | None = None
    convert_runner: Runner = subprocess_runner
    stop: StopFlags = field(default_factory=StopFlags)
    clock: Callable[[], float] = time.time
    #: Builds the memory watchdog from the stop callback it must call on a trip; None disables it.
    watchdog: WatchdogFactory | None = default_watchdog
    load_model: Callable[[str, torch.device, bool], Any] = load_base_model
    #: Minimum free bytes on work/adapters filesystems (None = 10 GiB on GPU, 256 MiB on CPU; 0 disables).
    min_disk_bytes: int | None = None


@dataclass
class RunOutcome:
    metrics: TrainerMetricsFile
    evals: TrainerEvalsFile | None
    targets: tuple[str, ...]
    stop_reason: str
    #: Longest training sequence in tokens (the doctor checks it reached ``max_seq_len``).
    max_seq_tokens: int = 0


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


def with_bundled_anchors(records: list[Record], pack_dir: str, emitter: Emitter) -> list[Record]:
    """Add the eval pack's bundled anchors (§4.7.4 step 8) when the dataset carries none of its own."""
    if any(isinstance(r, AnchorRecord) and r.source == "bundled" for r in records):
        return records
    try:
        bundled = load_pack_anchors(pack_dir)
    except PackError as e:
        emitter.error(f"no bundled anchors for anchor replay: {e}", fatal=False)
        return records
    ids = {r.id for r in records}
    extra = [r for r in bundled if r.id not in ids]
    emitter.metric("bundled_anchors", len(extra))
    return [*records, *extra]


def plan_eval_tasks(cfg: TrainerConfig, tokenizer: Any, data: PreparedData, emitter: Emitter) -> list[EvalTask]:
    """Personalization metrics first (cheap, and the only ones that can promote), then the pack.

    ``cfg.evals.metrics`` (None = all 15 likelihood + 3 personalization metrics) selects metrics.
    An unusable pack raises :class:`RunError`.
    """
    requested = cfg.evals.metrics
    wanted = None if requested is None else set(requested)
    tasks = [t for t in build_personalization_tasks(data.personalization) if wanted is None or t.metric in wanted]
    have = {t.metric for t in tasks}
    for metric in PERSONALIZATION_METRICS:
        if (wanted is None or metric in wanted) and metric not in have:
            emitter.error(f"eval metric {metric}: the dataset has no held-out items for it; skipped", fatal=False)
    pack_metrics = None if requested is None else [m for m in requested if m not in PERSONALIZATION_METRICS]
    if pack_metrics is None or pack_metrics:
        try:
            tasks += build_pack_tasks(
                cfg.evals.pack_dir,
                tokenizer,
                cfg.optim.max_seq_len,
                pack_metrics,
                data.heldout_chat,
                on_error=lambda msg: emitter.error(msg, fatal=False),
            )
        except PackError as e:
            raise RunError(
                f"likelihood evals unavailable: {e}. Without them the gate cannot check for regressions; "
                f"mount the built eval pack at {cfg.evals.pack_dir} "
                f"(podman run ... -v <data>/evals:{cfg.evals.pack_dir}:ro)"
            ) from e
    return tasks


def nonfinite_regression(r: EvalResult) -> EvalResult:
    """Fail closed on a candidate that diverged on a metric: a finite, maximally bad stand-in, regressed."""
    worst = -NONFINITE_SENTINEL if r.higher_is_better else NONFINITE_SENTINEL
    return r.model_copy(
        update={"candidate": worst, "delta": worst - r.best, "se": 0.0, "regressed": True, "improved": False}
    )


def _eval_cache_path(adapters_dir: Path, adapter_dir: str | None) -> Path:
    cache_dir = adapters_dir / ".eval-cache"
    if adapter_dir:
        return cache_dir / f"{Path(adapter_dir).name}.json"
    return cache_dir / "base.json"


def _run_evals(
    model: Any,
    tasks: list[EvalTask],
    best_name: str | None,
    cfg: TrainerConfig,
    emitter: Emitter,
    stop: StopFlags,
    clock: Callable[[], float],
    eval_deadline_s: float,
    *,
    best_cache: EvalScoreCache | None = None,
    cand_cache: EvalScoreCache | None = None,
    task_fps: dict[str, str] | None = None,
    load_best: Callable[[], None] | None = None,
) -> TrainerEvalsFile:
    results: list[EvalResult] = []
    total = max(1, sum(len(t.units) for t in tasks) * 2)
    done = 0
    best_loaded = load_best is None
    allow_cache = _evals_mod.span_token_logprobs is _DEFAULT_SPAN_TOKEN_LOGPROBS

    def reporter(base: int, metric: str) -> Callable[[int, int], None]:
        def prog(d: int, _t: int) -> None:
            emitter.progress("evals_likelihood", 100.0 * (base + d) / total, metric)

        return prog

    def deadline_reached() -> bool:
        return clock() >= eval_deadline_s

    for i, task in enumerate(tasks):
        fp = task_fps.get(task.metric) if task_fps else None
        cached_cand = (
            cand_cache.get(task.metric, fp, len(task.units))
            if (allow_cache and cand_cache is not None and fp is not None)
            else None
        )
        cached_best = (
            best_cache.get(task.metric, fp, len(task.units))
            if (allow_cache and best_cache is not None and fp is not None)
            else None
        )
        # Only compare full passes over the same items. A cutoff on either side discards both.
        try:
            if cached_cand is not None:
                log.info("eval %s: reusing cached candidate scores (%d items)", task.metric, len(task.units))
                cand = {task.metric: cached_cand}
                done += len(task.units)
                emitter.progress("evals_likelihood", 100.0 * done / total, task.metric)
            else:
                cand = score_tasks(
                    model, [task], CANDIDATE, reporter(done, task.metric), stop, deadline_reached=deadline_reached
                )
                done += len(task.units)
                if cand_cache is not None and fp is not None and task.metric in cand:
                    cand_cache.put(task.metric, fp, cand[task.metric])
            if cached_best is not None:
                log.info("eval %s: reusing cached best scores (%d items)", task.metric, len(task.units))
                best = {task.metric: cached_best}
                done += len(task.units)
                emitter.progress("evals_likelihood", 100.0 * done / total, task.metric)
            else:
                if not best_loaded and load_best is not None:
                    if deadline_reached():
                        raise EvalDeadlineReached
                    load_best()
                    best_loaded = True
                best = score_tasks(
                    model, [task], best_name, reporter(done, task.metric), stop, deadline_reached=deadline_reached
                )
                done += len(task.units)
                if best_cache is not None and fp is not None and task.metric in best:
                    best_cache.put(task.metric, fp, best[task.metric])
        except EvalDeadlineReached:
            for rest in tasks[i:]:
                emitter.error(f"eval {rest.metric} skipped: out of time before the deadline", fatal=False)
            break
        stop.check("during evals")  # A Wake during the final forward still interrupts the run.
        for r in compare([task], cand, best, cfg.evals.bootstrap, cfg.seed):
            if not result_is_finite(r):
                if math.isfinite(r.best) and not math.isfinite(r.candidate):
                    r = nonfinite_regression(r)
                    emitter.error(
                        f"eval {r.metric}: the candidate's value is not finite (best={r.best}); reported as regressed",
                        fatal=False,
                    )
                    emitter.eval(r)
                    results.append(r)
                    continue
                emitter.error(
                    f"eval {r.metric} skipped: non-finite result (candidate={r.candidate}, best={r.best}, se={r.se})",
                    fatal=False,
                )
                continue
            if (r.n or 0) < MIN_JUDGE_ITEMS:
                if r.kind in ("likelihood", "generation"):
                    emitter.error(
                        f"eval {r.metric}: {r.n} items are too few to check for regressions "
                        f"(needs {MIN_JUDGE_ITEMS}); failing closed as regressed",
                        fatal=False,
                    )
                else:
                    emitter.error(
                        f"eval {r.metric}: {r.n} items are too few to judge (needs {MIN_JUDGE_ITEMS}); "
                        "reported as neither improved nor regressed",
                        fatal=False,
                    )
            emitter.eval(r)
            results.append(r)
    stop.check("during evals")
    emitter.progress("evals_likelihood", 100.0)
    return TrainerEvalsFile(
        schema_version=1,
        likelihood=[r for r in results if r.kind == "likelihood"],
        personalization=[r for r in results if r.kind == "personalization"],
    )


def run(cfg: TrainerConfig, emitter: Emitter, opts: RunOptions | None = None) -> RunOutcome:
    opts = opts or RunOptions()
    clock = opts.clock
    stop = opts.stop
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
    records: list[Record] = load_dataset(work / "dataset.jsonl")
    device = select_device()
    quantize = quantization_wanted(device)
    if opts.min_disk_bytes is not None:
        min_disk = opts.min_disk_bytes
    elif (env_disk := os.environ.get("OT_DREAM_MIN_DISK_GB")) is not None:
        min_disk = int(float(env_disk) * memory_guard.GIB)
    else:
        min_disk = memory_guard.MIN_DISK_BYTES_GPU if device.type == "cuda" else memory_guard.MIN_DISK_BYTES_CPU
    memory_guard.check_disk_space((work, out_dir), min_disk)
    memory_guard.check_budget(base_dir, quantize, dtype_bytes=torch.finfo(select_dtype(device)).bits // 8)
    tokenizer = load_tokenizer(base_dir)
    train_records = with_bundled_anchors(records, cfg.evals.pack_dir, emitter)
    data = prepare(train_records, tokenizer, cfg.optim.max_seq_len, cfg.loss.edge_mask)
    if data.skipped:
        emitter.error(
            f"{len(data.skipped)} dataset records could not be scored and were skipped "
            f"(e.g. {data.skipped[0][0]}: {data.skipped[0][1]})",
            fatal=False,
        )
    if not data.train_lessons:
        raise RunError("the dataset has no trainable lessons")
    data.train_lessons = order_lessons_round_robin(data.train_lessons)
    emitter.metric("train_lessons", len(data.train_lessons))
    emitter.metric("anchors", len(data.anchors))
    emitter.metric("scored_tokens", data.scored_tokens)

    tasks: list[EvalTask] = plan_eval_tasks(cfg, tokenizer, data, emitter) if opts.run_evals else []
    base_sig = base_signature(base_dir)
    adapters_root = Path(cfg.adapters_dir)
    best_model_key = f"{base_sig}|{adapter_signature(cfg.best_adapter_dir)}"
    best_cache = EvalScoreCache.load(_eval_cache_path(adapters_root, cfg.best_adapter_dir), best_model_key)
    task_fps = {t.metric: task_fingerprint(t) for t in tasks}
    use_batched_cache = _evals_mod.span_token_logprobs is _DEFAULT_SPAN_TOKEN_LOGPROBS
    eval_tokens = sum(
        task_batch_tokens(t)
        * (1 if (use_batched_cache and best_cache.get(t.metric, task_fps[t.metric], len(t.units)) is not None) else 2)
        for t in tasks
    )

    fp = fingerprint(data.train_lessons, cfg.loss.topk, cfg.teacher_adapter_dir, str(base_dir))
    run_key = f"{cfg.night}|{cfg.output_adapter_id}|{fp}"
    checkpointer = Checkpointer(work / "checkpoint", run_key)
    trained_note = "trained adapter kept (checkpoint marked trained); a rerun resumes at the evals"

    # The watchdog covers the load too: bf16 tensors quantised on the fly and the page cache filling
    # from /base make it the riskiest phase. A trip there aborts the load (StopFlags.wake_signal).
    watchdog = opts.watchdog(stop.request) if opts.watchdog is not None else None
    if watchdog is not None:
        watchdog.start()
        stop.extra.append(lambda: watchdog.reason if watchdog.tripped.is_set() else None)
    try:
        # -- model -----------------------------------------------------------------------------
        emitter.progress("teacher", 0.0, "loading the base model")
        with stop.abortable("while loading the base model"):
            model = opts.load_model(str(base_dir), device, quantize)
        targets = resolve_for_model(model, cfg.lora.target_regex)
        log.info("LoRA targets: %d modules %s", len(targets), targets.groups)
        emitter.metric("lora_targets", len(targets))
        model = enable_checkpointing(model, quantize)
        model = attach_candidate(
            model, list(targets.names), cfg.lora.r, cfg.lora.alpha, cfg.lora.dropout, cfg.init_adapter_dir
        )
        alpha = float(model.peft_config[CANDIDATE].lora_alpha)
        stop.check("after loading the base model")

        previous = checkpointer.peek()
        resumed_trained = previous is not None and bool(previous.get("trained"))
        if resumed_trained:
            # -- training already finished in an interrupted run -----------------------------------
            checkpointer.load_weights(model)
            result = TrainResult.from_summary(previous.get("result") or {"steps": previous.get("step", 0)})
            model.eval()
            emitter.progress("training", 100.0, f"{result.steps} steps (trained in an earlier run)")
        else:
            result = _teacher_and_train(
                cfg, model, data, emitter, opts, fp, checkpointer, deadline_s, eval_tokens, str(base_dir)
            )
        if not (
            resumed_trained
            and (out_dir / "adapter_model.safetensors").is_file()
            and (out_dir / "adapter_config.json").is_file()
        ):
            save_candidate(model, out_dir, str(base_dir))
        if not (resumed_trained and (out_dir / "lessons.jsonl").is_file()):
            with (out_dir / "lessons.jsonl").open("w", encoding="utf-8") as f:
                for entry in lessons_manifest(records):
                    f.write(json.dumps(entry, ensure_ascii=False) + "\n")
        # Release training optimizer/checkpointing fragments before running varied-shape evals.
        gc.collect()
        memory_guard.release_gpu_cache()

        # -- evals ---------------------------------------------------------------------------------
        evals: TrainerEvalsFile | None = None
        if opts.run_evals:
            emitter.progress("evals_likelihood", 0.0, f"{len(tasks)} metrics")
            stop.check("during evals", trained_note)
            export_reserve = (EXPORT_RESERVE_S if cfg.export.gguf else 0.0) + SAVE_RESERVE_S
            eval_deadline_s = deadline_s - export_reserve
            best_name = BEST if cfg.best_adapter_dir else None
            cand_model_key = f"{base_sig}|{adapter_signature(str(out_dir))}"
            cand_cache = EvalScoreCache.load(_eval_cache_path(adapters_root, str(out_dir)), cand_model_key)
            load_best: Callable[[], None] | None = None
            if tasks and cfg.best_adapter_dir:
                best_dir = cfg.best_adapter_dir

                def _load_best() -> None:
                    load_frozen_adapter(model, best_dir, BEST)

                load_best = _load_best
            try:
                evals = _run_evals(
                    model,
                    tasks,
                    best_name,
                    cfg,
                    emitter,
                    stop,
                    clock,
                    eval_deadline_s,
                    best_cache=best_cache,
                    cand_cache=cand_cache,
                    task_fps=task_fps,
                    load_best=load_best,
                )
            except Interrupted as e:
                raise Interrupted(e.reason, trained_note) from e
            write_json(work / "evals.json", evals.model_dump(mode="json"))
            gc.collect()
            memory_guard.release_gpu_cache()

        # -- export ----------------------------------------------------------------------------
        gguf_path: str | None = None
        if cfg.export.gguf:
            stop.check("before the GGUF conversion", trained_note)
            emitter.progress("converting", 0.0, "convert_lora_to_gguf")
            try:
                exported = convert_adapter(
                    out_dir,
                    base_dir,
                    expected_alpha=alpha,
                    llama_cpp=opts.llama_cpp_dir,
                    runner=opts.convert_runner,
                    should_stop=stop,
                )
            except Interrupted as e:
                raise Interrupted(e.reason, trained_note) from e
            gguf_path = str(exported.gguf_path)
            emitter.progress("converting", 100.0, exported.gguf_path.name)
    finally:
        if watchdog is not None:
            watchdog.stop()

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
    checkpointer.clear()
    emitter.done(
        str(out_dir),
        gguf_path,
        AdapterMetrics.model_validate(metrics.model_dump(exclude={"schema_version", "adapter_dir", "gguf_path"})),
    )
    return RunOutcome(metrics, evals, targets.names, result.stop_reason, data.max_train_tokens)


def _teacher_and_train(
    cfg: TrainerConfig,
    model: Any,
    data: PreparedData,
    emitter: Emitter,
    opts: RunOptions,
    fp: str,
    checkpointer: Checkpointer,
    deadline_s: float,
    eval_tokens: int,
    base_dir: str,
) -> TrainResult:
    work = Path(cfg.work_dir)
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
    export_reserve = (EXPORT_RESERVE_S if cfg.export.gguf else 0.0) + SAVE_RESERVE_S
    distinct_lessons = len({ex.lesson_id for ex in data.train_lessons})
    min_teacher_examples = min(len(data.train_lessons), max(distinct_lessons, cfg.optim.effective_batch))
    t_teacher_start = opts.clock()
    teacher_budget: Callable[[float], float] | None = None
    if opts.max_steps is None and len(data.train_lessons) > min_teacher_examples:

        def _teacher_budget(tok_s: float) -> float:
            est_eval = (eval_tokens / max(tok_s, 1.0)) * EVAL_RESERVE_SAFETY + export_reserve
            work_s = max(0.0, deadline_s - t_teacher_start - est_eval)
            return TEACHER_BUDGET_FRAC * work_s

        teacher_budget = _teacher_budget
    teacher = teacher_prepass(
        model,
        data.train_lessons,
        cfg.loss.topk,
        teacher_name,
        fp,
        work / "teacher_topk.safetensors",
        progress=_progress_cb(emitter, "teacher", every=max(1, len(data.train_lessons) // 50)),
        should_stop=opts.stop,
        budget_s=teacher_budget,
        min_examples=min_teacher_examples,
        clock=opts.clock,
    )
    if teacher_name == TEACHER:
        model.delete_adapter(TEACHER)
        model.set_adapter(CANDIDATE)
    memory_guard.release_gpu_cache()

    # -- training ------------------------------------------------------------------------------
    active_lessons = [ex for ex in data.train_lessons if ex.id in teacher]
    params = LossParams(
        gamma=cfg.loss.gamma,
        beta=cfg.loss.beta,
        future_window=cfg.loss.future_window,
        edge_mask=cfg.loss.edge_mask,
        signal_top_frac=cfg.loss.signal_top_frac,
        random_frac=cfg.loss.random_frac,
    )
    trainer = Trainer(
        model,
        active_lessons,
        data.anchors,
        teacher,
        params=params,
        lr=cfg.optim.lr,
        warmup_frac=cfg.optim.warmup_frac,
        grad_clip=cfg.optim.grad_clip,
        effective_batch=cfg.optim.effective_batch,
        anchor_frac=cfg.loss.anchor_frac,
        seed=cfg.seed,
        checkpointer=checkpointer,
        stop=opts.stop,
        on_metric=lambda n, v, s: emitter.metric(n, v, s),
        on_progress=lambda d, t: emitter.progress("training", 100.0 * d / max(1, t), f"step {d}/{t}"),
        clock=opts.clock,
    )
    emitter.progress("training", 0.0, f"{len(active_lessons)} lessons, {len(data.anchors)} anchors")
    result = trainer.train(
        TrainPlan(
            max_steps=opts.max_steps,
            deadline_s=deadline_s,
            reserve_fn=eval_reserve_seconds(
                eval_tokens,
                export_reserve,
                eval_tok_per_s=teacher.forward_tok_per_s,
                safety=EVAL_RESERVE_SAFETY,
            ),
        )
    )
    emitter.progress("training", 100.0, f"{result.steps} steps ({result.stop_reason})")
    if result.nonfinite_steps:
        emitter.error(f"{result.nonfinite_steps} training steps had non-finite values and were skipped", fatal=False)
    return result


__all__ = ["Interrupted", "RunError", "RunOptions", "RunOutcome", "run"]
