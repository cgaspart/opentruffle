"""End to end on CPU with the tiny Qwen3.5-MoE: teacher → 3 training steps → evals → save → GGUF.

The GGUF step runs the real subprocess invocation against ``tests/fixtures/fake_llama_cpp`` (a
stand-in converter with the same CLI that writes a genuine LoRA GGUF); ``test_export_gguf.py`` runs
the real llama.cpp converter when ``OT_LLAMA_CPP_DIR`` points at a checkout.
"""

from __future__ import annotations

import io
import json
import math
import signal
import time
from pathlib import Path
from typing import Any

import jsonschema
import numpy as np
import pytest
import torch
from safetensors.torch import load_file

from conftest import FAKE_LLAMA_CPP, FIXTURES, write_night
from ot_dream import cli, evals_likelihood, pipeline
from ot_dream.config import AnchorRecord, load_config, load_dataset
from ot_dream.data import TokenSeq
from ot_dream.evals_likelihood import EvalTask, Scores, Unit
from ot_dream.memory_guard import MemoryWatchdog
from ot_dream.pipeline import NONFINITE_SENTINEL, RunError, RunOptions, run, with_bundled_anchors
from ot_dream.protocol import Emitter
from ot_dream.teacher import Interrupted, TeacherCache
from ot_dream.train import StopFlags
from pack_fixture import SMALL_N


def _run(config: Path, buf: io.StringIO | None = None, **kw: Any) -> tuple[Any, list[dict[str, Any]]]:
    buf = buf if buf is not None else io.StringIO()
    kw.setdefault("llama_cpp_dir", str(FAKE_LLAMA_CPP))
    opts = RunOptions(watchdog=None, **kw)
    out = run(load_config(config), Emitter(buf), opts)
    return out, _lines(buf)


def _lines(buf: io.StringIO) -> list[dict[str, Any]]:
    return [json.loads(line) for line in buf.getvalue().splitlines()]


def _stop_when(buf: io.StringIO, needle: str) -> StopFlags:
    """A StopFlags that reports SIGTERM once ``needle`` has appeared on the trainer's stdout."""
    stop = StopFlags()
    stop.extra.append(lambda: "received SIGTERM" if needle in buf.getvalue() else None)
    return stop


def _validate_lines(lines: list[dict[str, Any]], schemas: dict[str, Any]) -> None:
    v = jsonschema.Draft202012Validator(schemas["trainer-line"])
    for line in lines:
        v.validate(line)


@pytest.fixture(scope="module")
def first_night(tmp_path_factory: pytest.TempPathFactory, tiny_base: Path, eval_pack: Path) -> dict[str, Any]:
    root = tmp_path_factory.mktemp("night1")
    cfg = write_night(root, tiny_base, pack=eval_pack)
    out, lines = _run(cfg, max_steps=3)
    return {"root": root, "config": cfg, "outcome": out, "lines": lines}


def test_three_step_train_save_convert(first_night: dict[str, Any], schemas: dict[str, Any]) -> None:
    root: Path = first_night["root"]
    adapter = root / "adapters" / "a1"
    assert sorted(p.name for p in adapter.iterdir()) == [
        "adapter.gguf",
        "adapter_config.json",
        "adapter_model.safetensors",
        "lessons.jsonl",
        "metrics.json",
    ]
    metrics = json.loads((adapter / "metrics.json").read_text())
    jsonschema.validate(metrics, schemas["trainer-metrics"])
    assert metrics["steps"] == 3
    assert metrics["gguf_path"] == str(adapter / "adapter.gguf")
    assert metrics["adapter_dir"] == str(adapter)
    assert metrics["scored_tokens"] > 0 and metrics["peak_mem_gb"] > 0
    assert metrics["consolidation"] is False
    assert "train_loss" in metrics and metrics["train_loss"] >= 0

    cfg = json.loads((adapter / "adapter_config.json").read_text())
    assert cfg["r"] == 4 and cfg["lora_alpha"] == 8
    weights = load_file(str(adapter / "adapter_model.safetensors"))
    # PEFT may store target_modules as a minimal suffix set; the adapted modules are what count.
    adapted = {k.removeprefix("base_model.model.").removesuffix(".lora_A.weight") for k in weights if "lora_A" in k}
    assert adapted == set(first_night["outcome"].targets)
    b = [v for k, v in weights.items() if "lora_B" in k]
    assert b and any(t.abs().sum() > 0 for t in b), "training must move lora_B away from its zero init"
    assert not any(".experts" in k or "embed" in k or "lm_head" in k for k in weights)

    lessons = [json.loads(line) for line in (adapter / "lessons.jsonl").read_text().splitlines()]
    assert {e["lesson_id"] for e in lessons} == {f"L{i}" for i in range(8)}


def test_teacher_cache_written(first_night: dict[str, Any]) -> None:
    cache = TeacherCache.load(first_night["root"] / "work" / "teacher_topk.safetensors")
    assert len(cache) == 6 and cache.k == 64
    entry = cache.get("lesson-0")
    assert entry.idx.shape[1] == 64 and entry.logp.shape == entry.idx.shape
    mass = entry.logp.exp().sum(-1) + entry.other.exp()
    torch.testing.assert_close(mass, torch.ones_like(mass), atol=1e-4, rtol=0)


def test_evals_file_has_every_metric(first_night: dict[str, Any], schemas: dict[str, Any]) -> None:
    evals = json.loads((first_night["root"] / "work" / "evals.json").read_text())
    jsonschema.validate(evals, schemas["trainer-evals"])
    likelihood = {r["metric"]: r for r in evals["likelihood"]}
    assert len(likelihood) == 15
    assert {r["metric"] for r in evals["personalization"]} == {"gold_ppl", "preference_margin", "authorship_margin"}
    # The dataset's 2 held-out user turns are too few to judge on, so the pack's items are scored.
    assert likelihood["multiturn_chat_ppl"]["n"] == SMALL_N
    for r in evals["likelihood"] + evals["personalization"]:
        assert r["delta"] == pytest.approx(r["candidate"] - r["best"])
        assert r["se"] >= 0
    assert 0 <= likelihood["mmlu_pro"]["candidate"] <= 100
    assert likelihood["fineweb_edu_ppl"]["candidate"] > 1


def test_stdout_protocol(first_night: dict[str, Any], schemas: dict[str, Any]) -> None:
    lines = first_night["lines"]
    _validate_lines(lines, schemas)
    assert lines[-1]["type"] == "done"
    assert lines[-1]["metrics"]["steps"] == 3
    phases = [line["phase"] for line in lines if line["type"] == "progress"]
    for phase in ("teacher", "training", "evals_likelihood", "converting"):
        assert phase in phases
    # Phases run in order.
    firsts = [phases.index(p) for p in ("teacher", "training", "evals_likelihood", "converting")]
    assert firsts == sorted(firsts)
    losses = [line for line in lines if line["type"] == "metric" and line["name"] == "train_loss"]
    assert [m["step"] for m in losses] == [1, 2, 3]
    evals = [line for line in lines if line["type"] == "eval"]
    assert len(evals) == 18
    # Personalization first: the only metrics that can promote are scored before the deadline bites.
    assert [e["result"]["kind"] for e in evals[:3]] == ["personalization"] * 3
    assert not [line for line in lines if line["type"] == "error" and line["fatal"]]


def test_tau_is_calibrated_before_the_first_step(first_night: dict[str, Any]) -> None:
    taus = [line for line in first_night["lines"] if line["type"] == "metric" and line["name"] == "tau"]
    assert len(taus) == 1 and taus[0]["value"] > 0 and taus[0]["step"] == 0


def test_bundled_anchors_come_from_the_pack(eval_pack: Path) -> None:
    records = load_dataset(FIXTURES / "dataset.jsonl")
    buf = io.StringIO()
    # The dataset brings its own bundled anchors: nothing is added.
    assert with_bundled_anchors(records, str(eval_pack), Emitter(buf)) == records
    own = [r for r in records if not (isinstance(r, AnchorRecord) and r.source == "bundled")]
    # Without them, the pack's 3 chat + 3 tool anchors are appended for anchor replay.
    out = with_bundled_anchors(own, str(eval_pack), Emitter(buf))
    added = out[len(own) :]
    assert out[: len(own)] == own and len(added) == 2 * SMALL_N
    assert all(isinstance(r, AnchorRecord) and r.source == "bundled" for r in added)
    assert {"type": "metric", "name": "bundled_anchors", "value": 2 * SMALL_N} in _lines(buf)
    # No pack: anchor replay keeps the user's anchors and says why the generic ones are missing.
    buf = io.StringIO()
    assert with_bundled_anchors(own, str(eval_pack / "nope"), Emitter(buf)) == own
    (line,) = _lines(buf)
    assert line["type"] == "error" and not line["fatal"] and "no bundled anchors" in line["message"]


def test_too_few_items_are_flagged(first_night: dict[str, Any]) -> None:
    notes = [line["message"] for line in first_night["lines"] if line["type"] == "error"]
    assert any("gold_ppl" in m and "too few to judge" in m for m in notes)
    assert any("wikitext_ppl" in m and "too few to check for regressions" in m for m in notes)
    evals = json.loads((first_night["root"] / "work" / "evals.json").read_text())
    # Likelihood metrics fail closed on < MIN_JUDGE_ITEMS; personalization metrics never promote.
    assert all(r["regressed"] and not r["improved"] for r in evals["likelihood"])
    assert all(not r["improved"] and not r["regressed"] for r in evals["personalization"])


def test_continual_night_from_the_active_adapter(
    first_night: dict[str, Any], tiny_base: Path, eval_pack: Path, tmp_path: Path, schemas: dict[str, Any]
) -> None:
    active = str(first_night["root"] / "adapters" / "a1")
    cfg = write_night(
        tmp_path,
        tiny_base,
        pack=eval_pack,
        adapter_id="a2",
        init=active,
        teacher=active,
        best=active,
        evals={"pack_dir": str(eval_pack), "metrics": ["mmlu_pro", "wikitext_ppl"], "bootstrap": 50},
    )
    out, lines = _run(cfg, max_steps=2)
    _validate_lines(lines, schemas)
    assert out.metrics.steps == 2
    evals = json.loads((tmp_path / "work" / "evals.json").read_text())
    assert [r["metric"] for r in evals["likelihood"]] == ["mmlu_pro", "wikitext_ppl"]
    new = load_file(str(tmp_path / "adapters" / "a2" / "adapter_model.safetensors"))
    old = load_file(str(Path(active) / "adapter_model.safetensors"))
    assert new.keys() == old.keys()
    assert any(not torch.equal(new[k], old[k]) for k in new)


def test_sigterm_checkpoints_and_resume_finishes(tiny_base: Path, tmp_path: Path) -> None:
    cfg = write_night(tmp_path, tiny_base, pack=None, export={"gguf": False})
    buf = io.StringIO()
    with pytest.raises(Interrupted, match="SIGTERM") as info:
        _run(cfg, buf, max_steps=3, stop=_stop_when(buf, '"train_loss"'), run_evals=False)
    assert info.value.describe().endswith("checkpoint at step 1 saved")
    state = json.loads((tmp_path / "work" / "checkpoint" / "state.json").read_text())
    assert state["step"] == 1 and not state.get("trained")
    assert not (tmp_path / "adapters" / "a1" / "metrics.json").exists()

    out, lines = _run(cfg, max_steps=3, run_evals=False)
    assert out.metrics.steps == 3
    assert out.metrics.gguf_path is None
    losses = [line["step"] for line in lines if line["type"] == "metric" and line["name"] == "train_loss"]
    assert losses == [2, 3]  # resumed after step 1
    assert not (tmp_path / "work" / "checkpoint" / "state.json").exists()


def test_sigterm_in_the_teacher_pass_keeps_the_partial_cache(tiny_base: Path, tmp_path: Path) -> None:
    cfg = write_night(tmp_path, tiny_base, pack=None, export={"gguf": False})
    buf = io.StringIO()
    with pytest.raises(Interrupted) as info:  # SIGTERM right after the first teacher example
        _run(cfg, buf, max_steps=1, stop=_stop_when(buf, '"1/6"'), run_evals=False)
    assert "teacher cache with 1/6 examples saved" in info.value.describe()
    cache = TeacherCache.load(tmp_path / "work" / "teacher_topk.safetensors")
    assert not cache.complete and 0 < len(cache) < 6
    partial = {k: cache.get(k).idx.clone() for k in cache.entries}

    out, _ = _run(cfg, max_steps=1, run_evals=False)
    assert out.metrics.steps == 1
    full = TeacherCache.load(tmp_path / "work" / "teacher_topk.safetensors")
    assert full.complete and len(full) == 6
    assert all(torch.equal(full.get(k).idx, v) for k, v in partial.items())  # reused, not recomputed


def test_sigterm_during_evals_keeps_the_trained_adapter(
    tiny_base: Path, eval_pack: Path, tmp_path: Path, schemas: dict[str, Any]
) -> None:
    cfg = write_night(
        tmp_path, tiny_base, pack=eval_pack, evals={"pack_dir": str(eval_pack), "metrics": ["gold_ppl", "mmlu_pro"]}
    )
    buf = io.StringIO()
    with pytest.raises(Interrupted) as info:
        _run(cfg, buf, max_steps=2, stop=_stop_when(buf, '"evals_likelihood"'))
    assert info.value.describe().endswith("a rerun resumes at the evals")
    state = json.loads((tmp_path / "work" / "checkpoint" / "state.json").read_text())
    assert state["trained"] is True and state["step"] == 2 and state["result"]["steps"] == 2
    assert not (tmp_path / "adapters" / "a1" / "metrics.json").exists()

    out, lines = _run(cfg, max_steps=2)
    _validate_lines(lines, schemas)
    phases = {line["phase"] for line in lines if line["type"] == "progress"}
    assert not [line for line in lines if line["type"] == "metric" and line["name"] == "train_loss"]
    assert "evals_likelihood" in phases and "converting" in phases
    assert out.metrics.steps == 2 and out.metrics.train_loss == state["result"]["train_loss"]
    evals = json.loads((tmp_path / "work" / "evals.json").read_text())
    assert [r["metric"] for r in evals["personalization"] + evals["likelihood"]] == ["gold_ppl", "mmlu_pro"]
    assert not (tmp_path / "work" / "checkpoint" / "state.json").exists()


def test_missing_eval_pack_is_fatal_before_training(tiny_base: Path, tmp_path: Path) -> None:
    cfg = write_night(tmp_path, tiny_base, pack=None)
    buf = io.StringIO()
    with pytest.raises(RunError, match=r"likelihood evals unavailable: .*mount the built eval pack"):
        _run(cfg, buf, max_steps=1)
    assert not [line for line in _lines(buf) if line["type"] == "progress" and line["phase"] == "training"]


@pytest.mark.llamacpp
def test_pipeline_with_the_real_converter(tiny_base: Path, tmp_path: Path, real_llama_cpp: Path) -> None:
    from ot_dream.export_gguf import inspect_gguf

    cfg = write_night(tmp_path, tiny_base, pack=None)
    out, _ = _run(cfg, max_steps=1, run_evals=False, llama_cpp_dir=str(real_llama_cpp))
    summary = inspect_gguf(Path(out.metrics.gguf_path))
    assert summary.architecture == "qwen4exp" and summary.alpha == 8 and summary.lora_pairs > 0


def test_deadline_bounds_training(tiny_base: Path, tmp_path: Path) -> None:
    cfg = write_night(tmp_path, tiny_base, pack=None, export={"gguf": False})
    t = {"now": 1_000_000.0}

    def clock() -> float:
        t["now"] += 7.0  # every clock read advances simulated time
        return t["now"]

    deadline_ms = int((t["now"] + 400) * 1000)
    out, lines = _run(cfg, max_steps=50, run_evals=False, clock=clock, deadline_ms=deadline_ms)
    assert out.stop_reason == "deadline"
    assert 1 <= out.metrics.steps < 50
    planned = [line for line in lines if line["type"] == "metric" and line["name"] == "planned_steps"]
    assert len(planned) <= 1


@pytest.mark.parametrize(
    ("pair_forwards", "gguf"),
    [
        (0, False),  # The last best forward finishes exactly at the cutoff.
        (1, False),  # Halfway through a candidate preference pair.
        (2 * SMALL_N, False),  # Candidate complete, no time to start the best.
        (2 * SMALL_N + 1, True),  # Halfway through a best preference pair.
    ],
)
def test_eval_cutoff_keeps_only_complete_metrics_and_finishes_export(
    pair_forwards: int, gguf: bool, tiny_base: Path, eval_pack: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Each evaluation forward costs one simulated second. Training and setup cost none.
    forwards = 0
    score = evals_likelihood.span_token_logprobs

    def timed_score(model: Any, seq: TokenSeq) -> torch.Tensor:
        nonlocal forwards
        forwards += 1
        return score(model, seq)

    monkeypatch.setattr(evals_likelihood, "span_token_logprobs", timed_score)
    metrics = ["wikitext_ppl", "refusal_pref_ll", "flores_ppl"]
    cutoff = 2 * SMALL_N + pair_forwards
    reserve = pipeline.SAVE_RESERVE_S + (pipeline.EXPORT_RESERVE_S if gguf else 0)
    cfg = write_night(
        tmp_path,
        tiny_base,
        pack=eval_pack,
        evals={"pack_dir": str(eval_pack), "metrics": metrics},
        export={"gguf": gguf},
        deadline_ms=int(1000 * (cutoff + reserve)),
    )
    out, lines = _run(cfg, max_steps=1, clock=lambda: float(forwards))
    assert forwards == cutoff
    evals = json.loads((tmp_path / "work" / "evals.json").read_text())
    assert [(r["metric"], r["n"]) for r in evals["likelihood"]] == [("wikitext_ppl", SMALL_N)]
    assert [line["result"]["metric"] for line in lines if line["type"] == "eval"] == ["wikitext_ppl"]
    skips = [line for line in lines if line["type"] == "error" and "deadline" in line["message"]]
    assert len(skips) == 2
    for metric, line in zip(metrics[1:], skips, strict=True):
        assert metric in line["message"] and not line["fatal"]
    assert lines[-1]["type"] == "done"
    assert (Path(out.metrics.adapter_dir) / "metrics.json").exists()
    assert (Path(out.metrics.adapter_dir) / "adapter.gguf").exists() == gguf
    assert not (tmp_path / "work" / "checkpoint" / "state.json").exists()


def test_eval_cutoff_before_best_load(tiny_base: Path, eval_pack: Path, tmp_path: Path) -> None:
    cfg = write_night(
        tmp_path,
        tiny_base,
        pack=eval_pack,
        best=str(tmp_path / "must-not-load"),
        evals={"pack_dir": str(eval_pack), "metrics": ["wikitext_ppl"]},
        export={"gguf": False},
        deadline_ms=int(1000 * pipeline.SAVE_RESERVE_S),
    )
    out, lines = _run(cfg, max_steps=1, clock=lambda: 0.0)
    assert out.evals is not None and not out.evals.likelihood
    assert any(line["type"] == "error" and "wikitext_ppl skipped" in line["message"] for line in lines)
    assert lines[-1]["type"] == "done"


@pytest.mark.parametrize(("metric", "wake_after"), [("mmlu_pro", 1), ("wikitext_ppl", 2 * SMALL_N)])
def test_wake_wins_over_eval_cutoff(
    metric: str, wake_after: int, tiny_base: Path, eval_pack: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Wake between choices or on the very last best forward, with no GGUF stop check to fall back on.
    stop = StopFlags()
    forwards = 0

    def wake(_model: Any, seq: TokenSeq) -> torch.Tensor:
        nonlocal forwards
        forwards += 1
        if forwards == wake_after:
            stop.request("received SIGTERM")
        return torch.zeros(seq.span_len)

    monkeypatch.setattr(evals_likelihood, "span_token_logprobs", wake)
    cfg = write_night(
        tmp_path,
        tiny_base,
        pack=eval_pack,
        evals={"pack_dir": str(eval_pack), "metrics": [metric]},
        export={"gguf": False},
        deadline_ms=int(1000 * (wake_after + pipeline.SAVE_RESERVE_S)),
    )
    with pytest.raises(Interrupted, match="SIGTERM during evals") as info:
        _run(cfg, max_steps=1, clock=lambda: float(forwards), stop=stop)
    assert forwards == wake_after
    assert info.value.describe().endswith("a rerun resumes at the evals")
    assert json.loads((tmp_path / "work" / "checkpoint" / "state.json").read_text())["trained"]
    assert not (tmp_path / "work" / "evals.json").exists()
    assert not (tmp_path / "adapters" / "a1" / "metrics.json").exists()


def test_past_deadline_is_fatal(tiny_base: Path, tmp_path: Path) -> None:
    cfg = write_night(tmp_path, tiny_base, pack=None, deadline_ms=1)
    with pytest.raises(RunError, match="deadline"):
        _run(cfg)


def test_dataset_without_train_lessons_is_fatal(tiny_base: Path, tmp_path: Path) -> None:
    cfg = write_night(tmp_path, tiny_base, pack=None)
    ds = tmp_path / "work" / "dataset.jsonl"
    keep = [line for line in ds.read_text().splitlines() if '"type": "lesson"' not in line]
    ds.write_text("\n".join(keep) + "\n")
    with pytest.raises(RunError, match="no trainable lessons"):
        _run(cfg)


def test_memory_watchdog_trip_aborts_a_slow_model_load(tiny_base: Path, tmp_path: Path) -> None:
    """The watchdog runs during the load and a trip there aborts it at once (spec §2.6, §9)."""
    cfg = write_night(tmp_path, tiny_base, pack=None, export={"gguf": False})
    usage = {"bytes": 10}
    dogs: list[MemoryWatchdog] = []
    loader = {"started": False, "finished": False}

    def watchdog(on_trip: Any) -> MemoryWatchdog:
        dog = MemoryWatchdog(
            interval_s=0.01,
            usage_reader=lambda: usage["bytes"],
            limit_reader=lambda: 100,
            available_reader=lambda: None,
            on_trip=on_trip,
        )
        dogs.append(dog)
        return dog

    def slow_loader(_base: str, _device: torch.device, _quantize: bool) -> Any:
        loader["started"] = True
        usage["bytes"] = 99  # bf16 shards + page cache: past 95% of the limit
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            time.sleep(0.005)
        loader["finished"] = True
        raise AssertionError("the load was not aborted")

    stop = StopFlags()
    previous = cli.install_sigterm(stop)
    t0 = time.monotonic()
    try:
        with pytest.raises(Interrupted, match=r"memory usage .* while loading the base model") as info:
            run(
                load_config(cfg),
                Emitter(io.StringIO()),
                RunOptions(run_evals=False, stop=stop, watchdog=watchdog, load_model=slow_loader),
            )
    finally:
        for sig, h in previous.items():
            signal.signal(sig, h)  # type: ignore[arg-type]
    assert loader["started"] and not loader["finished"]
    assert time.monotonic() - t0 < 20
    assert info.value.saved is None
    assert dogs and dogs[0].tripped.is_set() and dogs[0]._stop.is_set()  # stopped with the run


def _eval_task(metric: str, n: int) -> EvalTask:
    units = [Unit(f"{metric}-{i}", (TokenSeq((1, 2, 3), 1),)) for i in range(n)]
    return EvalTask(metric, "likelihood", "text", "ppl", False, units=units)


def _fake_scores(per_adapter: dict[str | None, dict[str, np.ndarray]]) -> Any:
    def score(
        _model: Any, tasks: list[EvalTask], adapter: str | None, _progress: Any, _stop: Any, *, deadline_reached: Any
    ) -> dict[str, Scores]:
        return {t.metric: Scores(per_adapter[adapter][t.metric], np.ones(len(t.units))) for t in tasks}

    return score


def test_a_non_finite_candidate_is_a_regression(
    tiny_base: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    n = 8
    finite = np.full(n, -1.0)
    diverged = finite.copy()
    diverged[3] = -math.inf  # one item with zero probability: perplexity is inf
    scores: dict[str | None, dict[str, np.ndarray]] = {
        pipeline.CANDIDATE: {"needle_16k_ll": diverged, "flores_ppl": finite, "wikitext_ppl": finite * 2},
        "best": {"needle_16k_ll": finite, "flores_ppl": diverged, "wikitext_ppl": finite * 2},
    }
    monkeypatch.setattr(pipeline, "score_tasks", _fake_scores(scores))
    cfg = load_config(write_night(tmp_path, tiny_base, pack=None))
    buf = io.StringIO()
    tasks = [_eval_task(m, n) for m in ("needle_16k_ll", "flores_ppl", "wikitext_ppl")]
    evals = pipeline._run_evals(None, tasks, "best", cfg, Emitter(buf), StopFlags(), time.time, math.inf)

    by_metric = {r.metric: r for r in evals.likelihood}
    # The candidate diverged: reported, finite, regressed.
    needle = by_metric["needle_16k_ll"]
    assert needle.regressed and not needle.improved
    assert needle.candidate == NONFINITE_SENTINEL and math.isfinite(needle.delta) and needle.delta > 0
    assert math.isclose(needle.best, math.e)
    json.dumps(evals.model_dump(mode="json"), allow_nan=False)  # valid JSON for the gate
    # The best diverged: the candidate cannot be judged against it; skipped (absent = reject at the gate).
    assert "flores_ppl" not in by_metric
    assert not by_metric["wikitext_ppl"].regressed
    errors = [line["message"] for line in _lines(buf) if line["type"] == "error"]
    assert any("needle_16k_ll" in m and "regressed" in m for m in errors)
    assert any("flores_ppl skipped" in m for m in errors)
    evals_lines = [line["result"]["metric"] for line in _lines(buf) if line["type"] == "eval"]
    assert evals_lines == ["needle_16k_ll", "wikitext_ppl"]


def test_pipeline_reuses_best_eval_cache_on_subsequent_nights(
    tiny_base: Path, eval_pack: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen_adapters: list[str | None] = []
    orig_score = pipeline.score_tasks

    def tracking_score(*args: Any, **kwargs: Any) -> dict[str, Scores]:
        seen_adapters.append(args[2])
        return orig_score(*args, **kwargs)

    monkeypatch.setattr(pipeline, "score_tasks", tracking_score)
    # Night 1 (cold base cache): scores both CANDIDATE and base (None), warming _base_eval_cache.json
    # and writing adapters/a1/eval_cache.json.
    cfg1 = write_night(
        tmp_path / "n1",
        tiny_base,
        pack=eval_pack,
        evals={"pack_dir": str(eval_pack), "metrics": ["wikitext_ppl"]},
        export={"gguf": False},
    )
    out1, _ = _run(cfg1, max_steps=1)
    assert seen_adapters == [pipeline.CANDIDATE, None]
    assert (tmp_path / "n1" / "adapters" / ".eval-cache" / "base.json").is_file()
    assert (tmp_path / "n1" / "adapters" / ".eval-cache" / "a1.json").is_file()

    # Night 2 with Night 1's adapter as best_adapter_dir: candidate's cached scores become best's cache!
    seen_adapters.clear()
    cfg2 = write_night(
        tmp_path / "n1",
        tiny_base,
        pack=eval_pack,
        best=out1.metrics.adapter_dir,
        output_adapter_id="a2",
        evals={"pack_dir": str(eval_pack), "metrics": ["wikitext_ppl"]},
        export={"gguf": False},
    )
    out2, _ = _run(cfg2, max_steps=1)
    assert seen_adapters == [pipeline.CANDIDATE]
    assert out2.evals is not None and len(out2.evals.likelihood) == 1
    assert out2.evals.likelihood[0].best == pytest.approx(out1.evals.likelihood[0].candidate)


def test_pipeline_resume_after_eval_interrupt_reuses_candidate_cache(
    tiny_base: Path, eval_pack: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    scored: list[tuple[str, str | None]] = []
    orig_score = pipeline.score_tasks
    stop = StopFlags()

    def tracking_score(
        model: Any, tasks: Any, adapter_name: str | None, *args: Any, **kwargs: Any
    ) -> dict[str, Scores]:
        metric = tasks[0].metric
        if metric == "flores_ppl" and not stop():
            stop.request("woken during evals")
        scored.append((metric, adapter_name))
        return orig_score(model, tasks, adapter_name, *args, **kwargs)

    monkeypatch.setattr(pipeline, "score_tasks", tracking_score)
    cfg = write_night(
        tmp_path / "resume",
        tiny_base,
        pack=eval_pack,
        evals={"pack_dir": str(eval_pack), "metrics": ["wikitext_ppl", "flores_ppl"]},
        export={"gguf": False},
    )
    with pytest.raises(Interrupted, match="woken during evals"):
        _run(cfg, max_steps=1, stop=stop)
    assert scored == [
        ("wikitext_ppl", pipeline.CANDIDATE),
        ("wikitext_ppl", None),
        ("flores_ppl", pipeline.CANDIDATE),
    ]

    # Resuming skips wikitext_ppl completely (both candidate and base are cached) and only scores flores_ppl.
    scored.clear()
    out, _ = _run(cfg, max_steps=1)
    assert scored == [("flores_ppl", pipeline.CANDIDATE), ("flores_ppl", None)]
    assert out.evals is not None
    assert [r.metric for r in out.evals.likelihood] == ["wikitext_ppl", "flores_ppl"]
