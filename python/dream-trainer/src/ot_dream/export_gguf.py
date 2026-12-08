"""PEFT adapter → GGUF LoRA for llama-server (spec §4.7.3, §2.4 ``OT_LORA_ARGS``).

Runs llama.cpp's ``convert_lora_to_gguf.py`` from the same pinned tag as the engine image, with the
patches in ``python/dream-trainer/patches`` applied (the trainer image does this at build time; see
``deploy/containers/dream-trainer.Containerfile``), then checks the result is a LoRA adapter GGUF with
matching alpha and complete ``lora_a``/``lora_b`` pairs.
"""

from __future__ import annotations

import logging
import os
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

log = logging.getLogger("ot_dream.export")

DEFAULT_LLAMA_CPP_DIR = "/opt/llama.cpp"
DEFAULT_OUTTYPE = "f16"
CONVERT_TIMEOUT_S = 30 * 60

#: ``(argv, env, timeout, should_stop) -> CompletedProcess``. Raises ``subprocess.TimeoutExpired`` on
#: timeout and :class:`~ot_dream.teacher.Interrupted` when ``should_stop()`` turns true mid-run.
Runner = Callable[[Sequence[str], dict[str, str], float, Callable[[], bool]], subprocess.CompletedProcess[str]]

POLL_S = 0.5
TERMINATE_GRACE_S = 10.0


class ExportError(RuntimeError):
    """Conversion failed or produced an unusable GGUF."""


def _kill(proc: subprocess.Popen[str]) -> None:
    proc.terminate()
    try:
        proc.wait(timeout=TERMINATE_GRACE_S)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()


def subprocess_runner(
    argv: Sequence[str],
    env: dict[str, str],
    timeout: float,
    should_stop: Callable[[], bool] = lambda: False,
) -> subprocess.CompletedProcess[str]:
    """Run the converter, polling ``should_stop`` so a Wake kills it within a second.

    Output goes to temporary files rather than pipes, so a chatty converter can never block on a full
    pipe buffer while we wait for it.
    """
    from .teacher import Interrupted, stop_reason

    with tempfile.TemporaryFile("w+", encoding="utf-8") as out, tempfile.TemporaryFile("w+", encoding="utf-8") as err:
        proc = subprocess.Popen(list(argv), env=env, stdout=out, stderr=err, text=True)
        deadline = time.monotonic() + timeout
        try:
            while True:
                try:
                    returncode = proc.wait(timeout=POLL_S)
                    break
                except subprocess.TimeoutExpired:
                    pass
                if should_stop():
                    _kill(proc)
                    raise Interrupted(stop_reason(should_stop, "during the GGUF conversion"))
                if time.monotonic() > deadline:
                    _kill(proc)
                    raise subprocess.TimeoutExpired(list(argv), timeout)
        finally:
            if proc.poll() is None:  # an exception escaped the loop (e.g. KeyboardInterrupt)
                _kill(proc)
        out.seek(0)
        err.seek(0)
        return subprocess.CompletedProcess(list(argv), returncode, out.read(), err.read())


def llama_cpp_dir(explicit: str | Path | None = None) -> Path:
    return Path(explicit or os.environ.get("OT_LLAMA_CPP_DIR") or DEFAULT_LLAMA_CPP_DIR)


def find_converter(root: Path) -> Path:
    script = root / "convert_lora_to_gguf.py"
    if not script.is_file():
        raise ExportError(f"{script} not found (set OT_LLAMA_CPP_DIR to a llama.cpp checkout)")
    return script


def build_command(
    python: str, converter: Path, base_dir: Path, adapter_dir: Path, out_path: Path, outtype: str
) -> list[str]:
    return [
        python,
        str(converter),
        "--base",
        str(base_dir),
        "--outtype",
        outtype,
        "--outfile",
        str(out_path),
        str(adapter_dir),
    ]


def converter_env(root: Path) -> dict[str, str]:
    env = dict(os.environ)
    gguf_py = root / "gguf-py"
    if gguf_py.is_dir():
        env["PYTHONPATH"] = os.pathsep.join(p for p in (str(gguf_py), env.get("PYTHONPATH", "")) if p)
    env.setdefault("HF_HUB_OFFLINE", "1")  # the base config is local; never reach for the Hub
    return env


@dataclass(frozen=True)
class GgufSummary:
    architecture: str | None
    alpha: float | None
    lora_pairs: int
    tensor_names: tuple[str, ...]


def inspect_gguf(path: Path) -> GgufSummary:
    """Read an adapter GGUF's metadata with gguf-py."""
    try:
        from gguf import GGUFReader
    except ImportError as e:  # pragma: no cover - gguf is installed in the image and the dev env
        raise ExportError("gguf-py is not installed; cannot verify the adapter") from e

    reader = GGUFReader(str(path))

    def field(name: str) -> Any:
        f = reader.fields.get(name)
        return None if f is None else f.contents()

    if field("general.type") != "adapter" or field("adapter.type") != "lora":
        raise ExportError(f"{path} is not a LoRA adapter GGUF")
    names = tuple(t.name for t in reader.tensors)
    a = {n[: -len(".lora_a")] for n in names if n.endswith(".lora_a")}
    b = {n[: -len(".lora_b")] for n in names if n.endswith(".lora_b")}
    if a != b:
        raise ExportError(f"{path}: unpaired LoRA tensors: {sorted(a ^ b)[:5]}")
    alpha = field("adapter.lora.alpha")
    return GgufSummary(field("general.architecture"), float(alpha) if alpha is not None else None, len(a), names)


@dataclass(frozen=True)
class ExportResult:
    gguf_path: Path
    summary: GgufSummary | None


def convert_adapter(
    adapter_dir: Path,
    base_dir: Path,
    out_path: Path | None = None,
    *,
    expected_alpha: float | None = None,
    llama_cpp: str | Path | None = None,
    outtype: str = DEFAULT_OUTTYPE,
    runner: Runner = subprocess_runner,
    python: str = sys.executable,
    verify: bool = True,
    timeout: float = CONVERT_TIMEOUT_S,
    should_stop: Callable[[], bool] = lambda: False,
) -> ExportResult:
    """Convert ``adapter_dir`` (PEFT) to ``adapter.gguf`` next to it, then verify it.

    A stop request kills the converter and raises :class:`~ot_dream.teacher.Interrupted`.
    """
    out = out_path or adapter_dir / "adapter.gguf"
    root = llama_cpp_dir(llama_cpp)
    converter = find_converter(root)
    if not (base_dir / "config.json").is_file():
        raise ExportError(f"{base_dir}/config.json not found; the converter needs the base model config")
    tmp = out.with_name(out.name + ".tmp")
    argv = build_command(python, converter, base_dir, adapter_dir, tmp, outtype)
    log.info("converting adapter: %s", " ".join(argv))
    try:
        proc = runner(argv, converter_env(root), timeout, should_stop)
    except subprocess.TimeoutExpired as e:
        tmp.unlink(missing_ok=True)
        raise ExportError(f"convert_lora_to_gguf timed out after {timeout:.0f}s") from e
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    if proc.returncode != 0:
        tail = "\n".join((proc.stderr or proc.stdout or "").strip().splitlines()[-15:])
        raise ExportError(f"convert_lora_to_gguf exited with {proc.returncode}:\n{tail}")
    if not tmp.is_file() or tmp.stat().st_size == 0:
        raise ExportError(f"convert_lora_to_gguf reported success but wrote no {tmp}")
    summary: GgufSummary | None = None
    if verify:
        summary = inspect_gguf(tmp)
        if summary.lora_pairs == 0:
            raise ExportError(f"{tmp} has no LoRA tensors")
        if expected_alpha is not None and (summary.alpha is None or abs(summary.alpha - expected_alpha) > 1e-6):
            raise ExportError(f"{tmp}: adapter.lora.alpha={summary.alpha}, expected {expected_alpha}")
    os.replace(tmp, out)
    return ExportResult(out, summary)
