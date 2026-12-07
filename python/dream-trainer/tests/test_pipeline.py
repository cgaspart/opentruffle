"""End to end on CPU with the tiny Qwen3.5-MoE: teacher → 3 training steps → evals → save → GGUF.

The GGUF step runs the real subprocess invocation against ``tests/fixtures/fake_llama_cpp`` (a
stand-in converter with the same CLI that writes a genuine LoRA GGUF); ``test_export_gguf.py`` runs
the real llama.cpp converter when ``OT_LLAMA_CPP_DIR`` points at a checkout.
"""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any

import jsonschema
import pytest
import torch
from safetensors.torch import load_file

from conftest import FAKE_LLAMA_CPP, write_night
from ot_dream.config import load_config
from ot_dream.pipeline import RunError, RunOptions, run
from ot_dream.protocol import Emitter
from ot_dream.teacher import Interrupted, TeacherCache
from ot_dream.train import StopFlags


def _run(config: Path, **kw: Any) -> tuple[Any, list[dict[str, Any]]]:
    buf = io.StringIO()
    opts = RunOptions(llama_cpp_dir=str(FAKE_LLAMA_CPP), watchdog=False, **kw)
    out = run(load_config(config), Emitter(buf), opts)
    return out, [json.loads(line) for line in buf.getvalue().splitlines()]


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
    # The dataset carries held-out user turns, so multi-turn chat is scored on them, not the pack.
    assert likelihood["multiturn_chat_ppl"]["n"] == 2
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
    assert not [line for line in lines if line["type"] == "error" and line["fatal"]]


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
    stop = StopFlags()
    calls = {"n": 0}

    def trip() -> str | None:
        calls["n"] += 1
        # 6 teacher examples, then each step checks once plus once per micro-batch (2): call 11 is
        # the first micro-batch of step 2.
        return "received SIGTERM" if calls["n"] == 11 else None

    stop.extra.append(trip)
    with pytest.raises(Interrupted, match="SIGTERM"):
        _run(cfg, max_steps=3, stop=stop, run_evals=False)
    state = json.loads((tmp_path / "work" / "checkpoint" / "state.json").read_text())
    assert state["step"] == 1
    assert not (tmp_path / "adapters" / "a1" / "metrics.json").exists()

    out, lines = _run(cfg, max_steps=3, run_evals=False)
    assert out.metrics.steps == 3
    assert out.metrics.gguf_path is None
    losses = [line["step"] for line in lines if line["type"] == "metric" and line["name"] == "train_loss"]
    assert losses == [2, 3]  # resumed after step 1
    assert not (tmp_path / "work" / "checkpoint" / "state.json").exists()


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
