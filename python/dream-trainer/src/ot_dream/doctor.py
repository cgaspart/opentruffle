"""``ot dream doctor``: the install / post-update smoke test (spec §4.7.3 "Smoke test").

Loads the model, resolves and asserts the LoRA targets, runs 5 training steps on synthetic data
through the real nightly pipeline, saves, converts to GGUF and, when a llama-server binary and the
base GGUF are given, loads the adapter in llama-server and sends a chat. Any failure makes the
orchestrator set ``dream.mode='insights_only'``; the report says which check failed and why.

Output: the usual JSONL lines on stdout (ending in ``done`` or a fatal ``error``) and
``<work>/doctor.json``.
"""

from __future__ import annotations

import json
import logging
import socket
import subprocess
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from .config import TrainerConfig
from .export_gguf import Runner, subprocess_runner
from .pipeline import RunOptions, run
from .protocol import Emitter
from .targets import TargetError, assert_coverage, resolve_targets
from .train import StopFlags

log = logging.getLogger("ot_dream.doctor")

SMOKE_STEPS = 5
SERVER_READY_TIMEOUT_S = 600.0
CHAT_TIMEOUT_S = 120.0

_TOPICS = [
    ("the weekly team sync", "Tuesday at 10:00", "Keep meeting confirmations to one short sentence."),
    ("the dentist appointment", "March 3rd at 15:30", "Lead with the date and time, then the place."),
    ("dinner with Sam", "Friday at 19:00", "Mention who else is coming when the user asks about plans."),
    ("the flight to Lisbon", "June 12th at 08:15", "Put travel times in the user's local timezone."),
    ("the quarterly report", "the end of the month", "Offer a reminder when a deadline is within a week."),
    ("the gym class", "Thursday at 18:00", "Keep replies about routines brief and upbeat."),
    ("the book club", "next Wednesday at 20:00", "Name the book being discussed when confirming."),
    ("the car service", "Monday at 09:00", "Include the address the first time a place is mentioned."),
]


def synthetic_records() -> list[dict[str, Any]]:
    """A small but well-formed ``dataset.jsonl``: lessons in both splits plus anchors."""
    records: list[dict[str, Any]] = []
    for i, (event, when, lesson) in enumerate(_TOPICS):
        user = {"role": "user", "content": f"When is {event}?"}
        completion = {
            "role": "assistant",
            "content": f"{event[0].upper()}{event[1:]} is on {when}. I have added it to your calendar "
            f"and I will remind you an hour before it starts.",
        }
        records.append(
            {
                "type": "lesson",
                "id": f"doctor-lesson-{i}",
                "lesson_id": f"doctor-{i}",
                "category": "preference",
                "split": "heldout" if i == len(_TOPICS) - 1 else "train",
                "moment_node_id": i + 1,
                "student_prompt": [{"role": "system", "content": "You are a helpful assistant."}, user],
                "teacher_prompt": [
                    {"role": "system", "content": f"You are a helpful assistant.\n<lesson>{lesson}</lesson>"},
                    user,
                ],
                "completion": completion,
            }
        )
    for i in range(4):
        records.append(
            {
                "type": "anchor",
                "id": f"doctor-anchor-{i}",
                "source": "bundled",
                "prompt": [{"role": "user", "content": f"Count from {i} to {i + 9}, separated by commas."}],
                "completion": {"role": "assistant", "content": ", ".join(str(n) for n in range(i, i + 10)) + "."},
            }
        )
    return records


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""


@dataclass
class DoctorReport:
    ok: bool = True
    checks: list[Check] = field(default_factory=list)
    targets: dict[str, int] = field(default_factory=dict)
    adapter_dir: str | None = None
    gguf_path: str | None = None

    def add(self, name: str, ok: bool, detail: str = "") -> None:
        self.checks.append(Check(name, ok, detail))
        self.ok = self.ok and ok

    def to_json(self) -> str:
        return json.dumps(asdict(self), indent=2)


# ---------------------------------------------------------------------------
# llama-server smoke
# ---------------------------------------------------------------------------

HttpGet = Callable[[str, float], int]
HttpGetJson = Callable[[str, float], Any]
HttpPost = Callable[[str, dict[str, Any], float], dict[str, Any]]


def http_get_status(url: str, timeout: float) -> int:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return int(r.status)
    except urllib.error.HTTPError as e:
        return int(e.code)


def http_get_json(url: str, timeout: float) -> Any:
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode())


def http_post_json(url: str, body: dict[str, Any], timeout: float) -> dict[str, Any]:
    req = urllib.request.Request(
        url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@dataclass
class LlamaServerSmoke:
    """Start llama-server with the base GGUF and the new adapter, wait for health, send one chat."""

    server_bin: str
    base_gguf: str
    extra_args: Sequence[str] = ()
    spawn: Callable[[list[str]], Any] = lambda argv: subprocess.Popen(
        argv, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True
    )
    http_get: HttpGet = http_get_status
    http_get_json: HttpGetJson = http_get_json
    http_post: HttpPost = http_post_json
    sleep: Callable[[float], None] = time.sleep
    clock: Callable[[], float] = time.monotonic
    ready_timeout_s: float = SERVER_READY_TIMEOUT_S
    port: int | None = None

    def argv(self, adapter_gguf: str, port: int) -> list[str]:
        return [
            self.server_bin,
            "-m",
            self.base_gguf,
            "--lora",
            adapter_gguf,
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "-c",
            "4096",
            "-np",
            "1",
            "--jinja",
            *self.extra_args,
        ]

    def run(self, adapter_gguf: str) -> str:
        port = self.port or free_port()
        base = f"http://127.0.0.1:{port}"
        proc = self.spawn(self.argv(adapter_gguf, port))
        try:
            start = self.clock()
            while True:
                if proc.poll() is not None:
                    err = proc.stderr.read() if getattr(proc, "stderr", None) else ""
                    tail = "\n".join((err or "").strip().splitlines()[-10:])
                    raise RuntimeError(f"llama-server exited with {proc.returncode} while loading:\n{tail}")
                try:
                    if self.http_get(f"{base}/health", 5.0) == 200:
                        break
                except (OSError, urllib.error.URLError):
                    pass
                if self.clock() - start > self.ready_timeout_s:
                    raise RuntimeError(f"llama-server not healthy after {self.ready_timeout_s:.0f}s")
                self.sleep(1.0)
            loaded = self.http_get_json(f"{base}/lora-adapters", CHAT_TIMEOUT_S)
            if not isinstance(loaded, list) or not any(
                isinstance(a, dict) and Path(str(a.get("path", ""))).name == Path(adapter_gguf).name for a in loaded
            ):
                raise RuntimeError(f"llama-server did not load the adapter: /lora-adapters = {loaded!r}")
            reply = self.http_post(
                f"{base}/v1/chat/completions",
                {"messages": [{"role": "user", "content": "Say hello in one short sentence."}], "max_tokens": 32},
                CHAT_TIMEOUT_S,
            )
            msg = (reply.get("choices") or [{}])[0].get("message") or {}
            text = (msg.get("content") or msg.get("reasoning_content") or "").strip()
            if not text:
                raise RuntimeError("llama-server returned an empty chat completion")
            return text
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    proc.kill()


# ---------------------------------------------------------------------------
# Doctor
# ---------------------------------------------------------------------------


def run_doctor(
    base_dir: str,
    work_dir: str,
    emitter: Emitter,
    *,
    steps: int = SMOKE_STEPS,
    llama_cpp_dir: str | None = None,
    server: LlamaServerSmoke | None = None,
    convert_runner: Runner = subprocess_runner,
    stop: StopFlags | None = None,
    run_options: RunOptions | None = None,
) -> DoctorReport:
    report = DoctorReport()
    work = Path(work_dir)
    night = work / "night"
    adapters = work / "adapters"
    night.mkdir(parents=True, exist_ok=True)
    adapters.mkdir(parents=True, exist_ok=True)
    with (night / "dataset.jsonl").open("w", encoding="utf-8") as f:
        for rec in synthetic_records():
            f.write(json.dumps(rec) + "\n")
    adapter_id = f"doctor-{int(time.time())}"
    cfg = TrainerConfig.model_validate(
        {
            "schema_version": 1,
            "night": time.strftime("%Y-%m-%d"),
            "base_model_dir": base_dir,
            "work_dir": str(night),
            "adapters_dir": str(adapters),
            "output_adapter_id": adapter_id,
            "init_adapter_dir": None,
            "teacher_adapter_dir": None,
            "best_adapter_dir": None,
            "deadline": int((time.time() + 3600) * 1000),
            "optim": {"effective_batch": 2, "max_seq_len": 1024, "warmup_frac": 0.2},
        }
    )
    (night / "config.json").write_text(cfg.model_dump_json(indent=2))

    opts = run_options or RunOptions()
    opts.max_steps = steps
    opts.run_evals = False
    opts.llama_cpp_dir = llama_cpp_dir
    opts.convert_runner = convert_runner
    if stop is not None:
        opts.stop = stop

    # Target assertion runs on the loaded model inside the pipeline; wrap the loader to check
    # coverage before any training happens.
    inner_load = opts.load_model

    def load_and_check(path: str, device: Any, quantize: bool) -> Any:
        model = inner_load(path, device, quantize)
        modules = list(model.named_modules())
        try:
            targets = resolve_targets(modules)
            assert_coverage(targets, [n for n, _ in modules])
        except TargetError as e:
            report.add("targets", False, str(e))
            raise
        report.targets = dict(targets.groups)
        report.add("model_load", True, f"{type(model).__name__} from {path}")
        report.add("targets", True, f"{len(targets)} modules: {targets.groups}")
        return model

    opts.load_model = load_and_check
    try:
        outcome = run(cfg, emitter, opts)
    except Exception as e:
        if not report.checks or report.checks[-1].ok:
            report.add("pipeline", False, f"{type(e).__name__}: {e}")
        _write(work, report)
        raise
    report.add(
        "train", outcome.metrics.steps == steps, f"{outcome.metrics.steps} steps, loss {outcome.metrics.train_loss}"
    )
    report.add(
        "save", (Path(outcome.metrics.adapter_dir) / "adapter_model.safetensors").is_file(), outcome.metrics.adapter_dir
    )
    report.adapter_dir = outcome.metrics.adapter_dir
    report.gguf_path = outcome.metrics.gguf_path
    report.add("convert", outcome.metrics.gguf_path is not None, outcome.metrics.gguf_path or "export disabled")

    if server is not None and outcome.metrics.gguf_path:
        try:
            text = server.run(outcome.metrics.gguf_path)
            report.add("llama_server", True, text[:200])
        except Exception as e:
            report.add("llama_server", False, str(e))
    else:
        report.add("llama_server", True, "skipped (no --llama-server/--base-gguf)")
    _write(work, report)
    if not report.ok:
        failed = [c for c in report.checks if not c.ok]
        raise RuntimeError("doctor failed: " + "; ".join(f"{c.name}: {c.detail}" for c in failed))
    return report


def _write(work: Path, report: DoctorReport) -> None:
    (work / "doctor.json").write_text(report.to_json() + "\n")
