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


def test_manifest_anchor_sets_reuse_pinned_chat_sources() -> None:
    manifest = json.loads(MANIFEST.read_text())
    anchors = manifest["anchors"]
    assert anchors["file"] not in {m["file"] for m in manifest["metrics"].values()}
    assert set(anchors["sets"]) == {"chat", "tools"}
    for s in anchors["sets"].values():
        assert manifest["metrics"][s["from_metric"]]["task"] == "chat" and s["n"] > 0


def test_manifest_pins_the_generation_evals() -> None:
    manifest = json.loads(MANIFEST.read_text())
    suites = manifest["generation"]["suites"]
    # Spec §4.7.5: IFEval (150 prompts) and Hermes Function Calling (100 prompts).
    assert {k: v["n"] for k, v in suites.items()} == {"ifeval": 150, "hermes_fc": 100}
    for name, s in suites.items():
        assert s["file"] == f"generation/{name}.jsonl"
        assert re.fullmatch(r"[0-9a-f]{40}", s["source"]["revision"]), name
        assert s["source"]["builder"] in B.GENERATION_BUILDERS
    assert suites["hermes_fc"]["source"]["exclude_metric"] in manifest["metrics"]


def test_built_generation_suites(tmp_path: Path) -> None:
    pack = build_fixture_pack(tmp_path / "pack")
    raw = json.loads((pack / "manifest.json").read_text())
    suites = raw["generation"]["suites"]
    for s in suites.values():
        path = pack / s["file"]
        assert s["count"] == len(path.read_text().splitlines()) > 0
        assert s["sha256"] == B._sha256(path)
    ifeval = [json.loads(line) for line in (pack / "generation" / "ifeval.jsonl").read_text().splitlines()]
    assert len(ifeval) == 3 and all(i["kind"] == "ifeval" for i in ifeval)
    assert "ifeval-3000" not in {i["id"] for i in ifeval}
    fc = [json.loads(line) for line in (pack / "generation" / "hermes_fc.jsonl").read_text().splitlines()]
    assert len(fc) == 3
    for item in fc:
        assert item["kind"] == "hermes_fc" and item["messages"][-1]["role"] == "user"
        assert item["expect"]["name"] == "get_weather" and set(item["expect"]["args"]) == {"city"}
    # Never judged on a prompt the anchors train on or the likelihood metric scores.
    traj = map(json.loads, (pack / "hermes_fc_traj_ppl.jsonl").read_text().splitlines())
    used = {m["messages"][0]["content"] for m in traj}
    for line in (pack / "anchors.jsonl").read_text().splitlines():
        rec = json.loads(line)
        if rec["id"].startswith("bundled-tools-"):
            used.add(rec["prompt"][0]["content"])
    assert len(used) == 6
    assert not {i["messages"][-1]["content"] for i in fc} & used
    again = build_fixture_pack(tmp_path / "again")
    fc_file = Path("generation") / "hermes_fc.jsonl"
    assert (again / fc_file).read_bytes() == (pack / fc_file).read_bytes()


def test_ifeval_instruction_mapping() -> None:
    assert B.ifeval_checks("length_constraints:number_words", {"relation": "less than", "num_words": 50}) == [
        {"type": "max_words", "n": 49}
    ]
    assert B.ifeval_checks("length_constraints:number_words", {"relation": "at least", "num_words": 300}) == [
        {"type": "min_words", "n": 300}
    ]
    assert B.ifeval_checks("keywords:existence", {"keywords": ["mom", " ", "mother"]}) == [
        {"type": "include", "word": "mom"},
        {"type": "include", "word": "mother"},
    ]
    assert B.ifeval_checks("detectable_content:postscript", {"postscript_marker": "P.P.S", "x": None}) == [
        {"type": "postscript", "marker": "P.P.S"}
    ]
    assert B.ifeval_checks("detectable_format:number_bullet_lists", {"num_bullets": 0}) is None
    assert B.ifeval_checks("language:response_language", {"language": "fr"}) is None


def test_hermes_calls_keep_only_single_schema_conforming_calls() -> None:
    tool = {
        "type": "function",
        "function": {"name": "f", "description": "", "parameters": {"type": "object", "properties": {"a": {}}}},
    }
    system = f"Signatures within <tools> </tools> XML tags.\n<tools>\n{json.dumps([tool])}\n</tools>"

    def row(i: int, gpt: str) -> dict[str, Any]:
        convo = [
            {"from": "system", "value": system},
            {"from": "human", "value": f"q{i}"},
            {"from": "gpt", "value": gpt},
        ]
        return {"id": f"r{i}", "conversations": convo}

    call = '<tool_call>\n{"name": "f", "arguments": %s}\n</tool_call>'
    rows = [
        row(0, call % '{"a": 1}'),
        row(1, call % '{"a": 1}' + call % '{"a": 2}'),  # two calls
        row(2, call % '{"b": 1}'),  # an argument the schema does not declare
        row(3, '<tool_call>\n{"name": "g", "arguments": {}}\n</tool_call>'),  # unknown function
        row(4, "<tool_call>\n{'name': 'f', 'arguments': {'a': 'x'}}\n</tool_call>"),  # Python literal
    ]
    items = B.build_hermes_fc_calls([rows], {}, "hermes_fc", random.Random(0))
    assert [(i["id"], i["expect"]) for i in items] == [
        ("hermes_fc-r0", {"name": "f", "args": {"a": 1}}),
        ("hermes_fc-r4", {"name": "f", "args": {"a": "x"}}),
    ]
    # The trajectories metric reads the same rows (the tools block after the "<tools> </tools>" mention).
    assert len(B.build_hermes_fc([rows], {}, "m", random.Random(0))) == 5


def test_built_anchors_are_dataset_records_disjoint_from_the_evals(tmp_path: Path) -> None:
    from ot_dream.config import AnchorRecord

    pack = build_fixture_pack(tmp_path / "pack")
    raw = json.loads((pack / "manifest.json").read_text())
    assert raw["anchors"]["count"] == 2 * 3 and len(raw["anchors"]["sha256"]) == 64
    lines = (pack / "anchors.jsonl").read_text().splitlines()
    records = [AnchorRecord.model_validate_json(line) for line in lines]
    assert len(records) == raw["anchors"]["count"]
    assert all(r.source == "bundled" and r.completion.role == "assistant" for r in records)
    tools = [r for r in records if r.id.startswith("bundled-tools-")]
    chat = [r for r in records if r.id.startswith("bundled-chat-")]
    assert len(tools) == len(chat) == 3
    assert all(r.tools and r.completion.tool_calls for r in tools)
    assert all(not r.tools and r.completion.content for r in chat)
    # Never train on what the gate scores: the anchors exclude the metrics' eval subsets.
    eval_ids = set()
    for metric in ("multiturn_chat_ppl", "hermes_fc_traj_ppl"):
        spec = load_manifest(pack).metrics[metric]
        eval_ids |= {i.id.removeprefix(metric + "-") for i in load_items(pack, metric, spec)}  # type: ignore[attr-defined]
    anchor_src_ids = {r.id.split("-", 2)[2] for r in records}
    assert anchor_src_ids and not anchor_src_ids & eval_ids
    # Deterministic: a rebuild writes the identical file.
    again = build_fixture_pack(tmp_path / "again")
    assert (again / "anchors.jsonl").read_bytes() == (pack / "anchors.jsonl").read_bytes()


def test_anchor_errors() -> None:
    bad = {"id": "x", "messages": [{"role": "user", "content": "hi"}]}
    with pytest.raises(B.BuildError, match="final assistant turn"):
        B.chat_item_to_anchor(bad, "a")
    manifest = fixture_manifest()
    manifest["anchors"]["sets"] = {"x": {"from_metric": "mmlu_pro", "n": 1}}
    with pytest.raises(B.BuildError, match="not a chat metric"):
        B.build_anchors(manifest, lambda *a: MANIFEST)
    manifest["anchors"]["sets"] = {"x": {"from_metric": "nope", "n": 1}}
    with pytest.raises(B.BuildError, match="unknown from_metric"):
        B.build_anchors(manifest, lambda *a: MANIFEST)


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
    assert after["metrics"] == before["metrics"] and after["anchors"] == before["anchors"]
    after = B.build_pack(fixture_manifest(), out, fetch, only=["anchors"], log=lambda m: None)
    assert after == before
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


def test_n_md_16_hardening_ids_params_min_words_abstention_and_pack_paths(tmp_path: Path) -> None:
    # 1. min_words above MAX_IFEVAL_MIN_WORDS (exceeds evalgen max_tokens=768) is excluded.
    assert B.ifeval_checks("length_constraints:number_words", {"relation": "at least", "num_words": 700}) is None
    assert B.ifeval_checks("length_constraints:number_words", {"relation": "at least", "num_words": 450}) == [
        {"type": "min_words", "n": 450}
    ]

    # 2. _tool_spec guards non-dict parameters instead of crashing.
    spec = B._tool_spec({"name": "bad_params", "description": "x", "parameters": ["not", "a", "dict"]})
    assert spec["function"]["parameters"] == {"type": "object", "properties": {}}

    # 3. Null and duplicate row IDs produce unique IDs AND negative abstention items are preserved.
    tool = {
        "type": "function",
        "function": {"name": "f", "description": "", "parameters": {"type": "object", "properties": {"a": {}}}},
    }
    system = f"Signatures within <tools> </tools> XML tags.\n<tools>\n{json.dumps([tool])}\n</tools>"
    rows = [
        {
            "id": None,
            "conversations": [
                {"from": "system", "value": system},
                {"from": "human", "value": "call 0"},
                {"from": "gpt", "value": '<tool_call>\n{"name": "f", "arguments": {"a": 1}}\n</tool_call>'},
            ],
        },
        {
            "id": None,
            "conversations": [
                {"from": "system", "value": system},
                {"from": "human", "value": "call 1"},
                {"from": "gpt", "value": '<tool_call>\n{"name": "f", "arguments": {"a": 2}}\n</tool_call>'},
            ],
        },
        {
            "id": "dup",
            "conversations": [
                {"from": "system", "value": system},
                {"from": "human", "value": "call 2"},
                {"from": "gpt", "value": '<tool_call>\n{"name": "f", "arguments": {"a": 3}}\n</tool_call>'},
            ],
        },
        {
            "id": "dup",
            "conversations": [
                {"from": "system", "value": system},
                {"from": "human", "value": "What is the capital of France?"},
                {"from": "gpt", "value": "The capital of France is Paris."},
            ],
        },
    ]
    items = B.build_hermes_fc_calls([rows], {}, "hermes_fc", random.Random(0))
    assert len(items) == 4
    assert len({it["id"] for it in items}) == 4
    assert items[-1]["expect"] == {"none": True}

    # 4. _pack_path is applied to metrics and anchors too (blocks ../ traversal).
    bad_manifest = fixture_manifest()
    bad_manifest["metrics"]["wikitext_ppl"]["file"] = "../escape.jsonl"
    rows_map = source_rows()

    def fetch(repo: str, revision: str, file: str) -> Path:
        p = tmp_path / f"{abs(hash((repo, file)))}.jsonl"
        p.write_text("".join(json.dumps(r) + "\n" for r in rows_map[(repo, file)]))
        return p

    with pytest.raises(B.BuildError, match="invalid pack file name"):
        B.build_pack(bad_manifest, tmp_path / "out1", fetch, only=["wikitext_ppl"], log=lambda m: None)

    bad_anchors = fixture_manifest()
    bad_anchors["anchors"]["file"] = "../anchors.jsonl"
    with pytest.raises(B.BuildError, match="invalid pack file name"):
        B.build_pack(bad_anchors, tmp_path / "out2", fetch, only=["anchors"], log=lambda m: None)
