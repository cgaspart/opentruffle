"""Likelihood evals: aggregation, paired bootstrap, the regression rule and pack loading (§4.7.5)."""

from __future__ import annotations

import json
import math
import shutil
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from ot_dream.data import AnchorExample, PersonalizationExample, TokenSeq
from ot_dream.evals_likelihood import (
    MIN_JUDGE_ITEMS,
    EvalTask,
    PackError,
    Scores,
    Unit,
    aggregate,
    build_pack_tasks,
    build_result,
    compare,
    judge,
    load_items,
    load_manifest,
    load_pack_anchors,
    paired_bootstrap_se,
    reduce_unit,
    regression_delta,
    result_is_finite,
)
from ot_dream.personalization import build_personalization_tasks, margin


def _task(task: str, measure: str = "ppl", normalize: bool = False, higher: bool = False) -> EvalTask:
    return EvalTask("m", "likelihood", task, measure, higher, normalize=normalize)  # type: ignore[arg-type]


def test_aggregate_measures() -> None:
    num = np.array([-2.0, -4.0])
    den = np.array([2.0, 2.0])
    assert aggregate("ppl", num, den) == pytest.approx(math.exp(1.5))
    assert aggregate("loglik", num, den) == pytest.approx(-1.5)
    assert aggregate("accuracy", np.array([1.0, 0.0, 1.0, 1.0]), np.ones(4)) == pytest.approx(75.0)
    assert aggregate("margin", np.array([0.5, -0.1]), np.ones(2)) == pytest.approx(0.2)
    assert math.isnan(aggregate("ppl", np.zeros(0), np.zeros(0)))


def test_reduce_unit_per_task() -> None:
    unit = Unit("u", (), answer=1)
    lp = [np.array([-1.0, -1.0, -1.0])]
    assert reduce_unit(_task("text"), unit, lp) == (-3.0, 3.0)
    # mc: raw sum picks the short option, length-normalised picks the better per-token option.
    choices = [np.array([-0.9]), np.array([-0.5, -0.5])]
    assert reduce_unit(_task("mc", "accuracy"), unit, choices) == (0.0, 1.0)
    assert reduce_unit(_task("mc", "accuracy"), Unit("u", (), answer=0), choices) == (1.0, 1.0)
    assert reduce_unit(_task("mc", "accuracy", normalize=True), unit, choices) == (1.0, 1.0)
    pair = [np.array([-1.0, -2.0]), np.array([-3.0])]
    assert reduce_unit(_task("pair", "margin"), unit, pair) == pytest.approx((1.5, 1.0))


def test_paired_bootstrap_se() -> None:
    rng = np.random.default_rng(0)
    n = 200
    base = rng.normal(-2.0, 0.5, n)
    den = np.full(n, 10.0)
    same = paired_bootstrap_se("loglik", (base, den), (base, den), 500, np.random.default_rng(1))
    assert same == 0.0  # identical paired scores never differ under resampling
    shifted = base + rng.normal(0.1, 0.3, n)
    se = paired_bootstrap_se("loglik", (shifted, den), (base, den), 1000, np.random.default_rng(1))
    # Analytic SE of a mean difference: sd(diff/den) / sqrt(n).
    expected = np.std((shifted - base) / 10.0, ddof=1) / math.sqrt(n)
    assert se == pytest.approx(expected, rel=0.15)
    assert paired_bootstrap_se("ppl", (base[:1], den[:1]), (base[:1], den[:1]), 100, rng) == 0.0


def test_regression_delta_and_judge() -> None:
    assert regression_delta("ppl", 10.0) == pytest.approx(0.15)
    assert regression_delta("accuracy", 50.0) == 1.0
    assert regression_delta("generation", 50.0) == 2.0
    assert regression_delta("margin", 1.0) == 0.0
    # ppl (lower is better): +1% is within the 1.5% tolerance, +2% is a regression.
    assert judge("ppl", False, 10.1, 10.0, 0.0) == (False, False)
    assert judge("ppl", False, 10.2, 10.0, 0.0) == (True, False)
    # ... unless noise (2·SE) is larger than the tolerance.
    assert judge("ppl", False, 10.2, 10.0, 0.2) == (False, False)
    # accuracy (higher is better): −1.5 pt regresses, +3 pt with SE 1 improves.
    assert judge("accuracy", True, 48.5, 50.0, 0.1) == (True, False)
    assert judge("accuracy", True, 53.0, 50.0, 1.0) == (False, True)
    assert judge("margin", True, 0.5, 0.4, 0.0) == (False, True)


def test_compare_builds_results_and_is_deterministic() -> None:
    task = _task("text")
    task.units = [Unit(str(i), ()) for i in range(5)]
    cand = {"m": Scores(np.array([-1.0, -1.2, -0.9, -1.1, -1.0]), np.ones(5))}
    best = {"m": Scores(np.array([-1.1, -1.3, -1.0, -1.0, -1.2]), np.ones(5))}
    a = compare([task], cand, best, 200, seed=7)
    b = compare([task], cand, best, 200, seed=7)
    assert a == b and len(a) == 1
    r = a[0]
    assert r.metric == "m" and r.n == 5 and r.measure == "ppl" and not r.higher_is_better
    assert r.delta == pytest.approx(r.candidate - r.best)
    assert r.candidate < r.best and r.se > 0
    assert compare([task], cand, {}, 200, seed=7) == []


def _write_pack(root: Path, metrics: dict[str, Any], files: dict[str, list[dict[str, Any]]]) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    for name, rows in files.items():
        (root / name).write_text("".join(json.dumps(r) + "\n" for r in rows))
    (root / "manifest.json").write_text(json.dumps({"schema_version": 1, "seed": 1, "metrics": metrics}))
    return root


def _spec(task: str, file: str, measure: str = "ppl", n: int = 10, **kw: Any) -> dict[str, Any]:
    return {"task": task, "measure": measure, "higher_is_better": measure != "ppl", "n": n, "file": file, **kw}


def test_manifest_errors(tmp_path: Path) -> None:
    with pytest.raises(PackError, match="cannot read"):
        load_manifest(tmp_path)
    (tmp_path / "manifest.json").write_text('{"schema_version": 2, "seed": 0, "metrics": {}}')
    with pytest.raises(PackError, match="invalid eval pack manifest"):
        load_manifest(tmp_path)


def test_items_are_checked_and_capped(tmp_path: Path) -> None:
    rows = [{"id": f"t{i}", "text": f"text {i}"} for i in range(5)]
    pack = _write_pack(tmp_path, {"t": _spec("text", "t.jsonl", n=3)}, {"t.jsonl": rows})
    spec = load_manifest(pack).metrics["t"]
    assert [i.id for i in load_items(pack, "t", spec)] == ["t0", "t1", "t2"]  # type: ignore[attr-defined]

    spec_sha = spec.model_copy(update={"sha256": "0" * 64})
    with pytest.raises(PackError, match="sha256"):
        load_items(pack, "t", spec_sha)
    (pack / "t.jsonl").write_text('{"id": "x"}\n')
    with pytest.raises(PackError, match=r"t.jsonl:1: invalid text item"):
        load_items(pack, "t", spec)
    (pack / "t.jsonl").write_text("\n")
    with pytest.raises(PackError, match="no items"):
        load_items(pack, "t", spec)
    (pack / "t.jsonl").unlink()
    with pytest.raises(PackError, match="missing"):
        load_items(pack, "t", spec)


def test_build_pack_tasks_tokenises_every_task_type(tmp_path: Path, tokenizer: Any) -> None:
    chat = {
        "id": "c0",
        "messages": [
            {"role": "user", "content": "What's the weather?"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [{"id": "1", "type": "function", "function": {"name": "w", "arguments": "{}"}}],
            },
        ],
        "tools": [{"type": "function", "function": {"name": "w", "description": "weather", "parameters": {}}}],
    }
    bad_chat = {"id": "c1", "messages": [{"role": "user", "content": "no answer"}]}
    pack = _write_pack(
        tmp_path,
        {
            "text": _spec("text", "text.jsonl"),
            "comp": _spec("completion", "comp.jsonl", "loglik"),
            "chat": _spec("chat", "chat.jsonl"),
            "mc": _spec("mc", "mc.jsonl", "accuracy", normalize=True),
            "pair": _spec("pair", "pair.jsonl", "margin"),
            "unscorable": _spec("chat", "bad.jsonl"),
        },
        {
            "text.jsonl": [{"id": "t0", "text": "A short document."}],
            "comp.jsonl": [{"id": "q0", "prompt": "Q: 1+1?\nA:", "target": " 2"}],
            "chat.jsonl": [chat, bad_chat],
            "bad.jsonl": [bad_chat],
            "mc.jsonl": [{"id": "m0", "prompt": "Sky colour:", "choices": [" blue", " green"], "answer": 0}],
            "pair.jsonl": [
                {
                    "id": "p0",
                    "messages": [{"role": "user", "content": "Hi"}],
                    "chosen": "Hello!",
                    "rejected": "Go away.",
                }
            ],
        },
    )
    errors: list[str] = []
    tasks = build_pack_tasks(
        pack, tokenizer, 512, ["text", "comp", "chat", "mc", "pair", "unscorable", "absent"], on_error=errors.append
    )
    by = {t.metric: t for t in tasks}
    assert list(by) == ["text", "comp", "chat", "mc", "pair"]
    assert len(by["mc"].units[0].seqs) == 2 and by["mc"].normalize
    assert len(by["pair"].units[0].seqs) == 2
    assert by["chat"].skipped == 1 and len(by["chat"].units) == 1
    chat_text = tokenizer.decode(list(by["chat"].units[0].seqs[0].scored_ids))
    assert '"name": "w"' in chat_text and chat_text.endswith("<|im_end|>")
    pair_texts = [tokenizer.decode(list(s.scored_ids)) for s in by["pair"].units[0].seqs]
    assert pair_texts == ["Hello!", "Go away."]
    assert len(errors) == 2
    assert any("unscorable: no scorable items" in e for e in errors)
    assert any("absent is not in the eval pack" in e for e in errors)


def test_pack_fails_closed(tmp_path: Path, tokenizer: Any) -> None:
    rows = [{"id": "t0", "text": "A short document."}]
    pack = _write_pack(
        tmp_path / "pack", {"t": _spec("text", "t.jsonl"), "gone": _spec("text", "gone.jsonl")}, {"t.jsonl": rows}
    )
    # A requested metric whose file is missing is a broken pack, not a skipped metric.
    with pytest.raises(PackError, match=r"gone\.jsonl is missing"):
        build_pack_tasks(pack, tokenizer, 512, ["t", "gone"])
    # The production default (metrics=None) needs every likelihood metric of the spec.
    with pytest.raises(PackError, match=r"the eval pack lacks .*wikitext_ppl"):
        build_pack_tasks(pack, tokenizer, 512, None)
    with pytest.raises(PackError, match="cannot read"):
        build_pack_tasks(tmp_path / "nowhere", tokenizer, 512, ["t"])


def test_dataset_turns_replace_the_pack_multiturn_metric(tmp_path: Path, tokenizer: Any) -> None:
    fallback = {
        "id": "fb",
        "messages": [{"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello."}],
    }
    pack = _write_pack(tmp_path, {"multiturn_chat_ppl": _spec("chat", "mt.jsonl")}, {"mt.jsonl": [fallback]})
    turns = [
        AnchorExample(f"user-turn-{i}", "user_unchanged", TokenSeq((1, 2, 3, 4), 2)) for i in range(MIN_JUDGE_ITEMS)
    ]
    tasks = build_pack_tasks(pack, tokenizer, 512, ["multiturn_chat_ppl"], dataset_chat=turns)
    assert len(tasks) == 1 and [u.id for u in tasks[0].units] == [t.id for t in turns]
    assert tasks[0].measure == "ppl" and not tasks[0].higher_is_better
    # Too few held-out turns to judge on: the pack's fallback items are scored instead.
    tasks = build_pack_tasks(pack, tokenizer, 512, ["multiturn_chat_ppl"], dataset_chat=turns[:2])
    assert [u.id for u in tasks[0].units] == ["fb"]


def test_pack_from_the_builder_loads(eval_pack: Path, tokenizer: Any) -> None:
    manifest = load_manifest(eval_pack)
    assert len(manifest.metrics) == 15
    errors: list[str] = []
    tasks = build_pack_tasks(eval_pack, tokenizer, 1024, on_error=errors.append)
    assert errors == []
    assert {t.metric for t in tasks} == set(manifest.metrics)
    assert all(t.units and t.skipped == 0 for t in tasks)


def test_tampered_pack_file_is_reported(eval_pack: Path, tmp_path: Path, tokenizer: Any) -> None:
    pack = tmp_path / "pack"
    shutil.copytree(eval_pack, pack)
    target = pack / load_manifest(pack).metrics["wikitext_ppl"].file
    target.write_text(target.read_text().replace("Article", "Artikel"))
    with pytest.raises(PackError, match="sha256"):
        build_pack_tasks(pack, tokenizer, 1024, ["wikitext_ppl", "mmlu_pro"])
    with pytest.raises(PackError, match="sha256"):
        build_pack_tasks(pack, tokenizer, 1024)


def test_pack_anchors_load_and_are_checked(eval_pack: Path, tmp_path: Path) -> None:
    anchors = load_pack_anchors(eval_pack)
    assert anchors and all(a.type == "anchor" and a.source == "bundled" for a in anchors)
    assert len({a.id for a in anchors}) == len(anchors)
    pack = tmp_path / "pack"
    shutil.copytree(eval_pack, pack)
    anchors_spec = load_manifest(pack).anchors
    assert anchors_spec is not None
    target = pack / anchors_spec.file
    target.write_text(target.read_text().replace('"bundled"', '"user_unchanged"'))
    with pytest.raises(PackError, match="sha256"):
        load_pack_anchors(pack)
    manifest = json.loads((pack / "manifest.json").read_text())
    manifest["anchors"]["sha256"] = None
    (pack / "manifest.json").write_text(json.dumps(manifest))
    with pytest.raises(PackError, match="source='bundled'"):
        load_pack_anchors(pack)
    del manifest["anchors"]
    (pack / "manifest.json").write_text(json.dumps(manifest))
    with pytest.raises(PackError, match="no bundled anchors"):
        load_pack_anchors(pack)


def test_too_few_items_fail_closed_for_likelihood_and_never_promote_personalization() -> None:
    # Required capability/safety metrics with < MIN_JUDGE_ITEMS fail closed (regressed=True).
    task = _task("text")
    n = MIN_JUDGE_ITEMS - 1
    cand = (np.full(n, -5.0), np.ones(n))
    best = (np.full(n, -1.0), np.ones(n))
    r = build_result(task, cand, best, 100, np.random.default_rng(0))
    assert r.n == n and r.candidate > r.best
    assert r.regressed and not r.improved
    one = build_result(task, (best[0][:1], best[1][:1]), (cand[0][:1], cand[1][:1]), 100, np.random.default_rng(0))
    assert one.se == 0.0 and one.regressed and not one.improved
    # Personalization metrics with too few items never promote on their own.
    pers = EvalTask("gold_ppl", "personalization", "text", "ppl", False)
    pr = build_result(pers, (best[0][:n], best[1][:n]), (cand[0][:n], cand[1][:n]), 100, np.random.default_rng(0))
    assert not pr.regressed and not pr.improved
    # Negative SE fails closed in judge().
    assert judge("ppl", False, 10.0, 10.0, -0.1) == (True, False)
    n = MIN_JUDGE_ITEMS
    r = build_result(
        task, (np.full(n, -5.0), np.ones(n)), (np.full(n, -1.0), np.ones(n)), 100, np.random.default_rng(0)
    )
    assert r.regressed  # identical per-item gaps: se is 0 and the gap is beyond the tolerance


def test_result_is_finite() -> None:
    task = _task("text")
    one = (np.array([-1.0]), np.ones(1))
    r = build_result(task, one, one, 10, np.random.default_rng(0))
    assert result_is_finite(r)
    assert not result_is_finite(r.model_copy(update={"candidate": math.inf}))
    assert not result_is_finite(r.model_copy(update={"se": math.nan}))


def test_personalization_tasks() -> None:
    seq = TokenSeq((1, 2, 3, 4), 2)
    examples = [
        PersonalizationExample("g", "gold", seq, seq),
        PersonalizationExample("a", "authored", seq, seq),
    ]
    tasks = build_personalization_tasks(examples)
    by = {t.metric: t for t in tasks}
    assert list(by) == ["gold_ppl", "preference_margin", "authorship_margin"]
    assert by["gold_ppl"].measure == "ppl" and [u.id for u in by["gold_ppl"].units] == ["g"]
    assert by["preference_margin"].measure == "margin" and by["preference_margin"].higher_is_better
    assert [u.id for u in by["authorship_margin"].units] == ["a"]
    assert [t.metric for t in build_personalization_tasks(examples[1:])] == ["authorship_margin"]
    assert all(t.kind == "personalization" for t in tasks)
    assert margin(np.array([-1.0, -1.0]), np.array([-2.0])) == pytest.approx(1.0)


def test_batched_span_token_logprobs_and_score_tasks_match_single(tiny_base: Path) -> None:
    import torch

    from ot_dream.evals_likelihood import plan_eval_batches, score_tasks
    from ot_dream.modeling import (
        CANDIDATE,
        attach_candidate,
        load_base_model,
        span_token_logprobs,
        span_token_logprobs_batch,
    )
    from ot_dream.targets import resolve_for_model

    model = load_base_model(str(tiny_base), torch.device("cpu"), quantize=False)
    targets = resolve_for_model(model)
    peft_model = attach_candidate(model, list(targets.names), r=4, alpha=8, dropout=0.0, init_adapter_dir=None)
    peft_model.eval()

    seqs = [
        TokenSeq((1, 5, 9, 12, 4), 1),
        TokenSeq((1, 7, 3, 8, 11, 2, 6, 15, 19), 5),
        TokenSeq((1, 2, 14, 18, 21, 9, 3), 6),
        TokenSeq((1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20), 1),
    ]
    singles = [span_token_logprobs(peft_model, s) for s in seqs]
    batched = span_token_logprobs_batch(peft_model, seqs)
    assert len(batched) == len(singles)
    for got, want in zip(batched, singles, strict=True):
        assert got.shape == want.shape
        assert torch.allclose(got, want, atol=1e-4)

    task = _task("mc", "accuracy", normalize=True, higher=True)
    task.units = [
        Unit("u0", (seqs[0], seqs[1]), answer=1),
        Unit("u1", (seqs[2], seqs[3]), answer=0),
    ]
    batches = plan_eval_batches(task, max_batch_tokens=20, max_batch_size=3)
    assert sum(len(b) for b in batches) == 4
    assert all(len(b) <= 3 for b in batches)
    assert all(len(b) == 1 or len(b) * max(len(s.input_ids) for _, _, s in b) <= 20 for b in batches)

    batched_scores = score_tasks(peft_model, [task], CANDIDATE, max_batch_tokens=64, max_batch_size=4)
    single_scores = score_tasks(peft_model, [task], CANDIDATE, max_batch_tokens=64, max_batch_size=1)
    assert np.allclose(batched_scores["m"].num, single_scores["m"].num)
    assert np.allclose(batched_scores["m"].den, single_scores["m"].den)


def test_eval_score_cache_hit_miss_and_invalidation(tmp_path: Path) -> None:
    from ot_dream.evals_likelihood import EvalScoreCache, task_fingerprint

    task = _task("text")
    task.units = [Unit("u0", (TokenSeq((1, 2, 3, 4), 1),)), Unit("u1", (TokenSeq((1, 5, 6), 1),))]
    fp = task_fingerprint(task)
    path = tmp_path / "_base_eval_cache.json"

    cache = EvalScoreCache.load(path, "model-v1")
    assert cache.get("m", fp, 2) is None
    scores = Scores(np.array([-2.5, -1.5]), np.array([3.0, 2.0]))
    cache.put("m", fp, scores)

    reloaded = EvalScoreCache.load(path, "model-v1")
    hit = reloaded.get("m", fp, 2)
    assert hit is not None
    assert np.allclose(hit.num, scores.num) and np.allclose(hit.den, scores.den)
    # Invalidates on model_key, fingerprint, unit length, or non-finite values.
    assert EvalScoreCache.load(path, "model-v2").get("m", fp, 2) is None
    assert reloaded.get("m", fp + "x", 2) is None
    assert reloaded.get("m", fp, 3) is None
    cache.put("bad", fp, Scores(np.array([math.nan, -1.0]), np.ones(2)))
    assert reloaded.get("bad", fp, 2) is None
    path.write_text("{corrupt")
    assert EvalScoreCache.load(path, "model-v1").get("m", fp, 2) is None
