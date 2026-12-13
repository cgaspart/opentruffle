#!/usr/bin/env python3
"""Run private, held-out exact-answer probes directly on the local llama.cpp server.

The same user message is sent with all adapters disabled and, optionally, with exactly
one loaded adapter enabled. No access to the app, retrieval, or global scale changes.
The private output contains transcripts. See docs/benchmarks.md before collecting a run.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
from datetime import UTC, datetime
from http.client import HTTPConnection
from pathlib import Path
from statistics import mean
from typing import Any

SEED = 42
RESAMPLES = 1000


def request(port: int, path: str, body: dict | None = None) -> Any:
    # No proxy, redirect handling or ambient API credentials. Always use the loopback engine.
    conn = HTTPConnection("127.0.0.1", port, timeout=120)
    try:
        if body is None:
            conn.request("GET", path)
        else:
            conn.request("POST", path, json.dumps(body), {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"engine returned HTTP {response.status} on {path}")
        return json.load(response)
    finally:
        conn.close()


def normalise(text: str) -> str:
    return " ".join(text.casefold().split())


def read_cases(path: Path) -> list[dict]:
    cases = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(cases, list) or len(cases) < 5:
        raise ValueError("supply at least five distinct held-out cases")
    seen = set()
    for i, case in enumerate(cases):
        if not isinstance(case, dict) or set(case) != {"prompt", "answers"}:
            raise ValueError(f"case {i} needs prompt and answers only")
        prompt, answers = case["prompt"], case["answers"]
        if not isinstance(prompt, str) or not normalise(prompt) or normalise(prompt) in seen:
            raise ValueError(f"case {i} needs a distinct, nonempty prompt")
        seen.add(normalise(prompt))
        if (
            not isinstance(answers, list)
            or not answers
            or not all(isinstance(a, str) and normalise(a) for a in answers)
        ):
            raise ValueError(f"case {i} needs at least one nonempty accepted answer")
    return cases


def paired_delta(base: list[bool], adapted: list[bool]) -> dict:
    """Percentile interval on the mean of paired correctness differences, in percentage points."""
    deltas = [100 * (b - a) for a, b in zip(base, adapted, strict=True)]
    rng = random.Random(SEED)
    draws = sorted(mean(rng.choices(deltas, k=len(deltas))) for _ in range(RESAMPLES))
    return {"points": mean(deltas), "ci95": [draws[24], draws[974]], "resamples": RESAMPLES}


def measure(cases: list[dict], port: int, adapter: str | None) -> dict:
    loaded = request(port, "/lora-adapters")
    if not isinstance(loaded, list) or not all(
        isinstance(row, dict)
        and type(row.get("id")) is int
        and row["id"] >= 0
        and isinstance(row.get("path"), str)
        and row["path"]
        and type(row.get("scale")) in (int, float)
        and math.isfinite(row["scale"])
        for row in loaded
    ):
        raise ValueError("engine returned an invalid adapter list")
    ids = [row["id"] for row in loaded]
    if len(ids) != len(set(ids)):
        raise ValueError("ambiguous adapter IDs")
    arms: dict[str, int | None] = {"base": None}
    if adapter is not None:
        matches = [r["id"] for r in loaded if r["path"] == f"/adapters/{adapter}/adapter.gguf"]
        if len(matches) != 1:
            raise ValueError("the requested adapter must be loaded exactly once")
        arms["adapted"] = matches[0]

    results = []
    for case in cases:
        prompt = case["prompt"]
        trial: dict[str, Any] = {"prompt": prompt}
        for name, selected in arms.items():
            payload = {
                "model": "core",
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0,
                "seed": SEED,
                "max_tokens": 128,
                "cache_prompt": False,
                "chat_template_kwargs": {"enable_thinking": False},
                "lora": [{"id": i, "scale": int(i == selected)} for i in ids],
            }
            result = request(port, "/v1/chat/completions", payload)
            choice = result["choices"][0]
            text = choice["message"]["content"]
            if choice["finish_reason"] != "stop" or not isinstance(text, str) or not text.strip():
                raise RuntimeError("incomplete response from the engine")
            trial[name] = {"reply": text, "correct": normalise(text) in map(normalise, case["answers"])}
        results.append(trial)
    if request(port, "/lora-adapters") != loaded:
        raise RuntimeError("the adapter set or scales changed during the experiment")
    scores = {name: [trial[name]["correct"] for trial in results] for name in arms}
    report = {
        "finished_at": datetime.now(UTC).isoformat(),
        "suite_sha256": hashlib.sha256(json.dumps(cases, sort_keys=True).encode()).hexdigest(),
        "adapter": adapter,
        "n": len(cases),
        "seed": SEED,
        "accuracy_percent": {name: 100 * mean(values) for name, values in scores.items()},
        "transcripts": results,
    }
    if "adapted" in scores:
        report["paired_delta"] = paired_delta(scores["base"], scores["adapted"])
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", required=True, type=Path, help="private JSON array of {prompt, answers}")
    parser.add_argument("--out", required=True, type=Path, help="new private transcript file")
    parser.add_argument("--port", default=7301, type=int, help="local llama.cpp port")
    parser.add_argument("--adapter", help="loaded adapter directory ID, omit for a base-only run")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("choose a port between 1 and 65535")
    if args.out.exists():
        parser.error("choose a new output file")
    report = measure(read_cases(args.cases), args.port, args.adapter)
    fd = os.open(args.out, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as output:
        json.dump(report, output, indent=2, ensure_ascii=False)
        output.write("\n")
    print(json.dumps({k: v for k, v in report.items() if k not in {"transcripts", "adapter"}}))


if __name__ == "__main__":
    main()
