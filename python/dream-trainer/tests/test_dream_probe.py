"""The held-out probe talks only to a local llama.cpp engine and never updates global scales."""

from __future__ import annotations

import importlib.util
import json
import stat
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "dream-probe.py"
spec = importlib.util.spec_from_file_location("dream_probe", SCRIPT)
assert spec and spec.loader
probe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(probe)

CASES = [{"prompt": f"Unit for sample {n}?", "answers": ["cm", "centimetres"]} for n in range(5)]
LOADED = [
    {"id": 2, "path": "/adapters/old/adapter.gguf", "scale": 1},
    {"id": 5, "path": "/adapters/new/adapter.gguf", "scale": 0},
]


def reply(text: str, reason: str = "stop") -> dict:
    return {"choices": [{"finish_reason": reason, "message": {"content": text}}]}


def test_same_bare_prompts_only_change_per_request_scales(monkeypatch) -> None:
    calls = []

    def engine(port, path, body=None):
        assert port == 7301
        if body is None:
            assert path == "/lora-adapters"
            return LOADED
        assert path == "/v1/chat/completions"
        calls.append(body)
        return reply(" CM  " if body["lora"][1]["scale"] else "inches")

    monkeypatch.setattr(probe, "request", engine)
    report = probe.measure(CASES, 7301, "new")
    assert len(calls) == 10
    for i, case in enumerate(CASES):
        base, adapted = calls[2 * i : 2 * i + 2]
        assert base.pop("lora") == [{"id": 2, "scale": 0}, {"id": 5, "scale": 0}]
        assert adapted.pop("lora") == [{"id": 2, "scale": 0}, {"id": 5, "scale": 1}]
        assert base == adapted
        assert base["messages"] == [{"role": "user", "content": case["prompt"]}]
        assert not base["cache_prompt"] and "tools" not in base
        assert "centimetres" not in json.dumps(base)
    assert report["accuracy_percent"] == {"base": 0, "adapted": 100}
    assert report["paired_delta"]["ci95"] == [100, 100]


def test_paired_resampling_preserves_correlated_answers() -> None:
    base = [True, False, True, True, False]
    assert probe.paired_delta(base, base)["ci95"] == [0, 0]
    changed = [False, False, False, True, False]
    diff = probe.paired_delta(base, changed)
    assert diff["points"] == -40
    assert diff == probe.paired_delta(base, changed)
    with pytest.raises(ValueError):
        probe.paired_delta(base, changed[:2])


def logprobs(rows: list[tuple[str, float]]) -> dict:
    top = [{"token": token, "logprob": score} for token, score in rows]
    return {"choices": [{"logprobs": {"content": [{"top_logprobs": top}]}}]}


def test_probability_check_distinguishes_identical_answers_from_identical_inference(monkeypatch) -> None:
    sequence = []

    def engine(_port, path, body=None):
        if body is None:
            assert path == "/lora-adapters"
            return LOADED
        if not body.get("logprobs"):
            return reply("cm")
        assert path == "/v1/chat/completions"
        assert body["max_tokens"] == 1 and body["top_logprobs"] == 5
        assert body["lora"][0]["scale"] == 0
        scale = body["lora"][1]["scale"]
        sequence.append(scale)
        # Rankings and the last candidate can change. Compare only the shared tokens.
        return logprobs([("cm", -0.75), ("other", -4.0)] if scale else [("new", -0.25), ("cm", -0.5)])

    monkeypatch.setattr(probe, "request", engine)
    report = probe.measure(CASES, 7301, "new", verify_effect=True)
    assert report["paired_delta"]["points"] == 0
    assert sequence == [0, 1, 0] * 5
    assert (
        report["first_token_logprob_differences"]
        == [{"shared_candidates": 1, "max_abs_repeat_difference": 0, "max_abs_adapter_difference": 0.25}] * 5
    )


@pytest.mark.parametrize("bad", [[("x", float("nan"))], [("x", -2.0), ("x", -3.0)], [("y", -0.6)]])
def test_effect_check_rejects_invalid_or_disjoint_token_data(monkeypatch, bad) -> None:
    responses = iter([logprobs([("x", -0.1)]), logprobs(bad), logprobs([("x", -0.1)])])
    monkeypatch.setattr(probe, "request", lambda *_args: next(responses))
    with pytest.raises(ValueError):
        probe.check_effect(7301, {}, {})


@pytest.mark.parametrize("loaded", [[], [*LOADED, LOADED[1]], [*LOADED, dict(LOADED[1], id=6)]])
def test_missing_or_ambiguous_adapter_cannot_score(monkeypatch, loaded) -> None:
    monkeypatch.setattr(probe, "request", lambda _port, _path: loaded)
    with pytest.raises(ValueError):
        probe.measure(CASES, 7301, "new")


@pytest.mark.parametrize("row", [None, {}, dict(LOADED[0], id=True), dict(LOADED[0], scale=float("nan"))])
def test_incomplete_adapter_details_stop_even_a_base_run_before_any_prompt(monkeypatch, row) -> None:
    monkeypatch.setattr(probe, "request", lambda _port, _path: [row])
    with pytest.raises(ValueError, match="invalid adapter list"):
        probe.measure(CASES, 7301, None)


def test_engine_redirect_is_an_error_and_does_not_print_the_prompt(monkeypatch) -> None:
    calls = []

    class Redirect:
        status = 307

        def __init__(self, address, port, timeout):
            assert (address, port, timeout) == ("127.0.0.1", 7301, 120)

        def request(self, method, path, body, headers):
            calls.append((method, path))

        def getresponse(self):
            return self

        def close(self):
            calls.append("closed")

    monkeypatch.setattr(probe, "HTTPConnection", Redirect)
    with pytest.raises(RuntimeError, match="HTTP 307") as caught:
        probe.request(7301, "/v1/chat/completions", {"messages": ["private"]})
    assert "private" not in str(caught.value)
    assert calls == [("POST", "/v1/chat/completions"), "closed"]


@pytest.mark.parametrize("problem", ["truncation", "empty", "scales"])
def test_invalid_comparison_does_not_yield_a_score(monkeypatch, problem) -> None:
    lists = iter((LOADED, [dict(LOADED[0], scale=0), LOADED[1]]))

    def engine(_port, _path, body=None):
        if body is None:
            return next(lists)
        return reply("" if problem == "empty" else "cm", "length" if problem == "truncation" else "stop")

    monkeypatch.setattr(probe, "request", engine)
    with pytest.raises(RuntimeError):
        probe.measure(CASES, 7301, "new")


@pytest.mark.parametrize("cases", [CASES[:4], CASES * 2, [*CASES, {"prompt": "other", "answers": [" "]}]])
def test_distinct_scoreable_cases_are_required(tmp_path, cases) -> None:
    path = tmp_path / "cases.json"
    path.write_text(json.dumps(cases))
    with pytest.raises(ValueError):
        probe.read_cases(path)


def test_private_base_only_report_never_overwrites_a_previous_run(monkeypatch, tmp_path, capsys) -> None:
    cases = tmp_path / "cases.json"
    out = tmp_path / "report.json"
    cases.write_text(json.dumps(CASES))
    monkeypatch.setattr(sys, "argv", [str(SCRIPT), "--cases", str(cases), "--out", str(out)])
    monkeypatch.setattr(probe, "request", lambda _port, _path, body=None: [] if body is None else reply("private"))
    probe.main()
    public = capsys.readouterr().out
    assert "private" not in public and "Unit for sample" not in public
    assert "paired_delta" not in json.loads(public)
    assert stat.S_IMODE(out.stat().st_mode) == 0o600
    original = out.read_text()
    assert json.loads(original)["transcripts"][0]["base"]["reply"] == "private"
    with pytest.raises(SystemExit):
        probe.main()
    assert out.read_text() == original
