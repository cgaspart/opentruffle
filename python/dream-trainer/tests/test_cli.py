"""``ot-dream`` CLI and ``doctor`` (spec §4.7.3 smoke test)."""

from __future__ import annotations

import io
import json
import logging
import signal
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import jsonschema
import pytest

from conftest import FAKE_LLAMA_CPP, FIXTURES, write_night
from ot_dream import cli
from ot_dream.doctor import LlamaServerSmoke, run_doctor, synthetic_records
from ot_dream.protocol import Emitter
from ot_dream.teacher import Interrupted


@pytest.fixture(autouse=True)
def _restore_logging() -> Iterator[None]:
    """The CLI reconfigures the root logger; put pytest's handlers back afterwards."""
    root = logging.getLogger()
    handlers, level = list(root.handlers), root.level
    yield
    for h in list(root.handlers):
        root.removeHandler(h)
        if h not in handlers:
            h.close()
    for h in handlers:
        root.addHandler(h)
    root.setLevel(level)


def _lines(buf: io.StringIO) -> list[dict[str, Any]]:
    return [json.loads(line) for line in buf.getvalue().splitlines()]


def test_validate_dataset_and_config(tmp_path: Path, tiny_base: Path) -> None:
    out = io.StringIO()
    assert cli.main(["validate", "--dataset", str(FIXTURES / "dataset.jsonl")], stdout=out) == 0
    assert json.loads(out.getvalue()) == {
        "ok": True,
        "kind": "dataset",
        "records": {"lesson": 8, "anchor": 7, "personalization": 4},
    }
    cfg = write_night(tmp_path, tiny_base, pack=None)
    out = io.StringIO()
    assert cli.main(["validate", "--config", str(cfg)], stdout=out) == 0
    bad = tmp_path / "bad.jsonl"
    bad.write_text('{"type": "lesson", "id": "x"}\n')
    out = io.StringIO()
    assert cli.main(["validate", "--dataset", str(bad)], stdout=out) == 1
    report = json.loads(out.getvalue())
    assert report["ok"] is False and "bad.jsonl:1" in report["error"]


def test_usage_errors_exit_2() -> None:
    with pytest.raises(SystemExit) as e:
        cli.main(["run"])
    assert e.value.code == 2


def test_targets_command(tiny_base: Path) -> None:
    out = io.StringIO()
    assert cli.main(["targets", "--base", str(tiny_base)], stdout=out) == 0
    res = json.loads(out.getvalue())
    assert res["groups"] == {"attention": 4, "deltanet": 15, "shared_expert": 12}
    out = io.StringIO()
    assert cli.main(["targets", "--base", str(tiny_base), "--regex", "nothing$"], stdout=out) == 1
    assert "no LoRA target" in json.loads(out.getvalue())["error"]


def test_run_command_end_to_end(tmp_path: Path, tiny_base: Path, eval_pack: Path, schemas: dict[str, Any]) -> None:
    cfg = write_night(
        tmp_path, tiny_base, pack=eval_pack, evals={"pack_dir": str(eval_pack), "metrics": ["arc_challenge"]}
    )
    out = io.StringIO()
    before, stdout = signal.getsignal(signal.SIGTERM), sys.stdout
    code = cli.main(["run", "--config", str(cfg), "--max-steps", "2", "--llama-cpp", str(FAKE_LLAMA_CPP)], stdout=out)
    assert code == 0
    assert signal.getsignal(signal.SIGTERM) is before
    assert sys.stdout is stdout
    lines = _lines(out)
    validator = jsonschema.Draft202012Validator(schemas["trainer-line"])
    for line in lines:
        validator.validate(line)
    assert lines[-1]["type"] == "done" and lines[-1]["metrics"]["steps"] == 2
    assert (tmp_path / "work" / "train.log").read_text().strip()
    assert (tmp_path / "adapters" / "a1" / "adapter.gguf").is_file()


def test_run_with_an_invalid_config_reports_a_fatal_error(tmp_path: Path) -> None:
    cfg = tmp_path / "config.json"
    cfg.write_text('{"schema_version": 1}')
    out = io.StringIO()
    assert cli.main(["run", "--config", str(cfg)], stdout=out) == 1
    (line,) = _lines(out)
    assert line["type"] == "error" and line["fatal"] is True


def test_failures_and_interrupts_map_to_exit_codes(
    tmp_path: Path, tiny_base: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import ot_dream.pipeline as pipeline

    cfg = write_night(tmp_path, tiny_base, pack=None)

    def interrupted(*_a: Any, **_k: Any) -> None:
        raise Interrupted("received SIGTERM during training")

    monkeypatch.setattr(pipeline, "run", interrupted)
    out = io.StringIO()
    assert cli.main(["run", "--config", str(cfg)], stdout=out) == 143
    assert "received SIGTERM" in _lines(out)[-1]["message"]

    def boom(*_a: Any, **_k: Any) -> None:
        raise ValueError("kaput")

    monkeypatch.setattr(pipeline, "run", boom)
    out = io.StringIO()
    assert cli.main(["run", "--config", str(cfg)], stdout=out) == 1
    assert _lines(out)[-1] == {"type": "error", "message": "ValueError: kaput", "fatal": True}


def test_sigterm_handler_requests_a_cooperative_stop() -> None:
    from ot_dream.train import StopFlags

    stop = StopFlags()
    previous = cli.install_sigterm(stop)
    try:
        signal.raise_signal(signal.SIGTERM)
        assert stop() and stop.reason == "received SIGTERM"
    finally:
        for sig, h in previous.items():
            signal.signal(sig, h)  # type: ignore[arg-type]


def test_doctor_server_flags_must_come_together(tmp_path: Path) -> None:
    out = io.StringIO()
    code = cli.main(["doctor", "--base", "/x", "--work", str(tmp_path), "--llama-server", "llama-server"], stdout=out)
    assert code == 2
    assert "together" in _lines(out)[0]["message"]


# ---------------------------------------------------------------------------
# doctor
# ---------------------------------------------------------------------------


class FakeProc:
    def __init__(self, exit_after: int | None = None) -> None:
        self.returncode: int | None = None
        self.exit_after = exit_after
        self.polls = 0
        self.terminated = False
        self.stderr = io.StringIO("error: failed to apply lora adapter\n")

    def poll(self) -> int | None:
        self.polls += 1
        if self.exit_after is not None and self.polls > self.exit_after:
            self.returncode = 1
        if self.terminated:
            self.returncode = -15
        return self.returncode

    def terminate(self) -> None:
        self.terminated = True

    def wait(self, timeout: float) -> int:
        return self.returncode or -15

    def kill(self) -> None:  # pragma: no cover - only after a wait timeout
        self.returncode = -9


def fake_server(proc: FakeProc, reply: str = "Hello there!", loaded: bool = True) -> tuple[LlamaServerSmoke, dict]:
    seen: dict[str, Any] = {"health": 0}

    def spawn(argv: list[str]) -> FakeProc:
        seen["argv"] = argv
        return proc

    def get(url: str, timeout: float) -> int:
        seen["health"] += 1
        return 200 if seen["health"] >= 3 else 503

    def get_json(url: str, timeout: float) -> Any:
        return [{"id": 0, "path": seen["argv"][seen["argv"].index("--lora") + 1], "scale": 1.0}] if loaded else []

    def post(url: str, body: dict[str, Any], timeout: float) -> dict[str, Any]:
        seen["post"] = (url, body)
        return {"choices": [{"message": {"role": "assistant", "content": reply}}]}

    server = LlamaServerSmoke(
        "llama-server",
        "/models/base.gguf",
        spawn=spawn,
        http_get=get,
        http_get_json=get_json,
        http_post=post,
        sleep=lambda s: None,
        port=18080,
    )
    return server, seen


def test_llama_server_smoke_checks_health_adapter_and_chat() -> None:
    proc = FakeProc()
    server, seen = fake_server(proc)
    assert server.run("/a/adapter.gguf") == "Hello there!"
    argv = seen["argv"]
    assert argv[:5] == ["llama-server", "-m", "/models/base.gguf", "--lora", "/a/adapter.gguf"]
    assert "--port" in argv and argv[argv.index("--port") + 1] == "18080"
    assert seen["health"] == 3
    assert seen["post"][0] == "http://127.0.0.1:18080/v1/chat/completions"
    assert proc.terminated


def test_llama_server_smoke_failures() -> None:
    with pytest.raises(RuntimeError, match="failed to apply lora adapter"):
        fake_server(FakeProc(exit_after=1))[0].run("/a/adapter.gguf")
    with pytest.raises(RuntimeError, match="did not load the adapter"):
        fake_server(FakeProc(), loaded=False)[0].run("/a/adapter.gguf")
    with pytest.raises(RuntimeError, match="empty chat completion"):
        fake_server(FakeProc(), reply="  ")[0].run("/a/adapter.gguf")
    t = {"now": 0.0}

    def clock() -> float:
        t["now"] += 100.0
        return t["now"]

    stuck, _ = fake_server(FakeProc())
    stuck.http_get = lambda url, timeout: 503
    stuck.clock = clock
    with pytest.raises(RuntimeError, match="not healthy"):
        stuck.run("/a/adapter.gguf")


def test_synthetic_records_are_valid_dataset_lines(schemas: dict[str, Any]) -> None:
    validator = jsonschema.Draft202012Validator(schemas["dataset-record"])
    recs = synthetic_records()
    for rec in recs:
        validator.validate(rec)
    assert sum(r["type"] == "lesson" and r["split"] == "train" for r in recs) >= 5


def test_doctor_passes_with_a_fake_server(tiny_base: Path, tmp_path: Path) -> None:
    server, seen = fake_server(FakeProc())
    buf = io.StringIO()
    report = run_doctor(
        str(tiny_base), str(tmp_path), Emitter(buf), steps=2, llama_cpp_dir=str(FAKE_LLAMA_CPP), server=server
    )
    assert report.ok
    assert [c.name for c in report.checks] == ["model_load", "targets", "train", "save", "convert", "llama_server"]
    assert report.targets == {"attention": 4, "deltanet": 15, "shared_expert": 12}
    assert report.gguf_path and seen["argv"][4] == report.gguf_path
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is True and saved["gguf_path"] == report.gguf_path
    assert _lines(buf)[-1]["type"] == "done"


def test_doctor_reports_a_failing_server(tiny_base: Path, tmp_path: Path) -> None:
    server, _ = fake_server(FakeProc(exit_after=0))
    with pytest.raises(RuntimeError, match="doctor failed: llama_server"):
        run_doctor(
            str(tiny_base),
            str(tmp_path),
            Emitter(io.StringIO()),
            steps=1,
            llama_cpp_dir=str(FAKE_LLAMA_CPP),
            server=server,
        )
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is False
    assert saved["checks"][-1]["name"] == "llama_server" and not saved["checks"][-1]["ok"]


def test_doctor_reports_a_failing_conversion(tiny_base: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_CONVERT_FAIL", "1")
    with pytest.raises(Exception, match="simulated conversion failure"):
        run_doctor(str(tiny_base), str(tmp_path), Emitter(io.StringIO()), steps=1, llama_cpp_dir=str(FAKE_LLAMA_CPP))
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is False and saved["checks"][-1]["name"] == "pipeline"


def test_doctor_command(tiny_base: Path, tmp_path: Path) -> None:
    out = io.StringIO()
    argv = [
        "doctor",
        "--base",
        str(tiny_base),
        "--work",
        str(tmp_path),
        "--steps",
        "1",
        "--llama-cpp",
        str(FAKE_LLAMA_CPP),
    ]
    assert cli.main(argv, stdout=out) == 0
    assert _lines(out)[-1]["type"] == "done"
    assert json.loads((tmp_path / "doctor.json").read_text())["ok"] is True
    assert (tmp_path / "doctor.log").is_file()
