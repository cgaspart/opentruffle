"""Memory guard rails (spec §2.6 "During Dream", §9 "Unified-memory OOM freezes the box").

On Strix Halo the GPU allocates from the same unified memory as the OS, so running out freezes the
box instead of raising a clean OOM. The trainer therefore:

* caps the PyTorch allocator at 80% (``PYTORCH_CUDA_ALLOC_CONF`` + per-process memory fraction),
* checks the estimated peak against the container's cgroup limit (``--memory 96g``) and the host's
  available memory before loading the model,
* runs a watchdog that asks the training loop to checkpoint and stop when usage approaches the
  cgroup limit, and
* reports ``peak_mem_gb`` in ``metrics.json``.
"""

from __future__ import annotations

import logging
import os
import resource
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

log = logging.getLogger("ot_dream.memory")

GIB = 1024**3
ALLOC_FRACTION = 0.8
ALLOC_CONF = "expandable_segments:True,garbage_collection_threshold:0.8"
#: Activations for 8K sequences with gradient checkpointing plus LoRA/optimizer state (§2.6).
TRAIN_OVERHEAD_BYTES = 12 * GIB
#: NF4 with double quant stores ~4.25 bits per 16-bit weight of a quantised linear layer.
NF4_RATIO = 0.27


class MemoryBudgetError(RuntimeError):
    """The estimated peak does not fit the memory available to the trainer."""


def configure_allocator(fraction: float = ALLOC_FRACTION) -> None:
    """Must run before the first CUDA/HIP allocation."""
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", ALLOC_CONF)
    os.environ.setdefault("PYTORCH_HIP_ALLOC_CONF", ALLOC_CONF)
    import torch

    if torch.cuda.is_available():
        for dev in range(torch.cuda.device_count()):
            torch.cuda.set_per_process_memory_fraction(fraction, dev)


def _read_int(path: Path) -> int | None:
    try:
        raw = path.read_text().strip()
    except OSError:
        return None
    if not raw or raw == "max":
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    # cgroup v1 reports "unlimited" as a huge page-aligned number.
    return value if value < (1 << 60) else None


def cgroup_limit_bytes(root: Path = Path("/sys/fs/cgroup")) -> int | None:
    """Memory limit of this process's cgroup (v2 ``memory.max`` or v1 ``memory.limit_in_bytes``)."""
    return _read_int(root / "memory.max") or _read_int(root / "memory" / "memory.limit_in_bytes")


def cgroup_usage_bytes(root: Path = Path("/sys/fs/cgroup")) -> int | None:
    return _read_int(root / "memory.current") or _read_int(root / "memory" / "memory.usage_in_bytes")


def available_bytes(meminfo: Path = Path("/proc/meminfo")) -> int | None:
    try:
        for line in meminfo.read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) * 1024
    except (OSError, ValueError, IndexError):
        return None
    return None


def rss_peak_bytes() -> int:
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # Linux reports KiB, macOS bytes.
    return int(peak if sys.platform == "darwin" else peak * 1024)


def device_peak_bytes() -> int:
    import torch

    if torch.cuda.is_available():
        return max(int(torch.cuda.max_memory_allocated(d)) for d in range(torch.cuda.device_count()))
    return 0


def peak_mem_gb() -> float:
    """Peak of process RSS and device allocations (unified memory: both are the same pool)."""
    return round(max(rss_peak_bytes(), device_peak_bytes()) / GIB, 3)


def model_weight_bytes(model_dir: str | Path) -> int:
    """Total size of the model's safetensors shards."""
    d = Path(model_dir)
    return sum(p.stat().st_size for p in d.glob("*.safetensors"))


@dataclass(frozen=True)
class Budget:
    estimate: int
    limit: int | None

    @property
    def fits(self) -> bool:
        return self.limit is None or self.estimate <= self.limit


def estimate_peak_bytes(weight_bytes: int, quantized: bool, linear_share: float = 0.6) -> int:
    """Rough peak: quantised linear layers at NF4, everything else (engram embeddings, experts) bf16.

    ``linear_share`` is the fraction of checkpoint bytes in quantisable linear layers. For
    Qwen4-35B-A3B (~114 GB bf16) about 60% are linear layers (~17.5 GB at NF4) and the bf16 n-gram
    embeddings make up most of the rest (~40 GB), which gives the 70-80 GB peak of spec §2.6.
    """
    if quantized:
        weights = int(weight_bytes * linear_share * NF4_RATIO + weight_bytes * (1 - linear_share))
    else:
        weights = weight_bytes
    return weights + TRAIN_OVERHEAD_BYTES


def check_budget(
    model_dir: str | Path,
    quantized: bool,
    limit_reader: Callable[[], int | None] = cgroup_limit_bytes,
    available_reader: Callable[[], int | None] = available_bytes,
) -> Budget:
    est = estimate_peak_bytes(model_weight_bytes(model_dir), quantized)
    limits = [v for v in (limit_reader(), available_reader()) if v is not None]
    budget = Budget(est, min(limits) if limits else None)
    if not budget.fits:
        raise MemoryBudgetError(
            f"estimated peak {est / GIB:.1f} GiB exceeds the {budget.limit / GIB:.1f} GiB available"  # type: ignore[operator]
        )
    log.info(
        "memory budget: estimated peak %.1f GiB, limit %s",
        est / GIB,
        "none" if budget.limit is None else f"{budget.limit / GIB:.1f} GiB",
    )
    return budget


class MemoryWatchdog:
    """Polls memory usage; sets ``tripped`` when it exceeds ``threshold`` of the limit.

    The training loop treats a trip like a SIGTERM: it saves a checkpoint and stops training early
    instead of letting the box run out of unified memory.
    """

    def __init__(
        self,
        threshold: float = 0.95,
        interval_s: float = 2.0,
        usage_reader: Callable[[], int | None] = cgroup_usage_bytes,
        limit_reader: Callable[[], int | None] = cgroup_limit_bytes,
    ) -> None:
        self.threshold = threshold
        self.interval_s = interval_s
        self._usage = usage_reader
        self._limit = limit_reader
        self._stop = threading.Event()
        self.tripped = threading.Event()
        self.reason: str | None = None
        self._thread: threading.Thread | None = None

    def check_once(self) -> bool:
        limit = self._limit()
        usage = self._usage()
        if limit is None or usage is None:
            return False
        if usage >= self.threshold * limit:
            self.reason = (
                f"memory usage {usage / GIB:.1f} GiB reached {self.threshold:.0%} of the {limit / GIB:.1f} GiB limit"
            )
            self.tripped.set()
            return True
        return False

    def _run(self) -> None:
        while not self._stop.wait(self.interval_s):
            if self.check_once():
                log.warning("%s", self.reason)
                return

    def start(self) -> MemoryWatchdog:
        if self._limit() is None:
            log.info("no cgroup memory limit; memory watchdog disabled")
            return self
        self._thread = threading.Thread(target=self._run, name="ot-dream-memwatch", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
