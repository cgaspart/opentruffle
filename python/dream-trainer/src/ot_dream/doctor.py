"""``ot dream doctor``: the install / post-update smoke test (spec §4.7.3 "Smoke test").

Loads the model (an unsupported architecture fails here with an explanation), resolves and asserts
the LoRA targets, runs 5 training steps on synthetic data through the real nightly pipeline at the
night's sequence length (8192 tokens by default, so an out-of-memory shows up at install time and not
at 3 am), saves, converts to GGUF and, when a llama-server binary and the base GGUF are given, loads the
adapter in llama-server and sends a chat.

The trainer image ships no llama-server, so the serve check is often not run here. It is then
reported with ``status: "skipped"`` and ``served: false`` in ``doctor.json`` (never as a pass), with a
non-fatal ``error`` line, and the orchestrator must run the serve check itself against the engine
container with the produced ``adapter.gguf`` before enabling weights mode. ``--require-serve`` turns a
skipped serve check into a failure.

Any failure makes the orchestrator set ``dream.mode='insights_only'``; the report says which check
failed and why.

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
from typing import Any, Literal

from .config import OptimSettings, TrainerConfig
from .export_gguf import Runner, subprocess_runner
from .memory_guard import peak_mem_gb
from .pipeline import RunOptions, run
from .protocol import Emitter
from .targets import TargetError, assert_coverage, resolve_targets
from .train import StopFlags

log = logging.getLogger("ot_dream.doctor")

SMOKE_STEPS = 5
SERVER_READY_TIMEOUT_S = 600.0
CHAT_TIMEOUT_S = 120.0
#: The night's training sequence length (``optim.max_seq_len`` default).
DEFAULT_MAX_SEQ_LEN = OptimSettings().max_seq_len
#: Characters of filler context per token of ``max_seq_len``: comfortably more than any tokenizer
#: needs, so truncation always cuts the synthetic sequences to exactly ``max_seq_len``.
FILLER_CHARS_PER_TOKEN = 8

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

_FILLER = (
    "Earlier today the user reviewed their calendar, moved two meetings, confirmed a delivery window "
    "and asked for a short summary of the week ahead. "
)


def _history(max_seq_len: int | None) -> list[dict[str, Any]]:
    """Earlier turns, a few of them: truncation drops these whole (oldest first)."""
    if not max_seq_len:
        return []
    turns: list[dict[str, Any]] = []
    for i in range(3):
        turns.append({"role": "user", "content": f"Note {i}: " + _FILLER * 4})
        turns.append({"role": "assistant", "content": f"Noted ({i})."})
    return turns


def _pasted(max_seq_len: int | None) -> str:
    """Notes pasted into the final user message, long enough that the rendered lesson overflows
    ``max_seq_len`` even after every earlier turn is dropped; the oldest of this text is then cut, so
    each sequence is exactly ``max_seq_len`` tokens and the system section (the lesson) is kept."""
    if not max_seq_len:
        return ""
    chars = max_seq_len * FILLER_CHARS_PER_TOKEN
    return (_FILLER * (chars // len(_FILLER) + 1)) + "\n\n"


def synthetic_records(max_seq_len: int | None = None) -> list[dict[str, Any]]:
    """A small but well-formed ``dataset.jsonl``: lessons in both splits plus anchors.

    With ``max_seq_len`` the training lessons carry enough earlier conversation that every training
    sequence is exactly ``max_seq_len`` tokens after truncation (the completion and the teacher's
    lesson are kept whole).
    """
    history = _history(max_seq_len)
    pasted = _pasted(max_seq_len)
    records: list[dict[str, Any]] = []
    for i, (event, when, lesson) in enumerate(_TOPICS):
        user = {"role": "user", "content": f"{pasted}When is {event}?"}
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
                "student_prompt": [{"role": "system", "content": "You are a helpful assistant."}, *history, user],
                "teacher_prompt": [
                    {"role": "system", "content": f"You are a helpful assistant.\n<lesson>{lesson}</lesson>"},
                    *history,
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
                "prompt": [
                    *history,
                    {"role": "user", "content": f"{pasted}Count from {i} to {i + 9}, separated by commas."},
                ],
                "completion": {"role": "assistant", "content": ", ".join(str(n) for n in range(i, i + 10)) + "."},
            }
        )
    return records


CheckStatus = Literal["ok", "failed", "skipped"]


@dataclass
class Check:
    name: str
    ok: bool
    detail: str = ""
    status: CheckStatus = "ok"


@dataclass
class DoctorReport:
    """``doctor.json``. ``ok`` is false when any check failed; ``served`` is true only when llama-server
    actually loaded the adapter and answered a chat (false when that check failed *or was skipped*)."""

    ok: bool = True
    served: bool = False
    checks: list[Check] = field(default_factory=list)
    targets: dict[str, int] = field(default_factory=dict)
    adapter_dir: str | None = None
    gguf_path: str | None = None
    max_seq_len: int | None = None
    peak_mem_gb: float | None = None

    def add(self, name: str, ok: bool, detail: str = "") -> None:
        self.checks.append(Check(name, ok, detail, "ok" if ok else "failed"))
        self.ok = self.ok and ok

    def skip(self, name: str, detail: str) -> None:
        # ok=False: a check that did not run never reads as a pass; it does not fail the report either.
        self.checks.append(Check(name, False, detail, "skipped"))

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


def spawn_logged(argv: list[str], log_path: Path) -> subprocess.Popen[bytes]:
    """Start ``argv`` with stdout and stderr going to ``log_path``.

    llama-server logs heavily while loading and per request; a pipe nobody drains would fill its 64 KiB
    buffer and block the server before it ever became healthy.
    """
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("wb") as fh:
        return subprocess.Popen(argv, stdout=fh, stderr=subprocess.STDOUT)


def log_tail(path: Path, lines: int = 15) -> str:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return "\n".join(text.strip().splitlines()[-lines:])


@dataclass
class LlamaServerSmoke:
    """Start llama-server with the base GGUF and the new adapter, wait for health, send one chat."""

    server_bin: str
    base_gguf: str
    extra_args: Sequence[str] = ()
    spawn: Callable[[list[str], Path], Any] = spawn_logged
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

    def run(self, adapter_gguf: str, log_path: Path) -> str:
        port = self.port or free_port()
        base = f"http://127.0.0.1:{port}"
        proc = self.spawn(self.argv(adapter_gguf, port), log_path)
        try:
            start = self.clock()
            while True:
                if proc.poll() is not None:
                    raise RuntimeError(
                        f"llama-server exited with {proc.returncode} while loading:\n{log_tail(log_path)}"
                    )
                try:
                    if self.http_get(f"{base}/health", 5.0) == 200:
                        break
                except (OSError, urllib.error.URLError):
                    pass
                if self.clock() - start > self.ready_timeout_s:
                    raise RuntimeError(
                        f"llama-server not healthy after {self.ready_timeout_s:.0f}s:\n{log_tail(log_path)}"
                    )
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

SERVE_SKIPPED = (
    "skipped: no --llama-server/--base-gguf (the trainer image has no llama-server); the orchestrator must "
    "load adapter.gguf in the engine and send a chat before enabling weights mode"
)


def run_doctor(
    base_dir: str,
    work_dir: str,
    emitter: Emitter,
    *,
    steps: int = SMOKE_STEPS,
    max_seq_len: int = DEFAULT_MAX_SEQ_LEN,
    llama_cpp_dir: str | None = None,
    server: LlamaServerSmoke | None = None,
    require_serve: bool = False,
    convert_runner: Runner = subprocess_runner,
    stop: StopFlags | None = None,
    run_options: RunOptions | None = None,
) -> DoctorReport:
    report = DoctorReport(max_seq_len=max_seq_len)
    work = Path(work_dir)
    night = work / "night"
    adapters = work / "adapters"
    night.mkdir(parents=True, exist_ok=True)
    adapters.mkdir(parents=True, exist_ok=True)
    with (night / "dataset.jsonl").open("w", encoding="utf-8") as f:
        for rec in synthetic_records(max_seq_len):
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
            # Micro-batch 1 with gradient accumulation: the peak is set by the sequence length, not
            # the number of accumulated sequences, so a small effective batch keeps the check quick.
            "optim": {"effective_batch": 2, "max_seq_len": max_seq_len, "warmup_frac": 0.2},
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
        try:
            model = inner_load(path, device, quantize)
        except Exception as e:
            report.add("model_load", False, f"{type(e).__name__}: {e}")
            raise
        report.add("model_load", True, f"{type(model).__name__} from {path}")
        modules = list(model.named_modules())
        try:
            targets = resolve_targets(modules)
            assert_coverage(targets, [n for n, _ in modules])
        except TargetError as e:
            report.add("targets", False, str(e))
            raise
        report.targets = dict(targets.groups)
        report.add("targets", True, f"{len(targets)} modules: {targets.groups}")
        return model

    opts.load_model = load_and_check
    if server is None and not require_serve:
        # Announced up front so the JSONL stream still ends with the run's ``done`` line.
        emitter.error(f"llama-server serve check {SERVE_SKIPPED}", fatal=False)
    try:
        outcome = run(cfg, emitter, opts)
    except Exception as e:
        if not report.checks or report.checks[-1].ok:
            report.add("pipeline", False, f"{type(e).__name__}: {e}")
        report.peak_mem_gb = peak_mem_gb()
        _write(work, report)
        raise
    report.peak_mem_gb = outcome.metrics.peak_mem_gb
    report.add(
        "train", outcome.metrics.steps == steps, f"{outcome.metrics.steps} steps, loss {outcome.metrics.train_loss}"
    )
    report.add(
        "seq_len",
        outcome.max_seq_tokens >= max_seq_len,
        f"longest training sequence {outcome.max_seq_tokens} tokens (configured {max_seq_len}), "
        f"peak memory {outcome.metrics.peak_mem_gb} GiB",
    )
    report.add(
        "save", (Path(outcome.metrics.adapter_dir) / "adapter_model.safetensors").is_file(), outcome.metrics.adapter_dir
    )
    report.adapter_dir = outcome.metrics.adapter_dir
    report.gguf_path = outcome.metrics.gguf_path
    report.add("convert", outcome.metrics.gguf_path is not None, outcome.metrics.gguf_path or "export disabled")

    if server is not None and outcome.metrics.gguf_path:
        import gc

        import torch

        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        try:
            text = server.run(outcome.metrics.gguf_path, work / "llama-server.log")
            report.add("llama_server", True, text[:200])
            report.served = True
        except Exception as e:
            report.add("llama_server", False, str(e))
    elif require_serve:
        report.add("llama_server", False, "required but not run: pass --llama-server and --base-gguf")
    else:
        report.skip("llama_server", SERVE_SKIPPED)
    _write(work, report)
    if not report.ok:
        failed = [c for c in report.checks if c.status == "failed"]
        raise RuntimeError("doctor failed: " + "; ".join(f"{c.name}: {c.detail}" for c in failed))
    return report


def _write(work: Path, report: DoctorReport) -> None:
    (work / "doctor.json").write_text(report.to_json() + "\n")
