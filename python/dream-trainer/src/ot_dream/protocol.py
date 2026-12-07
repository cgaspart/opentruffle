"""Trainer stdout JSONL protocol (``TrainerLine`` in ``packages/shared/src/dream.ts``).

Every line on stdout is one JSON object the orchestrator relays as ``dream.progress`` events. Human
logs go to stderr and ``/work/train.log``; the CLI rebinds ``sys.stdout`` to stderr so that stray
library prints can never corrupt the protocol stream.
"""

from __future__ import annotations

import logging
import math
import sys
import threading
from typing import IO

from .config import (
    AdapterMetrics,
    DoneLine,
    DreamPhase,
    ErrorLine,
    EvalLine,
    EvalResult,
    MetricLine,
    ProgressLine,
)

log = logging.getLogger("ot_dream")


class Emitter:
    """Writes validated ``TrainerLine`` objects as JSONL. Thread-safe."""

    def __init__(self, stream: IO[str] | None = None) -> None:
        self._stream = stream if stream is not None else sys.__stdout__
        self._lock = threading.Lock()
        self._last_pct: dict[str, float] = {}

    def _write(self, json_line: str) -> None:
        with self._lock:
            self._stream.write(json_line + "\n")
            self._stream.flush()

    def progress(self, phase: DreamPhase, pct: float, line: str | None = None) -> None:
        """Phase progress, 0-100 within the phase, never decreasing within a phase."""
        pct = float(min(100.0, max(0.0, pct)))
        pct = max(pct, self._last_pct.get(phase, 0.0))
        self._last_pct[phase] = pct
        fields: dict[str, object] = {"type": "progress", "phase": phase, "pct": round(pct, 2)}
        if line:
            fields["line"] = line
            log.info("[%s %.0f%%] %s", phase, pct, line)
        self._write(ProgressLine.model_validate(fields).to_json())

    def metric(self, name: str, value: float, step: int | None = None) -> None:
        if not math.isfinite(value):
            log.warning("metric %s is not finite (%s); not emitted", name, value)
            return
        fields: dict[str, object] = {"type": "metric", "name": name, "value": float(value)}
        if step is not None:
            fields["step"] = int(step)
        self._write(MetricLine.model_validate(fields).to_json())

    def eval(self, result: EvalResult) -> None:
        self._write(EvalLine(type="eval", result=result).to_json())

    def done(self, adapter_dir: str, gguf_path: str | None, metrics: AdapterMetrics) -> None:
        self._write(DoneLine(type="done", adapter_dir=adapter_dir, gguf_path=gguf_path, metrics=metrics).to_json())

    def error(self, message: str, fatal: bool = True) -> None:
        (log.error if fatal else log.warning)("%s", message)
        self._write(ErrorLine(type="error", message=message, fatal=fatal).to_json())


class NullEmitter(Emitter):
    """Discards every line (used by nested runs such as the doctor's internal steps)."""

    def __init__(self) -> None:
        super().__init__(stream=None)

    def _write(self, json_line: str) -> None:
        return
