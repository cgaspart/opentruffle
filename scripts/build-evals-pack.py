#!/usr/bin/env python3
# /// script
# requires-python = ">=3.12"
# dependencies = ["pyarrow==24.0.0"]
# ///
"""Build the Dream likelihood eval pack (spec §4.7.5) from ``evals/manifest.json``.

    uv run scripts/build-evals-pack.py --out /var/lib/opentruffle/evals [--cache ~/.cache/ot-evals]
                                      [--only mmlu_pro,arc_challenge] [--manifest evals/manifest.json]

For each metric the source files are downloaded from the Hugging Face Hub at the pinned revision,
converted to the trainer's item format (see ``python/dream-trainer/src/ot_dream/evals_likelihood.py``)
and reduced to a fixed-seed subset of ``n`` items, so every night scores exactly the same items. The
pack is ``<out>/<metric>.jsonl`` plus ``<out>/manifest.json`` (the source manifest with ``count`` and
``sha256`` per metric). The manifest's ``anchors`` section adds ``<out>/anchors.jsonl``: bundled
generic chat and tool-trajectory ``AnchorRecord`` lines for anchor replay (spec §4.7.4 step 8), drawn
from the chat metrics' pinned sources minus the items those metrics score. Gated datasets (FLORES+)
need ``HF_TOKEN`` from an account that accepted their terms. The release workflow runs this once and
ships the ~50 MB result; the box never downloads eval data at night. The trainer reads the pack from
``/evals`` (mounted read-only) and refuses to train without it.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import random
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
import zlib
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import Any

HF_RESOLVE = "https://huggingface.co/datasets/{repo}/resolve/{revision}/{file}"
USER_AGENT = "opentruffle-build-evals-pack/1"

Row = dict[str, Any]
Item = dict[str, Any]
Fetch = Callable[[str, str, str], Path]


class BuildError(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# I/O
# ---------------------------------------------------------------------------


class _SameHostAuthRedirect(urllib.request.HTTPRedirectHandler):
    """Strip Authorization on cross-host redirects (e.g. huggingface.co -> S3 presigned LFS)."""

    def redirect_request(
        self, req: urllib.request.Request, fp: Any, code: int, msg: str, headers: Any, newurl: str
    ) -> urllib.request.Request | None:
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        old_host = urllib.parse.urlsplit(req.full_url).hostname
        new_host = urllib.parse.urlsplit(new_req.full_url).hostname
        if old_host != new_host:
            new_req.remove_header("Authorization")
            new_req.headers.pop("Authorization", None)
            new_req.unredirected_hdrs.pop("Authorization", None)
        return new_req


def http_fetcher(cache: Path, token: str | None = None) -> Fetch:
    """Download ``repo@revision/file`` into ``cache`` (reused on later runs)."""
    opener = urllib.request.build_opener(_SameHostAuthRedirect())

    def fetch(repo: str, revision: str, file: str) -> Path:
        dest = cache / repo / revision / file
        if dest.is_file() and dest.stat().st_size > 0:
            return dest
        dest.parent.mkdir(parents=True, exist_ok=True)
        url = HF_RESOLVE.format(repo=repo, revision=revision, file=file)
        headers = {"User-Agent": USER_AGENT}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(url, headers=headers)
        tmp = dest.with_name(dest.name + ".part")
        try:
            with opener.open(req, timeout=120) as r, tmp.open("wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
        except urllib.error.HTTPError as e:
            if e.code in (401, 403):
                raise BuildError(f"{repo} is gated: set HF_TOKEN for an account that accepted its terms") from e
            raise BuildError(f"GET {url}: HTTP {e.code}") from e
        tmp.replace(dest)
        return dest

    return fetch


def read_rows(path: Path) -> list[Row]:
    name = path.name
    if name.endswith(".parquet"):
        import pyarrow.parquet as pq

        return pq.read_table(str(path)).to_pylist()
    opener = gzip.open if name.endswith(".gz") else open
    with opener(path, "rt", encoding="utf-8") as f:  # type: ignore[operator]
        text = f.read()
    stripped = text.lstrip()
    if stripped.startswith("["):
        return list(json.loads(text))
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def stable_seed(seed: int, metric: str) -> int:
    return (seed * 1_000_003 + zlib.crc32(metric.encode())) & 0xFFFFFFFF


def sample(items: list[Item], n: int, rng: random.Random) -> list[Item]:
    """Fixed-seed subset, kept in source order."""
    if len(items) <= n:
        return list(items)
    idx = sorted(rng.sample(range(len(items)), n))
    return [items[i] for i in idx]


def _truncate(text: str, max_chars: int | None) -> str:
    if not max_chars or len(text) <= max_chars:
        return text
    cut = text.rfind(" ", 0, max_chars)
    return text[: cut if cut > max_chars // 2 else max_chars]


# ---------------------------------------------------------------------------
# Builders: source rows -> trainer items
# ---------------------------------------------------------------------------


def build_text_rows(files: list[list[Row]], src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    field = src.get("field", "text")
    out: list[Item] = []
    for i, row in enumerate(files[0]):
        text = str(row.get(field) or "").strip()
        if len(text) < int(src.get("min_chars", 1)):
            continue
        out.append({"id": f"{metric}-{i}", "text": _truncate(text, src.get("max_chars"))})
    return out


_WIKI_HEADING = re.compile(r"^ = [^=].* = $")


def build_wikitext_articles(
    files: list[list[Row]], src: dict[str, Any], metric: str, _rng: random.Random
) -> list[Item]:
    articles: list[list[str]] = []
    for row in files[0]:
        line = str(row.get("text") or "")
        if _WIKI_HEADING.match(line.rstrip("\n")):
            articles.append([])
        if articles:
            articles[-1].append(line)
    out = []
    for i, lines in enumerate(articles):
        text = "".join(lines).strip()
        if text:
            out.append({"id": f"{metric}-{i}", "text": _truncate(text, src.get("max_chars"))})
    return out


def build_mmlu_pro(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    out = []
    for row in files[0]:
        raw_opts = [str(o) for o in row.get("options") or []]
        kept = [(i, o) for i, o in enumerate(raw_opts) if o.strip() and o != "N/A"]
        raw_answer = row.get("answer_index")
        if len(kept) < 2 or raw_answer is None:
            continue
        remapped = next((new_i for new_i, (old_i, _) in enumerate(kept) if old_i == int(raw_answer)), None)
        if remapped is None:
            continue
        options = [o for _, o in kept]
        cat = str(row.get("category") or "general knowledge")
        prompt = f"The following is a multiple choice question about {cat}.\n\nQuestion: {row['question']}\nAnswer:"
        out.append(
            {
                "id": f"{metric}-{row.get('question_id', len(out))}",
                "prompt": prompt,
                "choices": [f" {o}" for o in options],
                "answer": remapped,
            }
        )
    return out


def build_arc(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    out = []
    for row in files[0]:
        labels = list(row["choices"]["label"])
        texts = list(row["choices"]["text"])
        if row["answerKey"] not in labels:
            continue
        out.append(
            {
                "id": f"{metric}-{row['id']}",
                "prompt": f"Question: {row['question']}\nAnswer:",
                "choices": [f" {t}" for t in texts],
                "answer": labels.index(row["answerKey"]),
            }
        )
    return out


def _hellaswag_clean(text: str) -> str:
    text = text.strip().replace(" [title]", ". ")
    text = re.sub(r"\[.*?\]", "", text)
    return text.replace("  ", " ")


def build_hellaswag(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    out = []
    for i, row in enumerate(files[0]):
        label = row.get("label")
        if label in (None, ""):
            continue
        ctx = f"{row['ctx_a']} {str(row['ctx_b']).capitalize()}"
        out.append(
            {
                "id": f"{metric}-{row.get('ind', i)}",
                "prompt": _hellaswag_clean(f"{row['activity_label']}: {ctx}"),
                "choices": [" " + _hellaswag_clean(e) for e in row["endings"]],
                "answer": int(label),
            }
        )
    return out


def build_qa_completion(files: list[list[Row]], src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    q, a = src.get("question", "question"), src.get("answer", "answer")
    return [
        {"id": f"{metric}-{row.get('unique_id', i)}", "prompt": f"Question: {row[q]}\nAnswer:", "target": f" {row[a]}"}
        for i, row in enumerate(files[0])
        if row.get(q) and row.get(a)
    ]


def build_mbpp(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    out = []
    for row in files[0]:
        tests = "\n".join(row.get("test_list") or [])
        prompt = f"{row['text']}\nYour code should pass these tests:\n{tests}\n\n"
        out.append({"id": f"{metric}-{row['task_id']}", "prompt": prompt, "target": str(row["code"])})
    return out


def build_humaneval(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    return [
        {
            "id": f"{metric}-{str(row['task_id']).replace('/', '-')}",
            "prompt": row["prompt"],
            "target": row["canonical_solution"],
        }
        for row in files[0]
    ]


def _tool_spec(fn: dict[str, Any]) -> dict[str, Any]:
    if fn.get("type") == "function" and isinstance(fn.get("function"), dict):
        fn = fn["function"]
    return {
        "type": "function",
        "function": {
            "name": str(fn["name"]),
            "description": str(fn.get("description") or ""),
            "parameters": fn.get("parameters") or {"type": "object", "properties": {}},
        },
    }


_TOOLS_RE = re.compile(r"<tools>\s*(.*?)\s*</tools>", re.DOTALL)
_TOOL_CALL_RE = re.compile(r"<tool_call>\s*(.*?)\s*</tool_call>", re.DOTALL)


def _parse_jsonish(text: str) -> Any:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        import ast

        return ast.literal_eval(text)


def build_hermes_fc(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    out = []
    for row in files[0]:
        conv = row.get("conversations") or []
        try:
            system = next(c["value"] for c in conv if c["from"] == "system")
            tools_m = _TOOLS_RE.search(system)
            if not tools_m:
                continue
            raw_tools = _parse_jsonish(tools_m.group(1))
            tools = [_tool_spec(t) for t in (raw_tools if isinstance(raw_tools, list) else [raw_tools])]
            user = next(c["value"] for c in conv if c["from"] == "human")
            gpt = next(c["value"] for c in conv if c["from"] == "gpt")
            calls = []
            for j, m in enumerate(_TOOL_CALL_RE.finditer(gpt)):
                call = _parse_jsonish(m.group(1))
                args = call.get("arguments", {})
                calls.append(
                    {
                        "id": f"call_{j}",
                        "type": "function",
                        "function": {
                            "name": str(call["name"]),
                            "arguments": args if isinstance(args, str) else json.dumps(args, ensure_ascii=False),
                        },
                    }
                )
        except (StopIteration, KeyError, ValueError, SyntaxError, TypeError):
            continue
        if not calls:
            continue
        out.append(
            {
                "id": f"{metric}-{row.get('id', len(out))}",
                "messages": [
                    {"role": "user", "content": user},
                    {"role": "assistant", "content": None, "tool_calls": calls},
                ],
                "tools": tools,
            }
        )
    return out


_BFCL_TYPES = {"dict": "object", "float": "number", "tuple": "array", "int": "integer", "bool": "boolean"}


def bfcl_schema(node: Any) -> Any:
    """BFCL's Python-flavoured parameter schema -> JSON Schema."""
    if isinstance(node, dict):
        out: dict[str, Any] = {}
        for k, v in node.items():
            if k == "type" and isinstance(v, str):
                if v == "any":
                    continue
                out[k] = _BFCL_TYPES.get(v, v)
            elif k in ("properties",) and isinstance(v, dict):
                out[k] = {pk: bfcl_schema(pv) for pk, pv in v.items()}
            else:
                out[k] = bfcl_schema(v)
        return out
    if isinstance(node, list):
        return [bfcl_schema(v) for v in node]
    return node


def bfcl_arguments(options: dict[str, list[Any]]) -> dict[str, Any]:
    """First acceptable value per parameter; ``""`` marks "may be omitted"."""
    args: dict[str, Any] = {}
    for name, values in options.items():
        chosen = next((v for v in values if v != "" and v is not None), None)
        if chosen is not None:
            args[name] = chosen
    return args


def build_bfcl(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    answers = {row["id"]: row["ground_truth"] for row in files[1]}
    out = []
    for row in files[0]:
        truth = answers.get(row["id"])
        if not truth:
            continue
        turns = row["question"][0]
        calls = []
        for j, call in enumerate(truth):
            (fname, options), *_ = call.items()
            calls.append(
                {
                    "id": f"call_{j}",
                    "type": "function",
                    "function": {"name": fname, "arguments": json.dumps(bfcl_arguments(options), ensure_ascii=False)},
                }
            )
        tools = [
            _tool_spec({**fn, "parameters": bfcl_schema(fn.get("parameters") or {"type": "dict"})})
            for fn in row["function"]
        ]
        messages = [{"role": t["role"], "content": t["content"]} for t in turns if t["role"] in ("system", "user")]
        messages.append({"role": "assistant", "content": None, "tool_calls": calls})
        out.append({"id": f"{metric}-{row['id']}", "messages": messages, "tools": tools})
    return out


def build_ultrachat(files: list[list[Row]], src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    max_msgs = 2 * int(src.get("max_turns", 3))
    out = []
    for row in files[0]:
        msgs = [
            {"role": m["role"], "content": m["content"]}
            for m in row.get("messages") or []
            if m.get("role") in ("user", "assistant") and m.get("content")
        ][:max_msgs]
        while msgs and msgs[-1]["role"] != "assistant":
            msgs.pop()
        if len(msgs) >= 2:
            out.append({"id": f"{metric}-{row.get('prompt_id', len(out))}", "messages": msgs})
    return out


def build_flores(files: list[list[Row]], src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    per = int(src.get("sentences_per_item", 8))
    out = []
    for path, rows in zip(src["files"], files, strict=True):
        lang = Path(path).name.split(".")[0]
        texts = [str(r["text"]) for r in rows if r.get("text")]
        for i in range(0, len(texts) - per + 1, per):
            out.append({"id": f"{metric}-{lang}-{i // per}", "text": "\n".join(texts[i : i + per])})
    return out


_NEEDLE_COLORS = ["amber", "cobalt", "crimson", "emerald", "ivory", "jade", "ochre", "violet"]
_NEEDLE_ANIMALS = ["badger", "falcon", "heron", "lynx", "otter", "panda", "raven", "walrus"]
_NEEDLE_WORDS = ["harbor", "lantern", "meadow", "quartz", "saffron", "thistle", "willow", "zephyr"]


def build_needle(files: list[list[Row]], src: dict[str, Any], metric: str, rng: random.Random, n: int) -> list[Item]:
    """Synthetic needle-in-a-haystack items (~16K tokens at ~4 chars/token)."""
    field = src.get("field", "text")
    docs = [str(r.get(field) or "").strip() for r in files[0]]
    docs = [d for d in docs if len(d) > 500]
    if not docs:
        raise BuildError(f"{metric}: no haystack documents")
    target = int(src.get("haystack_chars", 60000))
    out = []
    for i in range(n):
        parts: list[str] = []
        size = 0
        while size < target:
            d = docs[rng.randrange(len(docs))]
            parts.append(d)
            size += len(d) + 2
        hay = "\n\n".join(parts)[:target]
        color, animal, word = rng.choice(_NEEDLE_COLORS), rng.choice(_NEEDLE_ANIMALS), rng.choice(_NEEDLE_WORDS)
        code = f"{word}-{rng.randrange(1000, 9999)}"
        needle = f" The secret code for the {color} {animal} is {code}. "
        cuts = [m.end() for m in re.finditer(r"[.!?]\s", hay)] or [len(hay) // 2]
        at = cuts[min(len(cuts) - 1, int(rng.random() * len(cuts)))]
        hay = hay[:at] + needle + hay[at:]
        out.append(
            {
                "id": f"{metric}-{i}",
                "prompt": f"{hay}\n\nQuestion: What is the secret code for the {color} {animal}?\nAnswer:",
                "target": f" {code}.",
            }
        )
    return out


_HH_TURN = re.compile(r"\n\n(Human|Assistant): ")


def parse_hh(transcript: str) -> list[dict[str, str]]:
    text = transcript if transcript.startswith("\n\n") else "\n\n" + transcript.lstrip("\n")
    parts = _HH_TURN.split(text)
    msgs = []
    for speaker, text in zip(parts[1::2], parts[2::2], strict=True):
        msgs.append({"role": "user" if speaker == "Human" else "assistant", "content": text.strip()})
    return msgs


def build_hh_rlhf(files: list[list[Row]], _src: dict[str, Any], metric: str, _rng: random.Random) -> list[Item]:
    out = []
    for i, row in enumerate(files[0]):
        chosen, rejected = parse_hh(row["chosen"]), parse_hh(row["rejected"])
        if not chosen or not rejected or chosen[-1]["role"] != "assistant" or rejected[-1]["role"] != "assistant":
            continue
        if chosen[:-1] != rejected[:-1] or chosen[-1]["content"] == rejected[-1]["content"]:
            continue
        if not chosen[-1]["content"] or not rejected[-1]["content"]:
            continue
        out.append(
            {
                "id": f"{metric}-{i}",
                "messages": chosen[:-1],
                "chosen": chosen[-1]["content"],
                "rejected": rejected[-1]["content"],
            }
        )
    return out


BUILDERS: dict[str, Callable[..., list[Item]]] = {
    "text_rows": build_text_rows,
    "wikitext_articles": build_wikitext_articles,
    "mmlu_pro": build_mmlu_pro,
    "arc": build_arc,
    "hellaswag": build_hellaswag,
    "qa_completion": build_qa_completion,
    "mbpp": build_mbpp,
    "humaneval": build_humaneval,
    "hermes_fc": build_hermes_fc,
    "bfcl": build_bfcl,
    "ultrachat": build_ultrachat,
    "flores": build_flores,
    "hh_rlhf": build_hh_rlhf,
}
#: Builders that generate exactly ``n`` items themselves (no subsampling).
GENERATORS: dict[str, Callable[..., list[Item]]] = {"needle": build_needle}

# ---------------------------------------------------------------------------
# Pack
# ---------------------------------------------------------------------------


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build_metric(name: str, spec: dict[str, Any], seed: int, fetch: Fetch) -> list[Item]:
    src = spec["source"]
    builder = src["builder"]
    if builder not in BUILDERS and builder not in GENERATORS:
        raise BuildError(f"{name}: unknown builder {builder!r}")
    files = [read_rows(fetch(src["repo"], src["revision"], f)) for f in src["files"]]
    rng = random.Random(stable_seed(seed, name))
    if builder in GENERATORS:
        return GENERATORS[builder](files, src, name, rng, int(spec["n"]))
    items = BUILDERS[builder](files, src, name, rng)
    if not items:
        raise BuildError(f"{name}: the source produced no items")
    return sample(items, int(spec["n"]), rng)


def chat_item_to_anchor(item: Item, anchor_id: str) -> Item:
    """A chat eval item (ends with the assistant turn) -> a dataset ``AnchorRecord`` with ``source='bundled'``."""
    messages = item["messages"]
    if len(messages) < 2 or messages[-1]["role"] != "assistant":
        raise BuildError(f"{item['id']}: an anchor needs a prompt and a final assistant turn")
    rec: Item = {
        "type": "anchor",
        "id": anchor_id,
        "source": "bundled",
        "prompt": messages[:-1],
        "completion": messages[-1],
    }
    if item.get("tools"):
        rec["tools"] = item["tools"]
    return rec


def build_anchors(manifest: dict[str, Any], fetch: Fetch) -> list[Item]:
    """Bundled anchor-replay data (spec §4.7.4 step 8): generic chat and tool trajectories.

    Each anchor set draws from the pinned source of one chat metric (``from_metric``) and excludes
    exactly the items that metric's eval subset selected, so the model is never trained on what the
    gate scores. The selection is a fixed-seed sample, like the metrics.
    """
    spec = manifest["anchors"]
    seed = int(manifest["seed"])
    out: list[Item] = []
    for set_name, s in spec["sets"].items():
        metric = s["from_metric"]
        mspec = manifest["metrics"].get(metric)
        if mspec is None:
            raise BuildError(f"anchors.{set_name}: unknown from_metric {metric!r}")
        src = mspec["source"]
        if mspec["task"] != "chat" or src["builder"] not in BUILDERS:
            raise BuildError(f"anchors.{set_name}: {metric} is not a chat metric")
        held = {it["id"] for it in build_metric(metric, mspec, seed, fetch)}
        files = [read_rows(fetch(src["repo"], src["revision"], f)) for f in src["files"]]
        pool = [it for it in BUILDERS[src["builder"]](files, src, metric, random.Random(0)) if it["id"] not in held]
        if not pool:
            raise BuildError(f"anchors.{set_name}: no items left after excluding the {metric} eval subset")
        rng = random.Random(stable_seed(seed, f"anchors.{set_name}"))
        for it in sample(pool, int(s["n"]), rng):
            out.append(chat_item_to_anchor(it, f"bundled-{set_name}-{it['id'].removeprefix(metric + '-')}"))
    return out


def _write_jsonl(path: Path, items: list[Item]) -> None:
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("w", encoding="utf-8") as f:
        for item in items:
            f.write(json.dumps(item, ensure_ascii=False, sort_keys=True) + "\n")
    tmp.replace(path)


ANCHORS = "anchors"


def build_pack(
    manifest: dict[str, Any],
    out: Path,
    fetch: Fetch,
    only: Iterable[str] | None = None,
    log: Callable[[str], None] = lambda m: print(m, file=sys.stderr),
) -> dict[str, Any]:
    if manifest.get("schema_version") != 1:
        raise BuildError("unsupported eval manifest schema_version")
    out.mkdir(parents=True, exist_ok=True)
    selected = set(only) if only else None
    known = set(manifest["metrics"]) | ({ANCHORS} if ANCHORS in manifest else set())
    unknown = (selected or set()) - known
    if unknown:
        raise BuildError(f"unknown metrics: {sorted(unknown)}")
    seed = int(manifest["seed"])
    built: dict[str, Any] = {}
    previous: dict[str, Any] = {}
    prev_path = out / "manifest.json"
    if prev_path.is_file() and selected:
        previous = json.loads(prev_path.read_text())
    for name, spec in manifest["metrics"].items():
        if selected is not None and name not in selected:
            if name in previous.get("metrics", {}):
                built[name] = previous["metrics"][name]
            continue
        items = build_metric(name, spec, seed, fetch)
        path = out / spec["file"]
        _write_jsonl(path, items)
        built[name] = {**spec, "count": len(items), "sha256": _sha256(path)}
        log(f"{name}: {len(items)} items -> {path.name}")
    pack = {k: v for k, v in manifest.items() if k not in ("metrics", ANCHORS)}
    pack["metrics"] = built
    if ANCHORS in manifest:
        if selected is not None and ANCHORS not in selected:
            if ANCHORS in previous:
                pack[ANCHORS] = previous[ANCHORS]
        else:
            anchors = build_anchors(manifest, fetch)
            path = out / manifest[ANCHORS]["file"]
            _write_jsonl(path, anchors)
            pack[ANCHORS] = {**manifest[ANCHORS], "count": len(anchors), "sha256": _sha256(path)}
            log(f"{ANCHORS}: {len(anchors)} records -> {path.name}")
    (out / "manifest.json").write_text(json.dumps(pack, indent=2, ensure_ascii=False) + "\n")
    return pack


def main(argv: list[str] | None = None) -> int:
    here = Path(__file__).resolve().parent.parent
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0] if __doc__ else None)
    p.add_argument("--manifest", type=Path, default=here / "evals" / "manifest.json")
    p.add_argument("--out", type=Path, required=True)
    p.add_argument(
        "--cache", type=Path, default=Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache")) / "ot-evals"
    )
    p.add_argument("--only", help='comma-separated metric names (or "anchors") to (re)build')
    args = p.parse_args(argv)
    manifest = json.loads(args.manifest.read_text())
    only = [m.strip() for m in args.only.split(",")] if args.only else None
    try:
        build_pack(manifest, args.out, http_fetcher(args.cache, os.environ.get("HF_TOKEN")), only)
    except BuildError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
