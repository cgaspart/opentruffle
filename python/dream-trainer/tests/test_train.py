"""The training loop: τ calibration, non-finite steps, stop requests and the trained marker (§4.7.4)."""

from __future__ import annotations

import random
import threading
from pathlib import Path
from typing import Any

import pytest
import torch

from conftest import dataset_lines
from ot_dream.config import DATASET_RECORD
from ot_dream.data import prepare
from ot_dream.loss import LossParams
from ot_dream.modeling import CANDIDATE, attach_candidate, load_base_model, trainable_parameters
from ot_dream.targets import resolve_for_model
from ot_dream.teacher import Interrupted, teacher_prepass
from ot_dream.train import (
    MAX_NONFINITE_STEPS,
    Checkpointer,
    NonFiniteError,
    StopFlags,
    Trainer,
    TrainPlan,
    TrainResult,
)

K = 8
#: random.Random(1).random() is 0.134 < anchor_frac: step 0 is an anchor-replay step.
ANCHOR_FIRST_SEED = 1


@pytest.fixture(scope="module")
def data(tokenizer: Any) -> Any:
    records = [DATASET_RECORD.validate_python(line) for line in dataset_lines()]
    return prepare(records, tokenizer, max_len=1024, edge_mask=4)


@pytest.fixture
def make_trainer(tiny_base: Path, data: Any) -> Any:
    def make(seed: int = 7, anchor_frac: float = 0.25, **kw: Any) -> Trainer:
        torch.manual_seed(0)
        model = load_base_model(str(tiny_base), torch.device("cpu"), quantize=False)
        targets = resolve_for_model(model)
        peft = attach_candidate(model, list(targets.names), r=4, alpha=8, dropout=0.0, init_adapter_dir=None)
        teacher = teacher_prepass(peft, data.train_lessons, K, None, "fp")
        return Trainer(
            peft,
            data.train_lessons,
            data.anchors,
            teacher,
            params=LossParams(edge_mask=4),
            lr=1e-3,
            warmup_frac=0.0,
            grad_clip=1.0,
            effective_batch=2,
            anchor_frac=anchor_frac,
            seed=seed,
            **kw,
        )

    return make


def _lora_finite(trainer: Trainer) -> bool:
    return all(torch.isfinite(p).all() for p in trainable_parameters(trainer.model))


def test_tau_is_calibrated_when_step_zero_is_an_anchor_step(make_trainer: Any) -> None:
    assert random.Random(ANCHOR_FIRST_SEED).random() < 0.25
    metrics: list[tuple[str, float, int]] = []
    trainer = make_trainer(seed=ANCHOR_FIRST_SEED, on_metric=lambda n, v, s: metrics.append((n, v, s)))
    result = trainer.train(TrainPlan(max_steps=1))
    assert result.anchor_steps == 1 and result.lesson_steps == 0
    assert trainer.tau.frozen and trainer.tau.tau is not None and trainer.tau.tau > 0
    assert ("tau", trainer.tau.tau, 0) in metrics


def test_calibration_uses_the_first_lesson_steps_sequences(make_trainer: Any) -> None:
    trainer = make_trainer(anchor_frac=0.0)
    upcoming = [ex.id for ex in trainer.lesson_cycle.peek(2)]
    trainer.calibrate_tau()
    assert [trainer.lesson_cycle.next().id for _ in range(2)] == upcoming  # peek does not consume


def test_a_non_finite_loss_skips_the_update(make_trainer: Any) -> None:
    metrics: list[tuple[str, float, int]] = []
    trainer = make_trainer(anchor_frac=0.0, on_metric=lambda n, v, s: metrics.append((n, v, s)))
    real = trainer._lesson_micro
    calls = {"n": 0}

    def flaky(ex: Any, scale: float) -> Any:
        calls["n"] += 1
        return None if calls["n"] == 1 else real(ex, scale)

    trainer._lesson_micro = flaky  # type: ignore[method-assign]
    result = trainer.train(TrainPlan(max_steps=2))
    assert result.steps == 2 and result.nonfinite_steps == 1
    assert ("nonfinite_steps", 1, 0) in metrics
    assert all(v == v for n, v, _ in metrics if n == "train_loss")  # no NaN reported as a loss
    assert _lora_finite(trainer)


def test_a_non_finite_gradient_skips_the_update(make_trainer: Any) -> None:
    trainer = make_trainer(anchor_frac=0.0)
    real = trainer._lesson_micro
    calls = {"n": 0}

    def poison(ex: Any, scale: float) -> Any:
        out = real(ex, scale)
        calls["n"] += 1
        if calls["n"] == 1:
            p = trainer.params_list[0]
            p.grad = torch.full_like(p, float("nan"))
        return out

    trainer._lesson_micro = poison  # type: ignore[method-assign]
    before = [p.detach().clone() for p in trainer.params_list]
    result = trainer.train(TrainPlan(max_steps=1))
    assert result.steps == 1 and result.nonfinite_steps == 1
    assert _lora_finite(trainer)
    assert any(not torch.equal(a, b) for a, b in zip(before, trainer.params_list, strict=True))


def test_repeated_non_finite_steps_abort(make_trainer: Any) -> None:
    trainer = make_trainer(anchor_frac=0.0)
    trainer._lesson_micro = lambda ex, scale: None  # type: ignore[method-assign]
    with pytest.raises(NonFiniteError, match=f"{MAX_NONFINITE_STEPS} consecutive steps with a non-finite loss"):
        trainer.train(TrainPlan(max_steps=5))
    assert trainer.step == 0 and _lora_finite(trainer)


def test_trained_marker_short_circuits_a_rerun(make_trainer: Any, tmp_path: Path) -> None:
    ckpt = Checkpointer(tmp_path / "ckpt", "night|a1|fp")
    trainer = make_trainer(anchor_frac=0.0, checkpointer=ckpt)
    result = trainer.train(TrainPlan(max_steps=2))
    state = ckpt.peek()
    assert state is not None and state["trained"] is True and state["step"] == 2
    assert TrainResult.from_summary(state["result"]).steps == 2
    trained = {n: p.detach().clone() for n, p in trainer.model.named_parameters() if f".{CANDIDATE}." in n}

    again = make_trainer(anchor_frac=0.0, checkpointer=ckpt)
    calls = {"n": 0}

    def must_not_run(ex: Any, scale: float) -> Any:
        calls["n"] += 1
        raise AssertionError("a trained checkpoint must not train again")

    again._lesson_micro = must_not_run  # type: ignore[method-assign]
    rerun = again.train(TrainPlan(max_steps=2))
    assert rerun.steps == result.steps and rerun.train_loss == pytest.approx(result.train_loss)
    for n, p in again.model.named_parameters():
        if n in trained:
            assert torch.equal(p, trained[n])
    # A different run key (another night or dataset) ignores the checkpoint.
    assert Checkpointer(tmp_path / "ckpt", "night|a1|other").peek() is None


def test_stop_during_training_checkpoints(make_trainer: Any, tmp_path: Path) -> None:
    ckpt = Checkpointer(tmp_path / "ckpt", "k")
    stop = StopFlags()
    trainer = make_trainer(
        anchor_frac=0.0,
        checkpointer=ckpt,
        stop=stop,
        on_metric=lambda n, v, s: stop.request("received SIGTERM") if n == "train_loss" else None,
    )
    with pytest.raises(Interrupted) as info:
        trainer.train(TrainPlan(max_steps=3))
    assert info.value.describe() == "received SIGTERM during training; checkpoint at step 1 saved"
    state = ckpt.peek()
    assert state is not None and state["step"] == 1 and not state.get("trained") and state["tau_frozen"]


def test_abortable_raises_on_the_main_thread_only() -> None:
    stop = StopFlags()
    phase = stop.abortable("while loading the base model")
    with pytest.raises(Interrupted, match="received SIGTERM while loading the base model"), phase:
        stop.request("received SIGTERM")
        raise AssertionError("unreachable: the request raises inside the phase")

    stop = StopFlags()
    errors: list[BaseException] = []

    def from_thread() -> None:
        try:
            stop.request("memory watchdog")
        except BaseException as e:  # pragma: no cover - the assertion below reports it
            errors.append(e)

    with pytest.raises(Interrupted, match="memory watchdog while loading"), stop.abortable("while loading"):
        t = threading.Thread(target=from_thread)
        t.start()
        t.join()
        assert errors == []  # a watchdog thread only sets the flag ...
    # ... and the phase's exit check raises on the main thread.
    stop = StopFlags()
    stop.request("outside")  # no abortable phase: just a flag
    assert stop() and stop.reason == "outside"


def test_abort_is_not_swallowed_by_except_exception() -> None:
    """Libraries that catch ``Exception`` around each step of a load (transformers' conversion-error
    wrapper) must not swallow the abort, nor turn it into a failure of their own."""
    stop = StopFlags()
    reached: list[int] = []

    def library_load() -> None:
        errors = []
        for i in range(3):
            try:
                if i == 1:
                    stop.request("received SIGTERM")
                reached.append(i)
            except Exception as e:  # pragma: no cover - the abort is a BaseException
                errors.append(e)
        if errors:  # pragma: no cover
            raise RuntimeError("We encountered some issues during automatic conversion of the weights")

    phase = stop.abortable("while loading the base model")
    with pytest.raises(Interrupted, match="received SIGTERM while loading the base model") as info, phase:
        library_load()
    assert reached == [0] and info.value.saved is None


def test_an_error_escaping_a_stopped_phase_is_the_stop() -> None:
    stop = StopFlags()

    def from_thread() -> None:
        stop.request("memory usage 91.0 GiB reached 95% of the 96.0 GiB limit")

    with pytest.raises(Interrupted, match=r"memory usage .* while loading") as info, stop.abortable("while loading"):
        t = threading.Thread(target=from_thread)
        t.start()
        t.join()
        raise RuntimeError("We encountered some issues during automatic conversion of the weights")
    assert isinstance(info.value.__cause__, RuntimeError)
    # Without a stop request an error is an error.
    with pytest.raises(RuntimeError, match="conversion"), StopFlags().abortable("while loading"):
        raise RuntimeError("conversion")


def test_sigterm_aborts_the_real_nf4_load(tiny_base: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A stop inside transformers' quantise op (run under ``log_conversion_errors``) aborts the load."""
    from ot_dream.quant import Nf4Experts

    stop = StopFlags()
    calls = {"n": 0}
    original = Nf4Experts.quantize_

    def quantize_(self: Any, name: str, weight: torch.Tensor) -> Any:
        calls["n"] += 1
        if calls["n"] == 1:
            stop.request("received SIGTERM")
        return original(self, name, weight)

    monkeypatch.setattr(Nf4Experts, "quantize_", quantize_)
    monkeypatch.setenv("OT_DREAM_DTYPE", "bf16")
    phase = stop.abortable("while loading the base model")
    with pytest.raises(Interrupted, match="received SIGTERM while loading the base model") as info, phase:
        load_base_model(str(tiny_base), torch.device("cpu"), quantize=True)
    assert calls["n"] == 1  # aborted at the first expert tensor, not after the whole load
    assert info.value.saved is None
