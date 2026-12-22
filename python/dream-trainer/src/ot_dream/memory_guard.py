"""Memory guard rails (spec §2.6 "During Dream", §9 "Unified-memory OOM freezes the box").

On Strix Halo the GPU allocates from the same unified memory as the OS, so running out freezes the
box instead of raising a clean OOM. The trainer therefore:

* caps the PyTorch allocator at 80% (``PYTORCH_CUDA_ALLOC_CONF`` + per-process memory fraction),
* checks the estimated peak against the container's cgroup limit (``--memory 96g``) and the host's
  available memory before loading the model. The estimate reads the checkpoint's tensor headers and
  counts exactly the tensors :mod:`ot_dream.quant` turns into NF4 (linear layers *and* fused routed
  experts) at 4 bits and everything else (embeddings, n-gram tables, LM head, routers, norms) at 16,
* runs a watchdog that asks the run to checkpoint and stop when the *working set* approaches the
  cgroup limit. The working set is anonymous + kernel memory (``memory.current`` minus the
  reclaimable file cache, which reading 100 GB of safetensors fills right up to the limit) plus the
  GPU allocator's reserved memory (amdgpu GTT allocations are not charged to the memory cgroup), and
  the host's ``MemAvailable`` must stay above a floor, and
* reports ``peak_mem_gb`` in ``metrics.json``.
"""

from __future__ import annotations

import json
import logging
import os
import resource
import shutil
import struct
import sys
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from .quant import checkpoint_param_quantized

log = logging.getLogger("ot_dream.memory")

GIB = 1024**3
MIB = 1024**2
ALLOC_FRACTION = 0.8
ALLOC_CONF = "expandable_segments:True,garbage_collection_threshold:0.8"
#: Activations for 8K sequences with gradient checkpointing plus LoRA/optimizer state (§2.6).
TRAIN_OVERHEAD_BYTES = 12 * GIB
#: NF4 with double quant stores ~4.25 bits per 16-bit weight of a quantised tensor.
NF4_RATIO = 0.27
#: The watchdog also trips when the host has less than this much memory available.
MIN_AVAILABLE_BYTES = 2 * GIB
#: Minimum free disk space before a GPU training run writes caches, checkpoints and adapters.
MIN_DISK_BYTES_GPU = 10 * GIB
#: Lighter disk floor for small CPU synthetic/test runs.
MIN_DISK_BYTES_CPU = 256 * MIB
#: Flush the GPU caching allocator when unused reserved blocks exceed this slack.
GPU_CACHE_FLUSH_SLACK_BYTES = 4 * GIB


class MemoryBudgetError(RuntimeError):
    """The estimated peak does not fit the memory available to the trainer."""


class DiskSpaceError(RuntimeError):
    """The work or adapters filesystem does not have enough free space for a Dream night."""


def check_disk_space(
    paths: list[str | Path] | tuple[str | Path, ...],
    min_free_bytes: int,
    usage_reader: Callable[[Path], shutil._ntuple_diskusage] = shutil.disk_usage,
) -> dict[str, int]:
    """Verify every directory in ``paths`` has at least ``min_free_bytes`` free before training."""
    if min_free_bytes <= 0:
        return {}
    checked: dict[str, int] = {}
    for raw in paths:
        target = Path(raw)
        probe = target
        while not probe.exists() and probe != probe.parent:
            probe = probe.parent
        try:
            free = int(usage_reader(probe).free)
        except OSError as e:
            log.warning("cannot determine free disk space for %s: %s", target, e)
            continue
        checked[str(target)] = free
        if free < min_free_bytes:
            raise DiskSpaceError(
                f"insufficient free disk space on {target}: {free / GIB:.1f} GiB free, "
                f"need at least {min_free_bytes / GIB:.1f} GiB"
            )
    return checked


def configure_allocator(fraction: float = ALLOC_FRACTION) -> None:
    """Must run before the first CUDA/HIP allocation."""
    os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", ALLOC_CONF)
    os.environ.setdefault("PYTORCH_HIP_ALLOC_CONF", ALLOC_CONF)
    import torch

    if torch.cuda.is_available():
        for dev in range(torch.cuda.device_count()):
            try:
                free, total = torch.cuda.mem_get_info(dev)
            except Exception:
                free, total = 0, 0
            # On AMD unified-memory APUs (Strix Halo) with ttm.pages_limit expanded,
            # ROCm reports totalGlobalMem as ~50% of system RAM (e.g. 62.2 GiB) while
            # mem_get_info reports the full GTT pool as free (e.g. 116.4 GiB). Calling
            # set_per_process_memory_fraction(0.8) would cap allocations at 0.8 * total
            # (49.8 GiB), blocking 70-80 GiB loads that fit comfortably in GTT.
            # Skip the fraction cap when free > total; the container cgroup limit and
            # MemoryWatchdog guard unified memory instead.
            if total > 0 and free > total:
                log.info(
                    "unified-memory GPU %d reports %.1f GiB free > %.1f GiB total; "
                    "skipping %.0f%% per-process memory fraction cap",
                    dev,
                    free / GIB,
                    total / GIB,
                    fraction * 100,
                )
                continue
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


def _read_stat(path: Path) -> dict[str, int]:
    out: dict[str, int] = {}
    try:
        for line in path.read_text().splitlines():
            parts = line.split()
            if len(parts) == 2 and parts[1].isdigit():
                out[parts[0]] = int(parts[1])
    except OSError:
        return {}
    return out


def cgroup_limit_bytes(root: Path = Path("/sys/fs/cgroup")) -> int | None:
    """Memory limit of this process's cgroup (v2 ``memory.max`` or v1 ``memory.limit_in_bytes``)."""
    return _read_int(root / "memory.max") or _read_int(root / "memory" / "memory.limit_in_bytes")


def cgroup_usage_bytes(root: Path = Path("/sys/fs/cgroup")) -> int | None:
    """Raw ``memory.current`` (page cache included)."""
    return _read_int(root / "memory.current") or _read_int(root / "memory" / "memory.usage_in_bytes")


def cgroup_working_set_bytes(root: Path = Path("/sys/fs/cgroup")) -> int | None:
    """Memory the cgroup cannot reclaim: usage minus the file-backed page cache.

    ``memory.current`` counts the page cache of every safetensors shard read from ``/base``; the kernel
    only reclaims it at the limit, so the raw value sits near ``memory.max`` on a healthy run. Shared
    memory stays on the anon LRU, so subtracting ``active_file + inactive_file`` keeps it counted.
    """
    v2 = _read_int(root / "memory.current")
    if v2 is not None:
        stat = _read_stat(root / "memory.stat")
        file_cache = stat.get("active_file", 0) + stat.get("inactive_file", 0)
        return max(0, v2 - file_cache)
    v1 = _read_int(root / "memory" / "memory.usage_in_bytes")
    if v1 is not None:
        stat = _read_stat(root / "memory" / "memory.stat")
        file_cache = stat.get("total_active_file", stat.get("active_file", 0)) + stat.get(
            "total_inactive_file", stat.get("inactive_file", 0)
        )
        return max(0, v1 - file_cache)
    return None


def device_reserved_bytes() -> int:
    """Bytes held by the GPU caching allocator (GTT on Strix Halo, not charged to the memory cgroup)."""
    import torch

    if not torch.cuda.is_available():
        return 0
    return sum(int(torch.cuda.memory_reserved(d)) for d in range(torch.cuda.device_count()))


def device_allocated_bytes() -> int:
    """Live bytes allocated on the GPU (excludes unused caching-allocator reservations)."""
    import torch

    if not torch.cuda.is_available():
        return 0
    return sum(int(torch.cuda.memory_allocated(d)) for d in range(torch.cuda.device_count()))


def release_gpu_cache(min_unused_bytes: int = 0) -> bool:
    """Return unused PyTorch caching-allocator blocks to the OS/GTT pool.

    On unified-memory APUs where per-process memory fractions are skipped, varied sequence lengths
    (e.g. batched MC evals followed by 16K needle evals) can leave tens of GiB of dead blocks in
    ``memory_reserved()`` and trip :class:`MemoryWatchdog` even while live allocations sit far
    below the limit.
    """
    import torch

    if not torch.cuda.is_available():
        return False
    if min_unused_bytes > 0:
        unused = max(0, device_reserved_bytes() - device_allocated_bytes())
        if unused < min_unused_bytes:
            return False
    torch.cuda.empty_cache()
    return True


def trainer_usage_bytes(root: Path = Path("/sys/fs/cgroup")) -> int | None:
    """The watchdog's default usage reader: cgroup working set + GPU allocator reservations."""
    ws = cgroup_working_set_bytes(root)
    if ws is None:
        return None
    return ws + device_reserved_bytes()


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


# ---------------------------------------------------------------------------
# Pre-load estimate
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class WeightBreakdown:
    """Parameter counts of a checkpoint, split by what an NF4 load does with them."""

    quantized_params: int
    kept_params: int

    @property
    def total_params(self) -> int:
        return self.quantized_params + self.kept_params


def _safetensors_header(path: Path) -> dict[str, dict[str, object]]:
    with path.open("rb") as f:
        raw = f.read(8)
        if len(raw) != 8:
            raise ValueError(f"{path}: not a safetensors file")
        (n,) = struct.unpack("<Q", raw)
        if n > 100 * 1024 * 1024:
            raise ValueError(f"{path}: implausible safetensors header size {n}")
        header = json.loads(f.read(n))
    header.pop("__metadata__", None)
    return header


def checkpoint_breakdown(model_dir: str | Path) -> WeightBreakdown:
    """Count quantised vs kept parameters from the shard headers (no tensor data is read).

    A shard whose header cannot be parsed counts as kept, sized from its file (2 bytes per parameter),
    so the estimate errs high.
    """
    quantized = kept = 0
    for shard in sorted(Path(model_dir).glob("*.safetensors")):
        try:
            header = _safetensors_header(shard)
        except (OSError, ValueError) as e:
            log.warning("cannot read %s: %s; counting it as unquantised", shard, e)
            kept += shard.stat().st_size // 2
            continue
        for name, info in header.items():
            shape = tuple(int(d) for d in info.get("shape", ()))  # type: ignore[union-attr]
            numel = 1
            for d in shape:
                numel *= d
            if checkpoint_param_quantized(name, shape):
                quantized += numel
            else:
                kept += numel
    return WeightBreakdown(quantized, kept)


@dataclass(frozen=True)
class Budget:
    estimate: int
    limit: int | None

    @property
    def fits(self) -> bool:
        return self.limit is None or self.estimate <= self.limit


def estimate_peak_bytes(weights: WeightBreakdown, quantized: bool, dtype_bytes: int = 2) -> int:
    """Peak estimate: NF4 tensors at ~4.25 bits, the rest at ``dtype_bytes``, plus training overhead.

    For Qwen4-35B-A3B that is ~17.5 GB of NF4 (linear layers and routed experts) plus ~40 GB of bf16
    n-gram embeddings and the 12 GB activation/optimizer allowance: the 70-80 GB peak of spec §2.6.
    """
    if quantized:
        resident = int(weights.quantized_params * dtype_bytes * NF4_RATIO) + weights.kept_params * dtype_bytes
    else:
        resident = weights.total_params * dtype_bytes
    return resident + TRAIN_OVERHEAD_BYTES


def check_budget(
    model_dir: str | Path,
    quantized: bool,
    limit_reader: Callable[[], int | None] = cgroup_limit_bytes,
    available_reader: Callable[[], int | None] = available_bytes,
    dtype_bytes: int = 2,
) -> Budget:
    weights = checkpoint_breakdown(model_dir)
    est = estimate_peak_bytes(weights, quantized, dtype_bytes)
    limits = [v for v in (limit_reader(), available_reader()) if v is not None]
    budget = Budget(est, min(limits) if limits else None)
    if not budget.fits:
        raise MemoryBudgetError(
            f"estimated peak {est / GIB:.1f} GiB exceeds the {budget.limit / GIB:.1f} GiB available "  # type: ignore[operator]
            f"({weights.quantized_params / 1e9:.2f}B parameters NF4, {weights.kept_params / 1e9:.2f}B kept)"
        )
    log.info(
        "memory budget: estimated peak %.1f GiB (%.2fB params NF4, %.2fB kept), limit %s",
        est / GIB,
        weights.quantized_params / 1e9,
        weights.kept_params / 1e9,
        "none" if budget.limit is None else f"{budget.limit / GIB:.1f} GiB",
    )
    return budget


# ---------------------------------------------------------------------------
# Watchdog
# ---------------------------------------------------------------------------


class MemoryWatchdog:
    """Polls memory; sets ``tripped`` (and calls ``on_trip`` with the reason, from the watchdog thread)
    when the working set exceeds ``threshold`` of the cgroup limit or the host's available memory drops
    below ``min_available``.

    The run treats a trip like a SIGTERM: ``on_trip`` is its ``StopFlags.request``, so it saves what it
    can and stops instead of letting the box run out of unified memory, and a trip while the model is
    loading aborts the load at once.
    """

    def __init__(
        self,
        threshold: float = 0.95,
        interval_s: float = 2.0,
        usage_reader: Callable[[], int | None] = trainer_usage_bytes,
        limit_reader: Callable[[], int | None] = cgroup_limit_bytes,
        available_reader: Callable[[], int | None] = available_bytes,
        min_available: int = MIN_AVAILABLE_BYTES,
        on_trip: Callable[[str], None] | None = None,
    ) -> None:
        self.threshold = threshold
        self.interval_s = interval_s
        self._usage = usage_reader
        self._limit = limit_reader
        self._available = available_reader
        self.min_available = min_available
        self.on_trip = on_trip
        self._stop = threading.Event()
        self.tripped = threading.Event()
        self.reason: str | None = None
        self._thread: threading.Thread | None = None

    def check_once(self) -> bool:
        limit = self._limit()
        usage = self._usage() if limit is not None else None
        if limit is not None and usage is not None and usage >= self.threshold * limit:
            self.reason = (
                f"memory usage {usage / GIB:.1f} GiB reached {self.threshold:.0%} of the {limit / GIB:.1f} GiB limit"
            )
            self.tripped.set()
            return True
        avail = self._available()
        if avail is not None and avail < self.min_available:
            self.reason = (
                f"host memory available fell to {avail / GIB:.1f} GiB (floor {self.min_available / GIB:.1f} GiB)"
            )
            self.tripped.set()
            return True
        return False

    def _run(self) -> None:
        while not self._stop.wait(self.interval_s):
            if self.check_once():
                ws = cgroup_working_set_bytes()
                res = device_reserved_bytes()
                stat = _read_stat(Path("/sys/fs/cgroup/memory.stat"))
                try:
                    import torch

                    alloc = (
                        sum(int(torch.cuda.memory_allocated(d)) for d in range(torch.cuda.device_count()))
                        if torch.cuda.is_available()
                        else 0
                    )
                except Exception:
                    alloc = 0
                log.warning(
                    "%s (ws=%.1f GiB, gpu_res=%.1f GiB, gpu_alloc=%.1f GiB, anon=%.1f GiB, "
                    "file=%.1f GiB, active_file=%.1f GiB, inactive_file=%.1f GiB, shmem=%.1f GiB)",
                    self.reason,
                    (ws or 0) / GIB,
                    res / GIB,
                    alloc / GIB,
                    stat.get("anon", 0) / GIB,
                    stat.get("file", 0) / GIB,
                    stat.get("active_file", 0) / GIB,
                    stat.get("inactive_file", 0) / GIB,
                    stat.get("shmem", 0) / GIB,
                )
                if self.on_trip is not None and self.reason is not None:
                    self.on_trip(self.reason)
                return

    def start(self) -> MemoryWatchdog:
        if self._limit() is None and self._available() is None:
            log.info("no cgroup limit and no /proc/meminfo; memory watchdog disabled")
            return self
        self._thread = threading.Thread(target=self._run, name="ot-dream-memwatch", daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
