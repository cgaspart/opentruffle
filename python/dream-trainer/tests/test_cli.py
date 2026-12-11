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
from ot_dream.doctor import LlamaServerSmoke, log_tail, run_doctor, spawn_logged, synthetic_records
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
        raise Interrupted("received SIGTERM during training", "checkpoint at step 3 saved")

    monkeypatch.setattr(pipeline, "run", interrupted)
    out = io.StringIO()
    assert cli.main(["run", "--config", str(cfg)], stdout=out) == 143
    assert _lines(out)[-1]["message"] == "interrupted: received SIGTERM during training; checkpoint at step 3 saved"

    def interrupted_early(*_a: Any, **_k: Any) -> None:
        raise Interrupted("received SIGTERM while loading the base model")

    monkeypatch.setattr(pipeline, "run", interrupted_early)
    out = io.StringIO()
    assert cli.main(["run", "--config", str(cfg)], stdout=out) == 143
    assert _lines(out)[-1]["message"].endswith("; nothing was saved")

    def boom(*_a: Any, **_k: Any) -> None:
        raise ValueError("kaput")

    monkeypatch.setattr(pipeline, "run", boom)
    out = io.StringIO()
    assert cli.main(["run", "--config", str(cfg)], stdout=out) == 1
    assert _lines(out)[-1] == {"type": "error", "message": "ValueError: kaput", "fatal": True}


def test_unwritable_work_dir_is_a_fatal_error_line(tmp_path: Path, tiny_base: Path) -> None:
    """Log setup runs inside the guard: a permission problem on /work still yields a protocol line."""
    cfg_path = write_night(tmp_path, tiny_base, pack=None)
    cfg = json.loads(cfg_path.read_text())
    blocker = tmp_path / "not-a-dir"
    blocker.write_text("")
    cfg["work_dir"] = str(blocker / "work")
    cfg_path.write_text(json.dumps(cfg))
    out = io.StringIO()
    assert cli.main(["run", "--config", str(cfg_path)], stdout=out) == 1
    (line,) = _lines(out)
    assert line["type"] == "error" and line["fatal"] is True
    assert line["message"].startswith(("NotADirectoryError", "FileExistsError", "FileNotFoundError"))


def test_leading_program_name_is_tolerated() -> None:
    """``<image> ot-dream run ...`` must work even when the runtime repeats the program name."""
    assert cli.normalize_argv(["ot-dream", "run", "--config", "c.json"]) == ["run", "--config", "c.json"]
    assert cli.normalize_argv(["/opt/venv/bin/ot-dream", "ot-dream", "validate"]) == ["validate"]
    assert cli.normalize_argv(["run"]) == ["run"]
    out = io.StringIO()
    code = cli.main(["ot-dream", "validate", "--dataset", str(FIXTURES / "dataset.jsonl")], stdout=out)
    assert code == 0 and json.loads(out.getvalue())["ok"] is True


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


def test_sigterm_aborts_an_abortable_phase_immediately() -> None:
    """During model loading there is no safe point to poll: the handler raises right away."""
    from ot_dream.train import StopFlags

    stop = StopFlags()
    previous = cli.install_sigterm(stop)
    reached_end = False
    try:
        phase = stop.abortable("while loading the base model")
        with pytest.raises(Interrupted, match="received SIGTERM while loading the base model") as e, phase:
            signal.raise_signal(signal.SIGTERM)
            reached_end = True
        assert e.value.saved is None
    finally:
        for sig, h in previous.items():
            signal.signal(sig, h)  # type: ignore[arg-type]
    assert not reached_end
    # Outside an abortable phase the request is only recorded.
    stop2 = StopFlags()
    stop2.request("received SIGTERM")
    assert stop2()


def test_doctor_server_flags_must_come_together(tmp_path: Path) -> None:
    out = io.StringIO()
    code = cli.main(["doctor", "--base", "/x", "--work", str(tmp_path), "--llama-server", "llama-server"], stdout=out)
    assert code == 2
    assert "together" in _lines(out)[0]["message"]


# ---------------------------------------------------------------------------
# doctor
# ---------------------------------------------------------------------------

#: Small enough for CPU, long enough that the synthetic history is truncated to exactly this length.
DOCTOR_SEQ = 384


class FakeProc:
    def __init__(self, log_path: Path, exit_after: int | None = None) -> None:
        self.returncode: int | None = None
        self.exit_after = exit_after
        self.polls = 0
        self.terminated = False
        log_path.write_text("llama_model_loader: loaded meta data\nerror: failed to apply lora adapter\n")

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


def fake_server(
    exit_after: int | None = None, reply: str = "Hello there!", loaded: bool = True
) -> tuple[LlamaServerSmoke, dict]:
    seen: dict[str, Any] = {"health": 0}

    def spawn(argv: list[str], log_path: Path) -> FakeProc:
        seen["argv"] = argv
        seen["log"] = log_path
        seen["proc"] = FakeProc(log_path, exit_after)
        return seen["proc"]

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


def test_llama_server_smoke_checks_health_adapter_and_chat(tmp_path: Path) -> None:
    server, seen = fake_server()
    assert server.run("/a/adapter.gguf", tmp_path / "server.log") == "Hello there!"
    argv = seen["argv"]
    assert argv[:5] == ["llama-server", "-m", "/models/base.gguf", "--lora", "/a/adapter.gguf"]
    assert "--port" in argv and argv[argv.index("--port") + 1] == "18080"
    assert seen["log"] == tmp_path / "server.log"
    assert seen["health"] == 3
    assert seen["post"][0] == "http://127.0.0.1:18080/v1/chat/completions"
    assert seen["proc"].terminated


def test_llama_server_smoke_failures(tmp_path: Path) -> None:
    log = tmp_path / "server.log"
    with pytest.raises(RuntimeError, match="failed to apply lora adapter"):
        fake_server(exit_after=1)[0].run("/a/adapter.gguf", log)
    with pytest.raises(RuntimeError, match="did not load the adapter"):
        fake_server(loaded=False)[0].run("/a/adapter.gguf", log)
    with pytest.raises(RuntimeError, match="empty chat completion"):
        fake_server(reply="  ")[0].run("/a/adapter.gguf", log)
    t = {"now": 0.0}

    def clock() -> float:
        t["now"] += 100.0
        return t["now"]

    stuck, _ = fake_server()
    stuck.http_get = lambda url, timeout: 503
    stuck.clock = clock
    with pytest.raises(RuntimeError, match=r"not healthy(.|\n)*failed to apply lora adapter"):
        stuck.run("/a/adapter.gguf", log)


def test_spawn_logged_never_blocks_on_a_chatty_child(tmp_path: Path) -> None:
    """llama-server floods stderr while loading; output goes to a file, not an undrained pipe."""
    log = tmp_path / "server.log"
    script = "import sys\nfor i in range(20000):\n    sys.stderr.write('x' * 99 + '\\n')\nprint('ready')\n"
    proc = spawn_logged([sys.executable, "-c", script], log)
    assert proc.wait(timeout=60) == 0
    assert log.stat().st_size > 1_000_000
    assert log_tail(log, 1) == "ready"


def test_synthetic_records_are_valid_dataset_lines(schemas: dict[str, Any]) -> None:
    validator = jsonschema.Draft202012Validator(schemas["dataset-record"])
    recs = synthetic_records(DOCTOR_SEQ)
    for rec in recs:
        validator.validate(rec)
    assert sum(r["type"] == "lesson" and r["split"] == "train" for r in recs) >= 5


def test_synthetic_lessons_fill_the_configured_length(tokenizer: Any) -> None:
    from ot_dream.config import DATASET_RECORD
    from ot_dream.data import lesson_text, prepare

    recs = [DATASET_RECORD.validate_python(r) for r in synthetic_records(DOCTOR_SEQ)]
    data = prepare(recs, tokenizer, DOCTOR_SEQ, 4)
    assert data.skipped == []
    assert {len(ex.student.input_ids) for ex in data.train_lessons} == {DOCTOR_SEQ}
    assert {len(ex.teacher.input_ids) for ex in data.train_lessons} == {DOCTOR_SEQ}
    # Truncation dropped history only: the completion is still scored whole ...
    text = tokenizer.decode(list(data.train_lessons[0].student.scored_ids))
    assert text.endswith("an hour before it starts.<|im_end|>")
    # ... and the teacher keeps its lesson, so the smoke test distils from a real teacher.
    for ex, rec in zip(data.train_lessons, [r for r in recs if r.type == "lesson" and r.split == "train"], strict=True):
        teacher = tokenizer.decode(list(ex.teacher.input_ids))
        assert teacher.startswith("<|im_start|>system\nYou are a helpful assistant.\n<lesson>")
        assert f"<lesson>{lesson_text(rec)}</lesson>" in teacher
        assert "Note 0:" not in teacher  # the earlier turns were dropped whole


def _doctor(tiny_base: Path, work: Path, emitter: Emitter | None = None, **kw: Any) -> Any:
    kw.setdefault("steps", 2)
    return run_doctor(
        str(tiny_base),
        str(work),
        emitter or Emitter(io.StringIO()),
        max_seq_len=DOCTOR_SEQ,
        llama_cpp_dir=str(FAKE_LLAMA_CPP),
        **kw,
    )


def test_doctor_passes_with_a_fake_server(tiny_base: Path, tmp_path: Path) -> None:
    server, seen = fake_server()
    buf = io.StringIO()
    report = _doctor(tiny_base, tmp_path, Emitter(buf), server=server)
    assert report.ok and report.served
    names = [c.name for c in report.checks]
    assert names == ["model_load", "targets", "train", "seq_len", "save", "convert", "llama_server"]
    assert all(c.status == "ok" for c in report.checks)
    assert report.targets == {"attention": 4, "deltanet": 15, "shared_expert": 12}
    assert report.gguf_path and seen["argv"][4] == report.gguf_path
    assert seen["log"] == tmp_path / "llama-server.log"
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is True and saved["served"] is True and saved["gguf_path"] == report.gguf_path
    assert saved["max_seq_len"] == DOCTOR_SEQ and saved["peak_mem_gb"] > 0
    assert _lines(buf)[-1]["type"] == "done"


def test_doctor_without_a_server_reports_the_serve_check_as_skipped(tiny_base: Path, tmp_path: Path) -> None:
    buf = io.StringIO()
    report = _doctor(tiny_base, tmp_path, Emitter(buf), steps=1)
    assert report.ok and not report.served
    serve = report.checks[-1]
    assert serve.name == "llama_server" and serve.status == "skipped" and not serve.ok
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is True and saved["served"] is False
    assert saved["checks"][-1]["status"] == "skipped" and saved["checks"][-1]["ok"] is False
    lines = _lines(buf)
    notes = [line for line in lines if line["type"] == "error"]
    assert len(notes) == 1 and not notes[0]["fatal"] and "serve check skipped" in notes[0]["message"]
    assert lines[-1]["type"] == "done"


def test_doctor_can_require_the_serve_check(tiny_base: Path, tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="doctor failed: llama_server: required but not run"):
        _doctor(tiny_base, tmp_path, steps=1, require_serve=True)
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is False and saved["checks"][-1]["status"] == "failed"


def test_doctor_reports_a_failing_server(tiny_base: Path, tmp_path: Path) -> None:
    server, _ = fake_server(exit_after=0)
    with pytest.raises(RuntimeError, match="doctor failed: llama_server"):
        _doctor(tiny_base, tmp_path, steps=1, server=server)
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is False and saved["served"] is False
    assert saved["checks"][-1]["name"] == "llama_server" and saved["checks"][-1]["status"] == "failed"


def test_doctor_reports_a_failing_conversion(tiny_base: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FAKE_CONVERT_FAIL", "1")
    with pytest.raises(Exception, match="simulated conversion failure"):
        _doctor(tiny_base, tmp_path, steps=1)
    saved = json.loads((tmp_path / "doctor.json").read_text())
    assert saved["ok"] is False and saved["checks"][-1]["name"] == "pipeline"


def test_doctor_explains_an_unsupported_architecture(tiny_base: Path, tmp_path: Path) -> None:
    import shutil

    base = tmp_path / "next"
    shutil.copytree(tiny_base, base)
    cfg = json.loads((base / "config.json").read_text())
    cfg["model_type"] = "ot_next_moe"
    (base / "config.json").write_text(json.dumps(cfg))
    with pytest.raises(Exception, match="unsupported architecture"):
        _doctor(base, tmp_path / "work", steps=1)
    saved = json.loads((tmp_path / "work" / "doctor.json").read_text())
    assert saved["ok"] is False and saved["checks"][-1]["status"] == "failed"
    assert (
        "UnsupportedArchitectureError: unsupported architecture: model_type 'ot_next_moe'"
        in saved["checks"][-1]["detail"]
    )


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
        "--max-seq-len",
        str(DOCTOR_SEQ),
        "--llama-cpp",
        str(FAKE_LLAMA_CPP),
    ]
    assert cli.main(argv, stdout=out) == 0
    assert _lines(out)[-1]["type"] == "done"
    report = json.loads((tmp_path / "doctor.json").read_text())
    assert report["ok"] is True and report["served"] is False and report["max_seq_len"] == DOCTOR_SEQ
    assert (tmp_path / "doctor.log").is_file()
