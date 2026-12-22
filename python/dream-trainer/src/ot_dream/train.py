"""Time-boxed training loop (spec §4.7.3 "Run", §4.7.4 steps 2-9, §4.7.1 Wake).

* One optimizer step = ``effective_batch`` sequences accumulated one at a time (micro-batch 1, no
  padding; sequences are up to 8K tokens).
* 25% of steps are anchor-replay steps (``KL(p_s‖p_base)``, base = adapter disabled, no grad);
  the rest are lesson steps (distillation against the cached teacher top-k).
* ``τ`` (the JS median at step 0) is calibrated before the first optimizer step with a no-grad pass
  over the lesson sequences step 0 would see, so it is set even when step 0 is an anchor step.
* AdamW, lr 1e-4, 3% warmup then cosine, grad clip 1.0. A step whose loss or gradient norm is not
  finite is skipped (no optimizer update); several in a row abort the run.
* The run gets a wall-clock deadline. The first 5 steps are timed; the remaining step budget is then
  sized to finish training before ``deadline - reserve`` where the reserve covers the likelihood
  evals (estimated from the measured throughput) and the GGUF export.
* SIGTERM (the user woke the box) or a memory-watchdog trip stops within one micro-batch, saves a
  checkpoint and raises :class:`Interrupted`. A later run with the same output adapter resumes it.
  When training finishes, the checkpoint is marked ``trained``: a run stopped later (evals, export)
  resumes straight at the evals.
"""

from __future__ import annotations

import _thread
import json
import logging
import math
import os
import random
import threading
import time
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import torch

from .data import AnchorExample, LessonExample
from .loss import LossParams, TauState, anchor_loss, distill_loss, masked_disagreement
from .memory_guard import GPU_CACHE_FLUSH_SLACK_BYTES, release_gpu_cache
from .modeling import CANDIDATE, active_adapter, span_logits, trainable_parameters
from .teacher import Interrupted, TeacherCache

log = logging.getLogger("ot_dream.train")

#: Steps timed before the step budget is fixed (§4.7.1: "sizes its steps after measuring the first 5").
MEASURE_STEPS = 5
#: Upper bound on passes over the night's lessons; the deadline usually binds first.
MAX_EPOCHS = 3
#: Periodic checkpoint interval, so a crash loses at most this much work.
CHECKPOINT_EVERY_S = 15 * 60
#: Forward-only scoring costs about 1/4 of a checkpointed training step per token
#: (forward + recomputed forward + backward ≈ 4 forwards).
EVAL_COST_RATIO = 0.25
EVAL_SAFETY = 1.25
#: Consecutive optimizer steps with a non-finite loss or gradient norm before the run is aborted.
MAX_NONFINITE_STEPS = 3


class NonFiniteError(RuntimeError):
    """Training diverged: repeated non-finite losses or gradients."""


class AbortPhase(BaseException):
    """Raised by a stop request inside :meth:`StopFlags.abortable`; converted to :class:`Interrupted` there.

    A ``BaseException`` (like ``KeyboardInterrupt``) on purpose: transformers wraps every weight
    conversion and quantisation op of ``from_pretrained`` in ``except Exception`` (it logs the error,
    skips the parameter and keeps loading), which would swallow an ordinary exception and let the
    whole ~100 GB load run to the end.
    """

    def __init__(self, where: str) -> None:
        super().__init__(where)
        self.where = where


class StopFlags:
    """Cooperative stop: SIGTERM handler, memory watchdog and tests set it.

    Most phases poll it between units of work. Inside :meth:`abortable` (model loading, where there is
    nothing to save and no safe point to poll) a request made on the main thread, which is where
    signal handlers run, raises at once instead. A request from another thread (the memory watchdog)
    during an abortable phase wakes the main thread through ``wake_signal``: the CLI sets it to the
    signal its handler is installed for, and :func:`_thread.interrupt_main` then runs that handler on
    the main thread, which re-enters :meth:`request` there and aborts the phase.
    """

    def __init__(self) -> None:
        self._event = threading.Event()
        self.reason: str | None = None
        self.extra: list[Callable[[], str | None]] = []
        self._abortable: str | None = None
        #: Signal whose Python handler calls :meth:`request` (set by ``cli.install_sigterm``).
        self.wake_signal: int | None = None

    def request(self, reason: str) -> None:
        if not self._event.is_set():
            self.reason = reason
            self._event.set()
        where = self._abortable
        if where is None:
            return
        if threading.current_thread() is threading.main_thread():
            self._abortable = None
            raise AbortPhase(where)
        if self.wake_signal is not None:
            # Simulates the signal on the main thread (no real signal is sent): its handler runs at the
            # next bytecode boundary and raises there. A no-op when the handler is not a Python one.
            _thread.interrupt_main(self.wake_signal)

    def __call__(self) -> bool:
        if self._event.is_set():
            return True
        for probe in self.extra:
            reason = probe()
            if reason:
                self.request(reason)
                return True
        return False

    def interrupted(self, where: str, saved: str | None = None) -> Interrupted:
        return Interrupted(f"{self.reason or 'stop requested'} {where}", saved)

    def check(self, where: str, saved: str | None = None) -> None:
        """Raise :class:`Interrupted` if a stop was requested."""
        if self():
            raise self.interrupted(where, saved)

    @contextmanager
    def abortable(self, where: str) -> Iterator[None]:
        """A phase that a stop request aborts at once (nothing to save).

        Whatever escapes the phase once a stop was requested becomes :class:`Interrupted`: a library
        may turn the abort into an error of its own (transformers reports skipped parameters as a
        ``RuntimeError`` at the end of the load), and that is still the stop, not a failure.
        """
        self.check(where)
        try:
            self._abortable = where
            yield
        except Interrupted:
            raise
        except AbortPhase as e:
            raise self.interrupted(e.where) from None
        except (Exception, KeyboardInterrupt) as e:
            if self._event.is_set():
                raise self.interrupted(where) from e
            raise
        finally:
            self._abortable = None
        self.check(where)


class Schedule:
    """Linear warmup then cosine decay to 0 over ``total`` optimizer steps."""

    def __init__(self, lr: float, warmup_frac: float, total: int) -> None:
        self.lr = lr
        self.warmup_frac = warmup_frac
        self.total = max(1, total)

    def set_total(self, total: int) -> None:
        self.total = max(1, total)

    @property
    def warmup(self) -> int:
        return max(1, math.ceil(self.warmup_frac * self.total))

    def __call__(self, step: int) -> float:
        w = self.warmup
        if step < w:
            return self.lr * (step + 1) / w
        span = max(1, self.total - w)
        progress = min(1.0, (step - w) / span)
        return self.lr * 0.5 * (1.0 + math.cos(math.pi * progress))


@dataclass
class TrainPlan:
    max_steps: int | None = None  # hard cap (doctor / tests)
    deadline_s: float | None = None  # unix seconds; training must leave ``reserve`` before it
    reserve_fn: Callable[[float], float] = lambda tok_per_s: 0.0


@dataclass
class TrainResult:
    steps: int
    train_loss: float | None
    wall_s: float
    stop_reason: str
    lesson_steps: int = 0
    anchor_steps: int = 0
    nonfinite_steps: int = 0
    losses: list[float] = field(default_factory=list)

    def summary(self) -> dict[str, Any]:
        """What the ``trained`` checkpoint keeps (everything but the per-step losses)."""
        out = asdict(self)
        out.pop("losses")
        return out

    @classmethod
    def from_summary(cls, data: dict[str, Any]) -> TrainResult:
        fields = {k: data[k] for k in ("steps", "train_loss", "wall_s", "stop_reason") if k in data}
        extra = {k: int(data.get(k, 0)) for k in ("lesson_steps", "anchor_steps", "nonfinite_steps")}
        return cls(**fields, **extra)


def data_cap_steps(n_lessons: int, n_anchors: int, effective_batch: int, anchor_frac: float) -> int:
    if n_lessons == 0:
        return 0
    lesson_steps = math.ceil(MAX_EPOCHS * n_lessons / effective_batch)
    frac = anchor_frac if n_anchors else 0.0
    return max(1, math.ceil(lesson_steps / max(1e-6, 1.0 - frac)))


def eval_reserve_seconds(
    eval_tokens: int,
    export_s: float,
    *,
    eval_tok_per_s: float | None = None,
    safety: float = EVAL_SAFETY,
) -> Callable[[float], float]:
    def reserve(train_tok_per_s: float) -> float:
        est_tok_s = train_tok_per_s / EVAL_COST_RATIO if train_tok_per_s > 0 else 0.0
        if eval_tok_per_s is not None and eval_tok_per_s > 0:
            est_tok_s = max(est_tok_s, eval_tok_per_s)
        if est_tok_s <= 0:
            return export_s
        return eval_tokens / est_tok_s * safety + export_s

    return reserve


class _Cycler:
    """Endless shuffled passes over a list, seeded."""

    def __init__(self, items: Sequence[Any], rng: random.Random) -> None:
        self.items = list(items)
        self.rng = rng
        self.order: list[int] = []

    def _refill(self) -> None:
        if not self.order:
            self.order = list(range(len(self.items)))
            self.rng.shuffle(self.order)

    def next(self) -> Any:
        self._refill()
        return self.items[self.order.pop()]

    def peek(self, n: int) -> list[Any]:
        """Up to ``n`` of the next items in the order :meth:`next` returns them, without consuming any."""
        self._refill()
        return [self.items[i] for i in reversed(self.order[-n:])]


def _rng_state(rng: random.Random) -> list[Any]:
    version, internal, gauss = rng.getstate()
    return [version, list(internal), gauss]


def _set_rng_state(rng: random.Random, state: list[Any]) -> None:
    rng.setstate((state[0], tuple(state[1]), state[2]))


class Checkpointer:
    """Adapter weights + optimizer + loop state under ``<work>/checkpoint``."""

    def __init__(self, directory: Path, run_key: str) -> None:
        self.dir = directory
        self.run_key = run_key

    @property
    def state_path(self) -> Path:
        return self.dir / "state.json"

    def save(self, model: Any, optimizer: torch.optim.Optimizer | None, state: dict[str, Any]) -> None:
        from peft import get_peft_model_state_dict
        from safetensors.torch import save_file

        self.dir.mkdir(parents=True, exist_ok=True)
        weights = {
            k: v.detach().cpu().contiguous()
            for k, v in get_peft_model_state_dict(model, adapter_name=CANDIDATE).items()
        }
        save_file(weights, str(self.dir / "adapter.safetensors.tmp"))
        if optimizer is not None:
            torch.save(optimizer.state_dict(), self.dir / "optimizer.pt.tmp")
        os.replace(self.dir / "adapter.safetensors.tmp", self.dir / "adapter.safetensors")
        if optimizer is not None:
            os.replace(self.dir / "optimizer.pt.tmp", self.dir / "optimizer.pt")
        tmp = self.dir / "state.json.tmp"
        tmp.write_text(json.dumps({"run_key": self.run_key, **state}))
        os.replace(tmp, self.state_path)
        log.info("checkpoint saved at step %s%s", state.get("step"), " (trained)" if state.get("trained") else "")

    def peek(self) -> dict[str, Any] | None:
        """The saved loop state if it belongs to this run, without touching the model."""
        if not self.state_path.exists():
            return None
        try:
            state = json.loads(self.state_path.read_text())
        except (OSError, json.JSONDecodeError) as e:
            log.warning("ignoring unreadable checkpoint: %s", e)
            return None
        if not isinstance(state, dict) or state.get("run_key") != self.run_key:
            log.info("checkpoint belongs to another run; starting fresh")
            return None
        if not (self.dir / "adapter.safetensors").is_file():
            log.warning("checkpoint state without adapter weights; starting fresh")
            return None
        return state

    def load_weights(self, model: Any) -> None:
        from peft import set_peft_model_state_dict
        from safetensors.torch import load_file

        set_peft_model_state_dict(model, load_file(str(self.dir / "adapter.safetensors")), adapter_name=CANDIDATE)

    def load(self, model: Any, optimizer: torch.optim.Optimizer) -> dict[str, Any] | None:
        state = self.peek()
        if state is None:
            return None
        self.load_weights(model)
        if not state.get("trained"):
            optimizer.load_state_dict(torch.load(self.dir / "optimizer.pt", weights_only=True))
        log.info("resumed from checkpoint at step %s", state.get("step"))
        return state

    def save_trained(self, model: Any, result: TrainResult) -> None:
        """Mark training finished: a rerun skips training and resumes at the evals."""
        self.save(model, None, {"step": result.steps, "trained": True, "result": result.summary()})
        stale = self.dir / "optimizer.pt"
        if stale.exists():
            stale.unlink()

    def clear(self) -> None:
        for name in ("adapter.safetensors", "optimizer.pt", "state.json"):
            p = self.dir / name
            if p.exists():
                p.unlink()


class Trainer:
    def __init__(
        self,
        model: Any,
        lessons: Sequence[LessonExample],
        anchors: Sequence[AnchorExample],
        teacher: TeacherCache,
        *,
        params: LossParams,
        lr: float,
        warmup_frac: float,
        grad_clip: float,
        effective_batch: int,
        anchor_frac: float,
        seed: int,
        checkpointer: Checkpointer | None = None,
        stop: StopFlags | None = None,
        on_metric: Callable[[str, float, int], None] = lambda n, v, s: None,
        on_progress: Callable[[int, int], None] = lambda done, total: None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if not lessons:
            raise ValueError("no training lessons")
        missing = [ex.id for ex in lessons if ex.id not in teacher]
        if missing:
            raise ValueError(f"teacher cache lacks {len(missing)} lessons, e.g. {missing[0]}")
        self.model = model
        self.lessons = list(lessons)
        self.anchors = list(anchors)
        self.teacher = teacher
        self.params = params
        self.grad_clip = grad_clip
        self.effective_batch = max(1, effective_batch)
        self.anchor_frac = anchor_frac if self.anchors else 0.0
        self.seed = seed
        self.checkpointer = checkpointer
        self.stop = stop or StopFlags()
        self.on_metric = on_metric
        self.on_progress = on_progress
        self.clock = clock

        self.params_list = trainable_parameters(model)
        if not self.params_list:
            raise ValueError("the candidate adapter has no trainable parameters")
        self.optimizer = torch.optim.AdamW(self.params_list, lr=lr)
        self.schedule = Schedule(lr, warmup_frac, 1)
        self.tau = TauState()
        self.py_rng = random.Random(seed)
        self.torch_gen = torch.Generator().manual_seed(seed)
        self.lesson_cycle = _Cycler(self.lessons, random.Random(seed + 1))
        self.anchor_cycle = _Cycler(self.anchors, random.Random(seed + 2)) if self.anchors else None
        self.step = 0

    # -- τ -------------------------------------------------------------------------------------

    def calibrate_tau(self) -> float:
        """``τ`` = median masked ``d`` of the untrained candidate over the next ``effective_batch`` lessons.

        These are exactly the sequences of the first lesson step (the lesson order is drawn from its own
        RNG and only advanced by lesson micro-batches), whether or not step 0 is an anchor step.
        """
        was_training = self.model.training
        self.model.eval()
        d_values: list[torch.Tensor] = []
        try:
            with torch.no_grad():
                for ex in self.lesson_cycle.peek(self.effective_batch):
                    self.stop.check("while calibrating τ")
                    entry = self.teacher.get(ex.id)
                    logits = span_logits(self.model, ex.student)
                    d_values.append(
                        masked_disagreement(logits, entry.idx, entry.logp, entry.other, self.params.edge_mask)
                    )
        finally:
            self.model.train(was_training)
        try:
            tau = self.tau.calibrate(d_values)
        except ValueError as e:
            raise NonFiniteError(f"the untrained candidate produced no finite disagreement: {e}") from e
        log.info("τ calibrated at %.5f from %d lesson sequences", tau, len(d_values))
        return tau

    # -- micro-batches -----------------------------------------------------------------------

    def _lesson_micro(self, ex: LessonExample, scale: float) -> tuple[float, int, float] | None:
        entry = self.teacher.get(ex.id)
        logits = span_logits(self.model, ex.student)
        out = distill_loss(logits, entry.idx, entry.logp, entry.other, self.tau, self.params, self.torch_gen)
        if not torch.isfinite(out.loss.detach()):
            return None
        (out.loss * scale).backward()
        d_masked = out.d[out.mask]
        return float(out.loss.detach()), out.n_selected, float(d_masked.mean()) if d_masked.numel() else 0.0

    def _anchor_micro(self, ex: AnchorExample, scale: float) -> tuple[float, int] | None:
        with torch.no_grad(), active_adapter(self.model, None):
            base_logits = span_logits(self.model, ex.seq).detach()
        logits = span_logits(self.model, ex.seq)
        loss = anchor_loss(logits, base_logits, self.params.edge_mask)
        if not torch.isfinite(loss.detach()):
            return None
        (loss * scale).backward()
        return float(loss.detach()), ex.seq.span_len

    # -- state -------------------------------------------------------------------------------

    def _state(self, planned: int) -> dict[str, Any]:
        return {
            "step": self.step,
            "planned": planned,
            "tau": self.tau.tau,
            "tau_frozen": self.tau.frozen,
            "py_rng": _rng_state(self.py_rng),
            "lesson_rng": _rng_state(self.lesson_cycle.rng),
            "lesson_order": self.lesson_cycle.order,
            "anchor_rng": _rng_state(self.anchor_cycle.rng) if self.anchor_cycle else None,
            "anchor_order": self.anchor_cycle.order if self.anchor_cycle else None,
            "torch_gen": self.torch_gen.get_state().tolist(),
        }

    def _restore(self, state: dict[str, Any]) -> int:
        self.step = int(state["step"])
        if state.get("tau") is not None and (state.get("tau_frozen") or self.step > 0):
            self.tau = TauState(float(state["tau"]))
        _set_rng_state(self.py_rng, state["py_rng"])
        _set_rng_state(self.lesson_cycle.rng, state["lesson_rng"])
        self.lesson_cycle.order = list(state["lesson_order"])
        if self.anchor_cycle and state.get("anchor_rng"):
            _set_rng_state(self.anchor_cycle.rng, state["anchor_rng"])
            self.anchor_cycle.order = list(state["anchor_order"])
        self.torch_gen.set_state(torch.tensor(state["torch_gen"], dtype=torch.uint8))
        return int(state.get("planned") or 0)

    def _checkpoint(self, planned: int) -> str | None:
        if self.checkpointer is None:
            return None
        self.checkpointer.save(self.model, self.optimizer, self._state(planned))
        return f"checkpoint at step {self.step} saved"

    def _interrupt(self, planned: int) -> Interrupted:
        self.optimizer.zero_grad(set_to_none=True)
        saved = self._checkpoint(planned)
        return self.stop.interrupted("during training", saved)

    # -- loop --------------------------------------------------------------------------------

    def train(self, plan: TrainPlan) -> TrainResult:
        t0 = self.clock()
        cap = data_cap_steps(len(self.lessons), len(self.anchors), self.effective_batch, self.anchor_frac)
        if plan.max_steps is not None:
            cap = min(cap, plan.max_steps)
        planned = cap
        if self.checkpointer is not None:
            resumed = self.checkpointer.load(self.model, self.optimizer)
            if resumed is not None and resumed.get("trained"):
                log.info("training already finished in an earlier run; reusing its adapter")
                self.model.eval()
                return TrainResult.from_summary(resumed.get("result") or {"steps": resumed.get("step", 0)})
            if resumed is not None:
                previous_plan = self._restore(resumed)
                planned = min(cap, max(previous_plan, self.step)) if previous_plan else cap
        self.schedule.set_total(planned)
        if not self.tau.frozen:
            self.calibrate_tau()
            release_gpu_cache()
        self.on_metric("tau", float(self.tau.tau or 0.0), self.step)
        self.model.train()

        step_times: list[float] = []
        tokens_per_step: list[int] = []
        losses: list[float] = []
        lesson_steps = anchor_steps = nonfinite_steps = nonfinite_streak = 0
        last_ckpt = self.clock()
        stop_reason = "completed"
        # Re-measured after a resume too: the pace may differ from the interrupted run.
        budget_fixed = False

        while self.step < planned:
            if self.stop():
                raise self._interrupt(planned)
            if plan.deadline_s is not None and step_times:
                avg = sum(step_times) / len(step_times)
                tok_s = sum(tokens_per_step) / max(1e-9, sum(step_times))
                if self.clock() + avg + plan.reserve_fn(tok_s) > plan.deadline_s:
                    stop_reason = "deadline"
                    break

            is_anchor = self.anchor_cycle is not None and self.py_rng.random() < self.anchor_frac
            lr = self.schedule(self.step)
            for g in self.optimizer.param_groups:
                g["lr"] = lr
            scale = 1.0 / self.effective_batch
            ts = self.clock()
            step_loss = 0.0
            step_tokens = 0
            d_means: list[float] = []
            finite = True
            for _ in range(self.effective_batch):
                if self.stop():
                    raise self._interrupt(planned)
                if is_anchor:
                    assert self.anchor_cycle is not None
                    ex_a: AnchorExample = self.anchor_cycle.next()
                    res_a = self._anchor_micro(ex_a, scale)
                    if res_a is None:
                        finite = False
                        break
                    loss = res_a[0]
                    step_tokens += ex_a.seq.span_len + ex_a.seq.span_start
                else:
                    ex_l: LessonExample = self.lesson_cycle.next()
                    res_l = self._lesson_micro(ex_l, scale)
                    if res_l is None:
                        finite = False
                        break
                    loss, _n_sel, d_mean = res_l
                    d_means.append(d_mean)
                    step_tokens += len(ex_l.student.input_ids)
                step_loss += loss * scale
            grad_norm = torch.nn.utils.clip_grad_norm_(self.params_list, self.grad_clip) if finite else None
            if grad_norm is None or not torch.isfinite(grad_norm):
                # A NaN/inf here would poison every LoRA weight through AdamW: drop the step instead.
                self.optimizer.zero_grad(set_to_none=True)
                nonfinite_steps += 1
                nonfinite_streak += 1
                what = "loss" if grad_norm is None else "gradient norm"
                log.warning("step %d: non-finite %s; update skipped (%d in a row)", self.step, what, nonfinite_streak)
                self.on_metric("nonfinite_steps", nonfinite_steps, self.step)
                if nonfinite_streak >= MAX_NONFINITE_STEPS:
                    raise NonFiniteError(
                        f"training diverged: {nonfinite_streak} consecutive steps with a non-finite {what} "
                        f"at step {self.step}"
                    )
                continue
            nonfinite_streak = 0
            self.optimizer.step()
            self.optimizer.zero_grad(set_to_none=True)
            release_gpu_cache(GPU_CACHE_FLUSH_SLACK_BYTES)
            self.step += 1
            dt = max(1e-6, self.clock() - ts)
            losses.append(step_loss)
            if is_anchor:
                anchor_steps += 1
            else:
                lesson_steps += 1

            if len(step_times) < MEASURE_STEPS or not budget_fixed:
                step_times.append(dt)
                tokens_per_step.append(step_tokens)
            else:
                # Keep a moving window so the estimate tracks the real pace.
                step_times = [*step_times[1:], dt]
                tokens_per_step = [*tokens_per_step[1:], step_tokens]

            self.on_metric("train_loss", step_loss, self.step)
            self.on_metric("lr", lr, self.step)
            self.on_metric("grad_norm", float(grad_norm), self.step)
            self.on_metric("step_s", dt, self.step)
            if d_means:
                self.on_metric("js_mean", sum(d_means) / len(d_means), self.step)

            if not budget_fixed and len(step_times) >= MEASURE_STEPS and plan.deadline_s is not None:
                avg = sum(step_times) / len(step_times)
                tok_s = sum(tokens_per_step) / max(1e-9, sum(step_times))
                remaining = plan.deadline_s - plan.reserve_fn(tok_s) - self.clock()
                budget = self.step + max(0, int(remaining // avg))
                planned = max(self.step, min(cap, budget))
                self.schedule.set_total(planned)
                budget_fixed = True
                log.info("step budget fixed at %d (%.1fs/step, %.0f tok/s)", planned, avg, tok_s)
                self.on_metric("planned_steps", planned, self.step)
            self.on_progress(self.step, planned)

            if self.checkpointer is not None and self.clock() - last_ckpt >= CHECKPOINT_EVERY_S:
                self._checkpoint(planned)
                last_ckpt = self.clock()

        tail = losses[-10:]
        result = TrainResult(
            steps=self.step,
            train_loss=(sum(tail) / len(tail)) if tail else None,
            wall_s=self.clock() - t0,
            stop_reason=stop_reason,
            lesson_steps=lesson_steps,
            anchor_steps=anchor_steps,
            nonfinite_steps=nonfinite_steps,
            losses=losses,
        )
        if self.checkpointer is not None:
            self.checkpointer.save_trained(self.model, result)
        self.model.eval()
        return result
