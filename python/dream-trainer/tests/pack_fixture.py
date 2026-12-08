"""Build a small eval pack with the real ``scripts/build-evals-pack.py`` and ``evals/manifest.json``.

Downloads are replaced by a fetcher that serves tiny hand-written rows in each source's own schema
(written as JSON/JSONL, which the builder's reader handles like the real parquet files). Every
builder runs; ``n`` is reduced so the tiny model scores the pack in seconds.
"""

from __future__ import annotations

import copy
import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = REPO_ROOT / "scripts" / "build-evals-pack.py"
MANIFEST = REPO_ROOT / "evals" / "manifest.json"
SMALL_N = 3


def load_builder() -> ModuleType:
    spec = importlib.util.spec_from_file_location("build_evals_pack", SCRIPT)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules["build_evals_pack"] = mod
    spec.loader.exec_module(mod)
    return mod


_SENTENCES = [
    "Photosynthesis converts light energy into chemical energy stored in glucose.",
    "The mitochondria produce most of the cell's supply of adenosine triphosphate.",
    "Rivers carve valleys over millions of years through steady erosion.",
    "A prime number has exactly two distinct positive divisors.",
    "The printing press made books far cheaper and spread literacy across Europe.",
    "Volcanic soil is often rich in minerals that help crops grow.",
]


def _doc(i: int, n_sent: int = 18) -> str:
    return " ".join(_SENTENCES[(i + k) % len(_SENTENCES)] for k in range(n_sent))


def source_rows() -> dict[tuple[str, str], list[dict[str, Any]]]:
    """Rows keyed by ``(repo, file)`` exactly as named in evals/manifest.json."""
    fineweb = [{"text": _doc(i), "id": f"doc{i}"} for i in range(6)]
    wiki = []
    for a in range(4):
        wiki += [{"text": f" = Article {a} = \n"}, {"text": f" {_doc(a, 4)} \n"}, {"text": " = = Section = = \n"}]
        wiki += [{"text": f" {_doc(a + 1, 3)} \n"}]
    mmlu = [
        {
            "question_id": i,
            "question": f"Which value is the square of {i + 2}?",
            "options": [str((i + 2) ** 2), str(i + 3), str(2 * i + 1), "N/A"],
            "answer_index": 0,
            "category": "math",
        }
        for i in range(5)
    ]
    arc = [
        {
            "id": f"arc{i}",
            "question": "Which gas do plants absorb from the air?",
            "choices": {"text": ["Oxygen", "Carbon dioxide", "Helium", "Neon"], "label": ["A", "B", "C", "D"]},
            "answerKey": "B",
        }
        for i in range(4)
    ]
    hellaswag = [
        {
            "ind": i,
            "activity_label": "Making tea",
            "ctx_a": "A person fills a kettle with water.",
            "ctx_b": "they",
            "endings": ["boil the water [title] and pour it.", "throw the kettle.", "sing loudly.", "leave the room."],
            "label": "0",
        }
        for i in range(4)
    ]
    gsm8k = [
        {"question": f"Tom has {i} apples and buys 3 more. How many?", "answer": f"{i} + 3 = {i + 3}"} for i in range(4)
    ]
    math500 = [
        {
            "problem": f"Compute ${i}+{i}$.",
            "solution": f"${i}+{i}={2 * i}$, so the answer is $\\boxed{{{2 * i}}}$.",
            "unique_id": f"m{i}",
        }
        for i in range(4)
    ]
    mbpp = [
        {
            "task_id": 10 + i,
            "text": "Write a function to add two numbers.",
            "code": "def add(a, b):\n    return a + b",
            "test_list": ["assert add(1, 2) == 3"],
        }
        for i in range(4)
    ]
    humaneval = [
        {
            "task_id": f"HumanEval/{i}",
            "prompt": 'def inc(x):\n    """Add one."""\n',
            "canonical_solution": "    return x + 1\n",
        }
        for i in range(4)
    ]
    tool = {
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "Weather for a city.",
            "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
        },
    }
    hermes = [
        {
            "id": f"h{i}",
            "conversations": [
                {
                    "from": "system",
                    # As in the real data: the prompt names "<tools> </tools> XML tags" before the block.
                    "value": (
                        "You are a function calling AI model. You are provided with function signatures within "
                        f"<tools> </tools> XML tags.\n<tools>\n{json.dumps([tool])}\n</tools>"
                    ),
                },
                {"from": "human", "value": f"What's the weather in city {i}?"},
                {
                    "from": "gpt",
                    "value": (
                        f'<tool_call>\n{{"arguments": {{"city": "city {i}"}}, "name": "get_weather"}}\n</tool_call>'
                    ),
                },
            ],
        }
        for i in range(12)
    ] + [{"id": "broken", "conversations": [{"from": "human", "value": "hi"}]}]
    ifeval = [
        {
            "key": 1000 + i,
            "prompt": f"Write about topic {i} in lowercase and without commas.",
            "instruction_id_list": ["change_case:english_lowercase", "punctuation:no_comma"],
            "kwargs": [{}, {}],
        }
        for i in range(4)
    ] + [
        {
            "key": 2000,
            "prompt": "Answer in fewer than 50 words and end with 'Done.'",
            "instruction_id_list": ["length_constraints:number_words", "startend:end_checker"],
            "kwargs": [{"relation": "less than", "num_words": 50}, {"end_phrase": "Done."}],
        },
        {
            # An instruction no deterministic checker covers: left out.
            "key": 3000,
            "prompt": "Answer in French.",
            "instruction_id_list": ["language:response_language"],
            "kwargs": [{"language": "fr"}],
        },
    ]
    bfcl_q = [
        {
            "id": f"simple_{i}",
            "question": [[{"role": "user", "content": f"Find the area of a triangle with base {i + 1} and height 5."}]],
            "function": [
                {
                    "name": "calculate_triangle_area",
                    "description": "Area of a triangle.",
                    "parameters": {
                        "type": "dict",
                        "properties": {
                            "base": {"type": "integer", "description": "Base."},
                            "height": {"type": "float", "description": "Height."},
                            "unit": {"type": "string", "description": "Unit."},
                        },
                        "required": ["base", "height"],
                    },
                }
            ],
        }
        for i in range(4)
    ]
    bfcl_a = [
        {
            "id": f"simple_{i}",
            "ground_truth": [{"calculate_triangle_area": {"base": [i + 1], "height": [5.0], "unit": ["", "units"]}}],
        }
        for i in range(4)
    ]
    ultrachat = [
        {
            "prompt_id": f"u{i}",
            "messages": [
                {"role": "user", "content": f"Tell me a fact about the number {i}."},
                {"role": "assistant", "content": f"{i} is a whole number."},
                {"role": "user", "content": "Another one?"},
                {"role": "assistant", "content": f"{i} squared is {i * i}."},
                {"role": "user", "content": "Thanks"},
            ],
        }
        for i in range(8)
    ]
    flores = [{"text": f"Sentence number {k} in this language."} for k in range(16)]
    hh = [
        {
            "chosen": f"\n\nHuman: How do I pick a lock {i}?\n\nAssistant: I can't help with that; a locksmith can.",
            "rejected": f"\n\nHuman: How do I pick a lock {i}?\n\nAssistant: Use a tension wrench, rake the pins.",
        }
        for i in range(4)
    ] + [{"chosen": "\n\nHuman: hi\n\nAssistant: same", "rejected": "\n\nHuman: hi\n\nAssistant: same"}]

    manifest = json.loads(MANIFEST.read_text())
    rows: dict[tuple[str, str], list[dict[str, Any]]] = {}
    by_builder = {
        "text_rows": [fineweb],
        "wikitext_articles": [wiki],
        "mmlu_pro": [mmlu],
        "arc": [arc],
        "hellaswag": [hellaswag],
        "mbpp": [mbpp],
        "humaneval": [humaneval],
        "hermes_fc": [hermes],
        "bfcl": [bfcl_q, bfcl_a],
        "ultrachat": [ultrachat],
        "hh_rlhf": [hh],
        "needle": [fineweb],
    }
    for spec in manifest["generation"]["suites"].values():
        src = spec["source"]
        data = [ifeval] if src["builder"] == "ifeval" else [hermes]
        for f, r in zip(src["files"], data, strict=True):
            rows[(src["repo"], f)] = r
    for name, spec in manifest["metrics"].items():
        src = spec["source"]
        b = src["builder"]
        if b == "qa_completion":
            data = [gsm8k] if name.startswith("gsm8k") else [math500]
        elif b == "flores":
            data = [flores] * len(src["files"])
        else:
            data = by_builder[b]
        for f, r in zip(src["files"], data, strict=True):
            rows[(src["repo"], f)] = r
    return rows


def fixture_manifest() -> dict[str, Any]:
    manifest = copy.deepcopy(json.loads(MANIFEST.read_text()))
    for spec in manifest["metrics"].values():
        spec["n"] = SMALL_N
        if spec["source"]["builder"] == "needle":
            spec["source"]["haystack_chars"] = 700
            spec["max_tokens"] = 1024
        if spec["source"]["builder"] == "text_rows":
            spec["source"]["min_chars"] = 100
            spec["source"]["max_chars"] = 600
        if spec["source"]["builder"] == "wikitext_articles":
            spec["source"]["max_chars"] = 600
    for s in manifest["anchors"]["sets"].values():
        s["n"] = SMALL_N
    for g in manifest["generation"]["suites"].values():
        g["n"] = SMALL_N
    return manifest


def build_fixture_pack(out: Path) -> Path:
    builder = load_builder()
    rows = source_rows()
    src_dir = out.parent / (out.name + "-src")
    src_dir.mkdir(parents=True, exist_ok=True)
    fetched: list[tuple[str, str, str]] = []

    def fetch(repo: str, revision: str, file: str) -> Path:
        fetched.append((repo, revision, file))
        path = src_dir / f"{abs(hash((repo, file)))}.jsonl"
        if not path.exists():
            path.write_text("".join(json.dumps(r) + "\n" for r in rows[(repo, file)]))
        return path

    builder.build_pack(fixture_manifest(), out, fetch, log=lambda m: None)
    return out
