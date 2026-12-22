"""Teacher pre-pass and its top-k cache (spec §4.7.4 step 1)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import torch

from conftest import dataset_lines
from ot_dream.config import DATASET_RECORD
from ot_dream.data import prepare
from ot_dream.modeling import CANDIDATE, attach_candidate, load_base_model
from ot_dream.targets import resolve_for_model
from ot_dream.teacher import (
    Interrupted,
    TeacherCache,
    TeacherEntry,
    base_signature,
    fingerprint,
    teacher_prepass,
)

K = 8


@pytest.fixture(scope="module")
def setup(tiny_base: Path, tokenizer: Any) -> dict[str, Any]:
    records = [DATASET_RECORD.validate_python(line) for line in dataset_lines()]
    data = prepare(records, tokenizer, max_len=1024, edge_mask=4)
    model = load_base_model(str(tiny_base), torch.device("cpu"), quantize=False)
    targets = resolve_for_model(model)
    peft_model = attach_candidate(model, list(targets.names), r=4, alpha=8, dropout=0.0, init_adapter_dir=None)
    with torch.no_grad():
        for name, p in peft_model.named_parameters():
            if "lora_B" in name:
                p.normal_(0, 0.5)
    return {"model": peft_model, "examples": data.train_lessons[:3], "base": str(tiny_base)}


def test_entries_are_top_k_plus_other_and_sum_to_one(setup: dict[str, Any]) -> None:
    cache = teacher_prepass(setup["model"], setup["examples"], K, CANDIDATE, "fp")
    assert len(cache) == 3 and cache.k == K
    for ex in setup["examples"]:
        e = cache.get(ex.id)
        assert e.idx.shape == (ex.teacher.span_len, K) == e.logp.shape
        assert e.other.shape == (ex.teacher.span_len,)
        assert torch.all(e.logp[:, :-1] >= e.logp[:, 1:]), "top-k must be sorted"
        mass = e.logp.exp().sum(-1) + e.other.exp()
        torch.testing.assert_close(mass, torch.ones_like(mass), atol=1e-4, rtol=0)


def test_adapter_selection_changes_the_teacher(setup: dict[str, Any]) -> None:
    with_adapter = teacher_prepass(setup["model"], setup["examples"][:1], K, CANDIDATE, "a")
    bare = teacher_prepass(setup["model"], setup["examples"][:1], K, None, "b")
    ex_id = setup["examples"][0].id
    assert not torch.allclose(with_adapter.get(ex_id).logp, bare.get(ex_id).logp)
    assert setup["model"].active_adapter == CANDIDATE


def test_cache_roundtrip_and_reuse(setup: dict[str, Any], tmp_path: Path) -> None:
    path = tmp_path / "teacher_topk.safetensors"
    fp = fingerprint(setup["examples"], K, None, setup["base"])
    first = teacher_prepass(setup["model"], setup["examples"], K, CANDIDATE, fp, path)
    assert path.is_file() and not path.with_name(path.name + ".tmp").exists()
    loaded = TeacherCache.load(path)
    assert loaded.fingerprint == fp and loaded.k == K
    for ex in setup["examples"]:
        a, b = first.get(ex.id), loaded.get(ex.id)
        assert torch.equal(a.idx, b.idx) and b.idx.dtype == torch.int64
        torch.testing.assert_close(a.logp, b.logp)
        torch.testing.assert_close(a.other, b.other)

    seen: list[tuple[int, int]] = []

    def explode() -> bool:
        raise AssertionError("a matching cache must not run the model")

    reused = teacher_prepass(
        setup["model"], setup["examples"], K, CANDIDATE, fp, path, lambda d, t: seen.append((d, t)), explode
    )
    assert len(reused) == 3
    assert seen == [(3, 3)]


def test_stale_or_corrupt_cache_is_recomputed(setup: dict[str, Any], tmp_path: Path) -> None:
    path = tmp_path / "cache.safetensors"
    stale = TeacherCache(
        {"other": TeacherEntry(torch.zeros(1, K, dtype=torch.long), torch.zeros(1, K), torch.zeros(1))}, "old", K
    )
    stale.save(path)
    out = teacher_prepass(setup["model"], setup["examples"][:1], K, CANDIDATE, "new", path)
    assert out.fingerprint == "new" and setup["examples"][0].id in out
    assert TeacherCache.load(path).fingerprint == "new"

    path.write_bytes(b"not a safetensors file")
    out = teacher_prepass(setup["model"], setup["examples"][:1], K, CANDIDATE, "new", path)
    assert len(out) == 1


def test_non_cache_file_is_rejected(tmp_path: Path) -> None:
    from safetensors.torch import save_file

    save_file({"x": torch.zeros(1)}, str(tmp_path / "x.safetensors"))
    with pytest.raises(ValueError, match="not a teacher"):
        TeacherCache.load(tmp_path / "x.safetensors")


def test_fingerprint_tracks_inputs_and_adapter(setup: dict[str, Any], tmp_path: Path) -> None:
    ex = setup["examples"]
    adapter = tmp_path / "adapter"
    adapter.mkdir()
    (adapter / "adapter_model.safetensors").write_bytes(b"x")
    base = fingerprint(ex, K, str(adapter), setup["base"])
    assert base == fingerprint(ex, K, str(adapter), setup["base"])
    assert base != fingerprint(ex, K + 1, str(adapter), setup["base"])
    assert base != fingerprint(ex[:2], K, str(adapter), setup["base"])
    assert base != fingerprint(ex, K, None, setup["base"])
    (adapter / "adapter_model.safetensors").write_bytes(b"xy")
    assert base != fingerprint(ex, K, str(adapter), setup["base"])


def test_fingerprint_tracks_the_base_weights(setup: dict[str, Any], tmp_path: Path) -> None:
    import os
    import shutil

    base = tmp_path / "base"
    shutil.copytree(setup["base"], base)
    ex = setup["examples"]
    before = fingerprint(ex, K, None, str(base))
    assert before == fingerprint(ex, K, None, str(base))
    assert base_signature(base) == base_signature(base)
    # Same path, same config and tokenizer, new weights (a model update): the cache must not match.
    shard = next(base.glob("*.safetensors"))
    st = shard.stat()
    os.utime(shard, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
    assert fingerprint(ex, K, None, str(base)) != before
    after_touch = fingerprint(ex, K, None, str(base))
    (base / "config.json").write_text((base / "config.json").read_text().replace("}", ' , "x": 1}', 1))
    assert fingerprint(ex, K, None, str(base)) != after_touch


def test_interrupted_pass_saves_a_partial_cache_and_resumes(setup: dict[str, Any], tmp_path: Path) -> None:
    path = tmp_path / "teacher_topk.safetensors"
    examples = setup["examples"]
    calls = {"n": 0}

    def stop_after_two() -> bool:
        calls["n"] += 1
        return calls["n"] > 2

    with pytest.raises(Interrupted) as info:
        teacher_prepass(setup["model"], examples, K, CANDIDATE, "fp", path, should_stop=stop_after_two)
    assert info.value.describe() == "stop requested during the teacher pre-pass; teacher cache with 2/3 examples saved"
    partial = TeacherCache.load(path)
    assert not partial.complete and len(partial) == 2

    computed: list[int] = []
    done = teacher_prepass(setup["model"], examples, K, CANDIDATE, "fp", path, progress=lambda d, t: computed.append(d))
    assert computed == [3]  # only the missing example ran through the model
    assert len(done) == 3 and TeacherCache.load(path).complete
    for ex_id, entry in partial.entries.items():
        assert torch.equal(done.get(ex_id).idx, entry.idx)
    # A different fingerprint reuses nothing: stopped before the first example, nothing is saved.
    with pytest.raises(Interrupted) as info:
        teacher_prepass(setup["model"], examples, K, CANDIDATE, "other", path, should_stop=lambda: True)
    assert info.value.saved is None and info.value.describe().endswith("nothing was saved")
    assert TeacherCache.load(path).fingerprint == "fp"  # the matching cache on disk is left alone


def test_stop_request_interrupts_and_restores_mode(setup: dict[str, Any]) -> None:
    model = setup["model"]
    model.train()

    def stop() -> bool:
        return True

    stop.reason = "received SIGTERM"  # type: ignore[attr-defined]
    with pytest.raises(Interrupted, match="received SIGTERM during the teacher pre-pass"):
        teacher_prepass(model, setup["examples"], K, CANDIDATE, "fp", should_stop=stop)
    assert model.training


def test_order_lessons_round_robin_and_budgeted_teacher_prepass(setup: dict[str, Any], tmp_path: Path) -> None:
    from ot_dream.data import LessonExample, TokenSeq
    from ot_dream.teacher import order_lessons_round_robin

    seq = TokenSeq((1, 2, 3, 4), 2)
    raw = [
        LessonExample("a0", "L1", "voice", seq, seq),
        LessonExample("a1", "L1", "voice", seq, seq),
        LessonExample("a2", "L1", "voice", seq, seq),
        LessonExample("b0", "L2", "intent", seq, seq),
        LessonExample("b1", "L2", "intent", seq, seq),
        LessonExample("c0", "L3", "tool_use", seq, seq),
    ]
    assert [ex.id for ex in order_lessons_round_robin(raw)] == ["a0", "b0", "c0", "a1", "b1", "a2"]

    now = [0.0]

    def fake_clock() -> float:
        now[0] += 10.0
        return now[0]

    path = tmp_path / "budgeted.safetensors"
    cache = teacher_prepass(
        setup["model"],
        setup["examples"],
        K,
        CANDIDATE,
        "fp-budget",
        path,
        budget_s=15.0,
        min_examples=2,
        clock=fake_clock,
    )
    assert len(cache) == 2 and not cache.complete
    assert cache.forward_tok_per_s is not None and cache.forward_tok_per_s > 0
