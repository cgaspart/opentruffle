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
    WeightBreakdown,
    available_bytes,
    cgroup_limit_bytes,
    cgroup_usage_bytes,
    cgroup_working_set_bytes,
    check_budget,
    checkpoint_breakdown,
    estimate_peak_bytes,
    model_weight_bytes,
    peak_mem_gb,
    trainer_usage_bytes,
)

NO_MEMINFO = lambda: None  # noqa: E731 - keeps the watchdog tests independent of the host's /proc/meminfo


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


def test_working_set_excludes_the_page_cache(tmp_path: Path) -> None:
    # A healthy run right after reading 60 GiB of shards: memory.current sits near the limit, but
    # almost all of it is reclaimable file cache.
    (tmp_path / "memory.current").write_text(str(90 * GIB))
    (tmp_path / "memory.stat").write_text(
        f"anon {20 * GIB}\nfile {70 * GIB}\nactive_file {30 * GIB}\ninactive_file {40 * GIB}\nshmem 0\n"
    )
    assert cgroup_usage_bytes(tmp_path) == 90 * GIB
    assert cgroup_working_set_bytes(tmp_path) == 20 * GIB
    assert trainer_usage_bytes(tmp_path) == 20 * GIB  # no GPU in the tests: nothing reserved
    (tmp_path / "memory.stat").unlink()
    assert cgroup_working_set_bytes(tmp_path) == 90 * GIB  # no stat: count everything (err high)
    v1 = tmp_path / "v1"
    (v1 / "memory").mkdir(parents=True)
    (v1 / "memory" / "memory.usage_in_bytes").write_text(str(10 * GIB))
    (v1 / "memory" / "memory.stat").write_text(f"total_active_file {GIB}\ntotal_inactive_file {3 * GIB}\n")
    assert cgroup_working_set_bytes(v1) == 6 * GIB
    assert cgroup_working_set_bytes(tmp_path / "none") is None
    assert trainer_usage_bytes(tmp_path / "none") is None


def test_watchdog_ignores_file_cache_near_the_limit(tmp_path: Path) -> None:
    (tmp_path / "memory.max").write_text(str(96 * GIB))
    (tmp_path / "memory.current").write_text(str(95 * GIB))
    (tmp_path / "memory.stat").write_text(f"active_file {40 * GIB}\ninactive_file {35 * GIB}\n")
    dog = MemoryWatchdog(
        usage_reader=lambda: trainer_usage_bytes(tmp_path),
        limit_reader=lambda: cgroup_limit_bytes(tmp_path),
        available_reader=NO_MEMINFO,
    )
    assert dog.check_once() is False  # 20 GiB working set
    (tmp_path / "memory.stat").write_text(f"active_file {GIB}\ninactive_file 0\n")
    assert dog.check_once() is True  # 94 GiB of anonymous memory: trip


def test_watchdog_trips_on_low_host_memory() -> None:
    avail = {"v": 30 * GIB}
    dog = MemoryWatchdog(usage_reader=lambda: None, limit_reader=lambda: None, available_reader=lambda: avail["v"])
    assert dog.check_once() is False
    avail["v"] = GIB
    assert dog.check_once() is True and dog.reason is not None and "available fell to 1.0 GiB" in dog.reason


def test_available_bytes(tmp_path: Path) -> None:
    meminfo = tmp_path / "meminfo"
    meminfo.write_text("MemTotal:       131072000 kB\nMemAvailable:    1048576 kB\n")
    assert available_bytes(meminfo) == GIB
    meminfo.write_text("MemTotal: 1 kB\n")
    assert available_bytes(meminfo) is None
    assert available_bytes(tmp_path / "missing") is None


def test_estimate_matches_the_spec_envelope() -> None:
    # Qwen4-35B-A3B: ~33B parameters in linear layers and routed experts (NF4), ~20B in the bf16
    # n-gram embeddings, token embeddings, lm_head and norms (kept).
    qwen4 = WeightBreakdown(quantized_params=33_000_000_000, kept_params=20_000_000_000)
    est = estimate_peak_bytes(qwen4, quantized=True)
    assert 70e9 <= est <= 80e9  # §2.6: 70-80 GB peak with NF4 + bf16 engram embeddings
    w = WeightBreakdown(quantized_params=GIB, kept_params=GIB)
    assert estimate_peak_bytes(w, quantized=False) == 4 * GIB + TRAIN_OVERHEAD_BYTES
    assert estimate_peak_bytes(w, quantized=False, dtype_bytes=4) == 8 * GIB + TRAIN_OVERHEAD_BYTES
    assert estimate_peak_bytes(w, quantized=True) == int(2 * GIB * NF4_RATIO) + 2 * GIB + TRAIN_OVERHEAD_BYTES


def _save(path: Path, tensors: dict[str, tuple[int, ...]]) -> None:
    import numpy as np
    from safetensors.numpy import save_file

    save_file({k: np.zeros(v, dtype=np.float16) for k, v in tensors.items()}, str(path))


def test_checkpoint_breakdown_reads_shard_headers(tmp_path: Path) -> None:
    _save(
        tmp_path / "model-00001-of-00002.safetensors",
        {
            "model.embed_tokens.weight": (64, 8),  # kept
            "model.layers.0.self_attn.q_proj.weight": (16, 8),  # NF4
            "model.layers.0.mlp.experts.gate_up_proj": (4, 32, 8),  # fused experts: NF4
            "model.layers.0.mlp.experts.down_proj": (4, 8, 16),  # NF4
            "model.layers.0.mlp.gate.weight": (4, 8),  # router: kept
            "model.layers.0.input_layernorm.weight": (8,),  # 1-D: kept
        },
    )
    _save(
        tmp_path / "model-00002-of-00002.safetensors",
        {
            "model.layers.1.engram.ngram_embed.weight": (128, 8),  # n-gram embeddings: kept
            "model.layers.1.mlp.shared_expert.up_proj.weight": (16, 8),  # NF4
            "model.layers.1.mlp.shared_expert_gate.weight": (1, 8),  # kept
            "lm_head.weight": (64, 8),  # kept
        },
    )
    b = checkpoint_breakdown(tmp_path)
    assert b.quantized_params == 16 * 8 + 4 * 32 * 8 + 4 * 8 * 16 + 16 * 8
    assert b.kept_params == 64 * 8 + 4 * 8 + 8 + 128 * 8 + 8 + 64 * 8
    (tmp_path / "model-00003-of-00003.safetensors").write_bytes(b"\x01" * 400)  # unreadable header
    assert checkpoint_breakdown(tmp_path).kept_params == b.kept_params + 200  # sized from the file, kept


def test_tiny_checkpoint_breakdown_counts_every_parameter(tiny_base: Path) -> None:
    from transformers import Qwen4MoeConfig, Qwen4MoeForConditionalGeneration

    # The whole checkpoint, vision included: the trainer loads a little less than this.
    model = Qwen4MoeForConditionalGeneration(Qwen4MoeConfig.from_pretrained(str(tiny_base)))
    b = checkpoint_breakdown(tiny_base)
    assert b.total_params == sum(t.numel() for t in model.state_dict().values())
    assert b.quantized_params > b.kept_params > 0


def test_check_budget(tmp_path: Path) -> None:
    _save(tmp_path / "model.safetensors", {"model.layers.0.self_attn.q_proj.weight": (512, 512)})
    assert model_weight_bytes(tmp_path) == (tmp_path / "model.safetensors").stat().st_size
    ok = check_budget(tmp_path, False, lambda: 96 * GIB, lambda: 100 * GIB)
    assert ok.fits and ok.limit == 96 * GIB
    assert ok.estimate == 512 * 512 * 2 + TRAIN_OVERHEAD_BYTES
    assert check_budget(tmp_path, True, lambda: None, lambda: None).estimate < ok.estimate
    assert check_budget(tmp_path, False, lambda: None, lambda: None).limit is None
    with pytest.raises(MemoryBudgetError, match=r"exceeds the 4\.0 GiB available \(0\.00B parameters NF4"):
        check_budget(tmp_path, False, lambda: 96 * GIB, lambda: 4 * GIB)


def test_watchdog_trips_near_the_limit() -> None:
    usage = {"v": 50 * GIB}
    dog = MemoryWatchdog(
        threshold=0.95, usage_reader=lambda: usage["v"], limit_reader=lambda: 96 * GIB, available_reader=NO_MEMINFO
    )
    assert dog.check_once() is False and not dog.tripped.is_set()
    usage["v"] = 92 * GIB
    assert dog.check_once() is True
    assert dog.tripped.is_set() and dog.reason is not None and "95%" in dog.reason
    assert (
        MemoryWatchdog(usage_reader=lambda: None, limit_reader=lambda: GIB, available_reader=NO_MEMINFO).check_once()
        is False
    )


def test_watchdog_thread() -> None:
    usage = {"v": 0}
    dog = MemoryWatchdog(
        interval_s=0.01, usage_reader=lambda: usage["v"], limit_reader=lambda: 100, available_reader=NO_MEMINFO
    ).start()
    try:
        usage["v"] = 99
        assert dog.tripped.wait(timeout=5)
    finally:
        dog.stop()
    idle = MemoryWatchdog(limit_reader=lambda: None, available_reader=NO_MEMINFO).start()
    assert idle._thread is None  # nothing to watch: no thread
    idle.stop()
    assert not idle.tripped.is_set()


def test_configure_allocator_skips_cap_on_unified_memory_gtt(monkeypatch: pytest.MonkeyPatch) -> None:
    import torch

    from ot_dream.memory_guard import configure_allocator

    calls: list[tuple[float, int]] = []
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "device_count", lambda: 1)
    monkeypatch.setattr(torch.cuda, "set_per_process_memory_fraction", lambda f, d: calls.append((f, d)))

    # Discrete GPU (free <= total): applies the 80% fraction cap.
    monkeypatch.setattr(torch.cuda, "mem_get_info", lambda _d: (40 * GIB, 48 * GIB))
    configure_allocator(0.8)
    assert calls == [(0.8, 0)]

    # Strix Halo unified-memory APU (expanded GTT free > reported total): skips the fraction cap.
    calls.clear()
    monkeypatch.setattr(torch.cuda, "mem_get_info", lambda _d: (116 * GIB, 62 * GIB))
    configure_allocator(0.8)
    assert calls == []


def test_check_disk_space(tmp_path: Path) -> None:
    from collections import namedtuple

    from ot_dream.memory_guard import DiskSpaceError, check_disk_space

    Usage = namedtuple("usage", ["total", "used", "free"])
    sub = tmp_path / "does-not-exist-yet" / "night"
    res = check_disk_space((sub,), 10 * GIB, usage_reader=lambda _p: Usage(100 * GIB, 50 * GIB, 50 * GIB))
    assert res[str(sub)] == 50 * GIB
    assert check_disk_space((sub,), 0) == {}
    with pytest.raises(DiskSpaceError, match=r"2\.0 GiB free, need at least 10\.0 GiB"):
        check_disk_space((sub,), 10 * GIB, usage_reader=lambda _p: Usage(100 * GIB, 98 * GIB, 2 * GIB))


def test_release_gpu_cache_respects_slack_threshold(monkeypatch: pytest.MonkeyPatch) -> None:
    import torch

    from ot_dream.memory_guard import release_gpu_cache

    flushed = 0

    def fake_empty_cache() -> None:
        nonlocal flushed
        flushed += 1

    monkeypatch.setattr(torch.cuda, "empty_cache", fake_empty_cache)
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    assert release_gpu_cache() is False
    assert flushed == 0

    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "device_count", lambda: 1)
    monkeypatch.setattr(torch.cuda, "memory_reserved", lambda _d: 22 * GIB)
    monkeypatch.setattr(torch.cuda, "memory_allocated", lambda _d: 20 * GIB)

    # 2 GiB unused < 4 GiB slack: skip flush.
    assert release_gpu_cache(4 * GIB) is False
    assert flushed == 0

    # 2 GiB unused >= 2 GiB slack: flush.
    assert release_gpu_cache(2 * GIB) is True
    assert flushed == 1

    # Unconditional flush (min_unused_bytes=0): always flush.
    assert release_gpu_cache() is True
    assert flushed == 2


def test_peak_mem_is_positive() -> None:
    assert peak_mem_gb() > 0
