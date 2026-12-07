"""Memory guard rails: cgroup limits, the pre-load budget check and the watchdog (§2.6, §9)."""

from __future__ import annotations

from pathlib import Path

import pytest

from ot_dream.memory_guard import (
    GIB,
    NF4_RATIO,
    TRAIN_OVERHEAD_BYTES,
    MemoryBudgetError,
    MemoryWatchdog,
    available_bytes,
    cgroup_limit_bytes,
    cgroup_usage_bytes,
    check_budget,
    estimate_peak_bytes,
    model_weight_bytes,
    peak_mem_gb,
)


def test_cgroup_v2(tmp_path: Path) -> None:
    (tmp_path / "memory.max").write_text("103079215104\n")
    (tmp_path / "memory.current").write_text("1073741824\n")
    assert cgroup_limit_bytes(tmp_path) == 96 * GIB
    assert cgroup_usage_bytes(tmp_path) == GIB


def test_cgroup_unlimited_and_v1(tmp_path: Path) -> None:
    (tmp_path / "memory.max").write_text("max\n")
    assert cgroup_limit_bytes(tmp_path) is None
    v1 = tmp_path / "memory"
    v1.mkdir()
    (v1 / "memory.limit_in_bytes").write_text(str(2 * GIB))
    (v1 / "memory.usage_in_bytes").write_text(str(GIB))
    assert cgroup_limit_bytes(tmp_path) == 2 * GIB
    assert cgroup_usage_bytes(tmp_path) == GIB
    (v1 / "memory.limit_in_bytes").write_text("9223372036854771712")  # v1 "unlimited"
    assert cgroup_limit_bytes(tmp_path) is None
    assert cgroup_limit_bytes(tmp_path / "nope") is None


def test_available_bytes(tmp_path: Path) -> None:
    meminfo = tmp_path / "meminfo"
    meminfo.write_text("MemTotal:       131072000 kB\nMemAvailable:    1048576 kB\n")
    assert available_bytes(meminfo) == GIB
    meminfo.write_text("MemTotal: 1 kB\n")
    assert available_bytes(meminfo) is None
    assert available_bytes(tmp_path / "missing") is None


def test_estimate_matches_the_spec_envelope() -> None:
    qwen4_bf16 = 114 * GIB
    est = estimate_peak_bytes(qwen4_bf16, quantized=True)
    assert 65 * GIB < est < 80 * GIB  # §2.6: 70-80 GB peak with NF4 + bf16 engram embeddings
    assert estimate_peak_bytes(10 * GIB, quantized=False) == 10 * GIB + TRAIN_OVERHEAD_BYTES
    assert (
        estimate_peak_bytes(10 * GIB, quantized=True, linear_share=1.0)
        == int(10 * GIB * NF4_RATIO) + TRAIN_OVERHEAD_BYTES
    )


def test_check_budget(tmp_path: Path) -> None:
    (tmp_path / "model-00001.safetensors").write_bytes(b"\0" * 1000)
    (tmp_path / "model-00002.safetensors").write_bytes(b"\0" * 24)
    assert model_weight_bytes(tmp_path) == 1024
    ok = check_budget(tmp_path, False, lambda: 96 * GIB, lambda: 100 * GIB)
    assert ok.fits and ok.limit == 96 * GIB
    assert check_budget(tmp_path, False, lambda: None, lambda: None).limit is None
    with pytest.raises(MemoryBudgetError, match=r"exceeds the 4\.0 GiB available"):
        check_budget(tmp_path, False, lambda: 96 * GIB, lambda: 4 * GIB)


def test_watchdog_trips_near_the_limit() -> None:
    usage = {"v": 50 * GIB}
    dog = MemoryWatchdog(threshold=0.95, usage_reader=lambda: usage["v"], limit_reader=lambda: 96 * GIB)
    assert dog.check_once() is False and not dog.tripped.is_set()
    usage["v"] = 92 * GIB
    assert dog.check_once() is True
    assert dog.tripped.is_set() and dog.reason is not None and "95%" in dog.reason
    assert MemoryWatchdog(usage_reader=lambda: None, limit_reader=lambda: GIB).check_once() is False


def test_watchdog_thread() -> None:
    usage = {"v": 0}
    dog = MemoryWatchdog(interval_s=0.01, usage_reader=lambda: usage["v"], limit_reader=lambda: 100).start()
    try:
        usage["v"] = 99
        assert dog.tripped.wait(timeout=5)
    finally:
        dog.stop()
    idle = MemoryWatchdog(limit_reader=lambda: None).start()  # no limit: never starts a thread
    idle.stop()
    assert not idle.tripped.is_set()


def test_peak_mem_is_positive() -> None:
    assert peak_mem_gb() > 0
