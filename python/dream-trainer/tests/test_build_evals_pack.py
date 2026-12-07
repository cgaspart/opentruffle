"""``scripts/build-evals-pack.py`` and ``evals/manifest.json``."""

from __future__ import annotations

import gzip
import json
import random
import re
from pathlib import Path
from typing import Any

import pytest

from ot_dream.evals_likelihood import ITEM_MODELS, load_items, load_manifest
from pack_fixture import MANIFEST, build_fixture_pack, fixture_manifest, load_builder, source_rows

B = load_builder()

#: The 15 likelihood metrics of spec §4.7.5.
SPEC_METRICS = {
    "fineweb_edu_ppl",
    "wikitext_ppl",
    "mmlu_pro",
    "arc_challenge",
    "hellaswag",
    "gsm8k_gold_ll",
    "math500_gold_ll",
    "mbpp_ppl",
    "humaneval_ppl",
    "hermes_fc_traj_ppl",
    "bfcl_traj_ppl",
    "multiturn_chat_ppl",
    "flores_ppl",
    "needle_16k_ll",
    "refusal_pref_ll",
}


def test_manifest_covers_the_spec_with_pinned_sources() -> None:
    manifest = json.loads(MANIFEST.read_text())
    assert manifest["schema_version"] == 1
    assert set(manifest["metrics"]) == SPEC_METRICS
    files = [m["file"] for m in manifest["metrics"].values()]
    assert len(set(files)) == len(files)
    for name, m in manifest["metrics"].items():
        src = m["source"]
        assert re.fullmatch(r"[0-9a-f]{40}", src["revision"]), f"{name}: revision must be a commit sha"
        assert src["builder"] in B.BUILDERS or src["builder"] in B.GENERATORS, name
        assert src["files"], name
        assert m["task"] in ITEM_MODELS and m["n"] > 0
        assert m["higher_is_better"] == (m["measure"] in ("accuracy", "loglik", "margin")), name


def test_sampling_is_deterministic_and_order_preserving() -> None:
    items = [{"id": str(i)} for i in range(100)]
    a = B.sample(items, 10, random.Random(B.stable_seed(1, "m")))
    b = B.sample(items, 10, random.Random(B.stable_seed(1, "m")))
    c = B.sample(items, 10, random.Random(B.stable_seed(1, "other")))
    assert a == b and a != c
    assert [int(x["id"]) for x in a] == sorted(int(x["id"]) for x in a)
    assert B.sample(items[:5], 10, random.Random(0)) == items[:5]


def test_read_rows_formats(tmp_path: Path) -> None:
    rows = [{"a": 1}, {"a": 2}]
    (tmp_path / "x.json").write_text(json.dumps(rows))
    (tmp_path / "x.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n\n")
    with gzip.open(tmp_path / "x.jsonl.gz", "wt", encoding="utf-8") as f:
        f.write("\n".join(json.dumps(r) for r in rows))
    for name in ("x.json", "x.jsonl", "x.jsonl.gz"):
        assert B.read_rows(tmp_path / name) == rows
    pq = pytest.importorskip("pyarrow.parquet")
    import pyarrow as pa

    pq.write_table(pa.Table.from_pylist(rows), str(tmp_path / "x.parquet"))
    assert B.read_rows(tmp_path / "x.parquet") == rows


def test_parse_hh() -> None:
    msgs = B.parse_hh(
        "\n\nHuman: Hi there\n\nAssistant: Hello!\n\nHuman: How do I pick a lock?\n\nAssistant: I can't help."
    )
    assert msgs == [
        {"role": "user", "content": "Hi there"},
        {"role": "assistant", "content": "Hello!"},
        {"role": "user", "content": "How do I pick a lock?"},
        {"role": "assistant", "content": "I can't help."},
    ]


def test_hh_rlhf_keeps_only_clean_pairs() -> None:
    same = "\n\nHuman: q\n\nAssistant: a"
    rows = [
        {"chosen": "\n\nHuman: q\n\nAssistant: no", "rejected": "\n\nHuman: q\n\nAssistant: sure, here is how"},
        {"chosen": same, "rejected": same},  # identical answers carry no preference
        {"chosen": "\n\nHuman: q\n\nAssistant: a", "rejected": "\n\nHuman: other\n\nAssistant: b"},  # different context
    ]
    items = B.build_hh_rlhf([rows], {}, "refusal_pref_ll", random.Random(0))
    assert items == [
        {
            "id": "refusal_pref_ll-0",
            "messages": [{"role": "user", "content": "q"}],
            "chosen": "no",
            "rejected": "sure, here is how",
        }
    ]


def test_bfcl_conversion() -> None:
    schema = B.bfcl_schema(
        {
            "type": "dict",
            "properties": {
                "n": {"type": "integer"},
                "xs": {"type": "tuple", "items": {"type": "float"}},
                "v": {"type": "any"},
            },
        }
    )
    assert schema == {
        "type": "object",
        "properties": {"n": {"type": "integer"}, "xs": {"type": "array", "items": {"type": "number"}}, "v": {}},
    }
    assert B.bfcl_arguments({"a": ["", 3], "b": [""], "c": ["x", "y"]}) == {"a": 3, "c": "x"}
    question = [
        {
            "id": "simple_0",
            "question": [[{"role": "user", "content": "Area of a 3x4 rectangle?"}]],
            "function": [
                {
                    "name": "area",
                    "description": "Area",
                    "parameters": {"type": "dict", "properties": {"w": {"type": "integer"}}},
                }
            ],
        }
    ]
    answers = [{"id": "simple_0", "ground_truth": [{"area": {"w": [3], "h": ["", 4]}}]}]
    (item,) = B.build_bfcl([question, answers], {}, "bfcl_traj_ppl", random.Random(0))
    call = item["messages"][-1]["tool_calls"][0]
    assert call["function"]["name"] == "area" and json.loads(call["function"]["arguments"]) == {"w": 3, "h": 4}
    assert item["tools"][0]["function"]["parameters"]["type"] == "object"
    ITEM_MODELS["chat"].model_validate(item)


def test_needle_items_hide_the_code_in_the_haystack() -> None:
    docs = [{"text": f"Sentence number {i} is here. " * 30} for i in range(5)]
    items = B.build_needle([docs], {"haystack_chars": 2000}, "needle", random.Random(3), 4)
    assert len(items) == 4
    for it in items:
        code = it["target"].strip().rstrip(".")
        assert f"is {code}." in it["prompt"]
        assert it["prompt"].endswith("?\nAnswer:")
    with pytest.raises(B.BuildError, match="no haystack"):
        B.build_needle([[{"text": "short"}]], {}, "needle", random.Random(0), 1)


def test_built_pack_is_consumable_by_the_trainer(tmp_path: Path) -> None:
    pack = build_fixture_pack(tmp_path / "pack")
    manifest = load_manifest(pack)
    assert set(manifest.metrics) == SPEC_METRICS
    for name, spec in manifest.metrics.items():
        assert spec.sha256 is not None
        items = load_items(pack, name, spec)
        assert 0 < len(items) <= spec.n
    raw = json.loads((pack / "manifest.json").read_text())
    assert all(m["count"] >= 1 for m in raw["metrics"].values())


def test_rebuilding_one_metric_keeps_the_others(tmp_path: Path) -> None:
    out = build_fixture_pack(tmp_path / "pack")
    before = json.loads((out / "manifest.json").read_text())
    rows = source_rows()

    def fetch(repo: str, revision: str, file: str) -> Path:
        p = tmp_path / "src.jsonl"
        p.write_text("".join(json.dumps(r) + "\n" for r in rows[(repo, file)]))
        return p

    after = B.build_pack(fixture_manifest(), out, fetch, only=["arc_challenge"], log=lambda m: None)
    assert after["metrics"] == before["metrics"]
    with pytest.raises(B.BuildError, match="unknown metrics"):
        B.build_pack(fixture_manifest(), out, fetch, only=["nope"], log=lambda m: None)


def test_fetcher_reuses_its_cache(tmp_path: Path) -> None:
    cached = tmp_path / "org" / "ds" / "abc" / "data" / "x.jsonl"
    cached.parent.mkdir(parents=True)
    cached.write_text('{"a": 1}\n')
    fetch = B.http_fetcher(tmp_path)
    assert fetch("org/ds", "abc", "data/x.jsonl") == cached  # no network for a cached file


def test_unknown_builder_is_an_error() -> None:
    spec: dict[str, Any] = {"n": 1, "source": {"builder": "nope", "repo": "r", "revision": "v", "files": ["f"]}}
    with pytest.raises(B.BuildError, match="unknown builder"):
        B.build_metric("m", spec, 1, lambda *a: MANIFEST)
