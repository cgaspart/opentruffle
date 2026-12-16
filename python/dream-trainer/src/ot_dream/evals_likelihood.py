"""Likelihood evals, candidate vs best (spec §4.7.5).

The bundled eval pack (``/evals``, built by ``scripts/build-evals-pack.py`` from
``evals/manifest.json``) holds one JSONL file per metric, already reduced to its fixed-seed subset.
Each metric is scored on the candidate adapter and on the best adapter (or the bare base when there
is none) against the same base weights, then compared with a paired bootstrap (1,000 resamples).

Task types (``task`` in the pack manifest):

``text``        ``{"id", "text"}``: perplexity over every token (FineWeb-Edu, Wikitext, FLORES).
``completion``  ``{"id", "prompt", "target"}``: raw text, ``target`` scored; ``ppl`` (MBPP,
                HumanEval) or ``loglik`` (GSM8K, MATH-500, needle).
``chat``        ``{"id", "messages", "tools"?, "chat_template_kwargs"?}``: rendered with the model's
                chat template, the final assistant turn scored (Hermes FC, BFCL, multi-turn chat).
``mc``          ``{"id", "prompt", "choices", "answer"}``: option log-likelihood, accuracy in points
                (MMLU-Pro, ARC, HellaSwag; ``normalize`` = per-token mean).
``pair``        ``{"id", "messages", "chosen", "rejected"}``: preference margin in nats/token
                (refusal/safety pairs).

Every metric reduces to per-item ``(num, den)`` pairs so one aggregator serves all measures:
``ppl = exp(-Σnum/Σden)``, ``loglik = Σnum/Σden`` (mean log-prob per token),
``accuracy = 100·Σnum/Σden`` and ``margin = Σnum/Σden``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .config import AnchorRecord, ChatMessage, EvalKind, EvalResult, Measure, ToolSpec
from .data import (
    AnchorExample,
    RenderError,
    TokenSeq,
    encode_text,
    encode_text_completion,
    encode_turn,
    messages_to_template,
    tools_to_template,
)
from .modeling import active_adapter, span_token_logprobs
from .teacher import Interrupted, stop_reason

log = logging.getLogger("ot_dream.evals")

#: Regression tolerances δ of the gate (§4.7.5): ppl +1.5% relative, accuracy −1.0 pt, generation −2.0 pt.
PPL_REL_DELTA = 0.015
ACCURACY_DELTA = 1.0
GENERATION_DELTA = 2.0

#: Metrics whose items come from the night's dataset when it has them (§4.7.5 #12).
DATASET_CHAT_METRIC = "multiturn_chat_ppl"

#: The 15 likelihood metrics of §4.7.5 (``EVAL_METRICS.likelihood`` in ``packages/shared/src/dream.ts``).
LIKELIHOOD_METRICS = (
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
)

#: Below this many paired items the bootstrap SE means nothing: the metric is reported but neither
#: ``improved`` nor ``regressed`` (one noisy item must not satisfy "beyond 2·SE").
MIN_JUDGE_ITEMS = 5

Task = Literal["text", "completion", "chat", "mc", "pair"]


class PackError(ValueError):
    """The eval pack is missing, inconsistent or corrupted."""


class PackMetric(BaseModel):
    model_config = ConfigDict(extra="ignore")

    kind: Literal["likelihood"] = "likelihood"
    task: Task
    measure: Measure
    higher_is_better: bool
    n: int = Field(gt=0)
    file: str
    normalize: bool = False
    max_tokens: int | None = None
    sha256: str | None = None


class PackAnchors(BaseModel):
    """Bundled anchor-replay data (§4.7.4 step 8): ``AnchorRecord`` lines with ``source='bundled'``."""

    model_config = ConfigDict(extra="ignore")

    file: str
    sha256: str | None = None
    count: int | None = None


class PackManifest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    schema_version: Literal[1]
    seed: int
    metrics: dict[str, PackMetric]
    anchors: PackAnchors | None = None


class TextItem(BaseModel):
    id: str
    text: str


class CompletionItem(BaseModel):
    id: str
    prompt: str
    target: str


class ChatItem(BaseModel):
    id: str
    messages: list[ChatMessage]
    tools: list[ToolSpec] = Field(default_factory=list)
    chat_template_kwargs: dict[str, Any] = Field(default_factory=dict)


class McItem(BaseModel):
    id: str
    prompt: str
    choices: list[str] = Field(min_length=2)
    answer: int = Field(ge=0)


class PairItem(BaseModel):
    id: str
    messages: list[ChatMessage]
    chosen: str
    rejected: str
    tools: list[ToolSpec] = Field(default_factory=list)
    chat_template_kwargs: dict[str, Any] = Field(default_factory=dict)


ITEM_MODELS: dict[str, type[BaseModel]] = {
    "text": TextItem,
    "completion": CompletionItem,
    "chat": ChatItem,
    "mc": McItem,
    "pair": PairItem,
}

# ---------------------------------------------------------------------------
# Pack loading
# ---------------------------------------------------------------------------


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_manifest(pack_dir: str | Path) -> PackManifest:
    p = Path(pack_dir) / "manifest.json"
    try:
        return PackManifest.model_validate_json(p.read_bytes())
    except OSError as e:
        raise PackError(f"{p}: cannot read the eval pack manifest: {e}") from e
    except ValidationError as e:
        raise PackError(f"{p}: invalid eval pack manifest: {e}") from e


def _safe_pack_file(pack_dir: str | Path, rel_file: str) -> Path:
    rel = Path(rel_file)
    if not rel_file or "\x00" in rel_file or rel.is_absolute() or ".." in rel.parts:
        raise PackError(f"invalid pack file path: {rel_file!r}")
    root = Path(pack_dir).resolve()
    target = (root / rel).resolve()
    if not target.is_relative_to(root):
        raise PackError(f"pack file escapes pack directory: {rel_file!r}")
    return Path(pack_dir) / rel


def load_items(pack_dir: str | Path, metric: str, spec: PackMetric) -> list[BaseModel]:
    path = _safe_pack_file(pack_dir, spec.file)
    if not path.exists():
        raise PackError(f"{metric}: {path} is missing from the eval pack")
    if spec.sha256 and _sha256(path) != spec.sha256:
        raise PackError(f"{metric}: {path} does not match its sha256 in the pack manifest")
    model = ITEM_MODELS[spec.task]
    items: list[BaseModel] = []
    with path.open("r", encoding="utf-8") as f:
        for lineno, raw in enumerate(f, start=1):
            if not raw.strip():
                continue
            try:
                items.append(model.model_validate_json(raw))
            except ValidationError as e:
                raise PackError(f"{path}:{lineno}: invalid {spec.task} item: {e}") from e
            if len(items) >= spec.n:
                break
    if not items:
        raise PackError(f"{metric}: {path} has no items")
    return items


def load_pack_anchors(pack_dir: str | Path) -> list[AnchorRecord]:
    """The pack's bundled generic chat and tool-trajectory anchors (``AnchorRecord``, ``source='bundled'``)."""
    manifest = load_manifest(pack_dir)
    if manifest.anchors is None:
        raise PackError(f"{Path(pack_dir) / 'manifest.json'}: the eval pack has no bundled anchors")
    path = _safe_pack_file(pack_dir, manifest.anchors.file)
    if not path.exists():
        raise PackError(f"anchors: {path} is missing from the eval pack")
    if manifest.anchors.sha256 and _sha256(path) != manifest.anchors.sha256:
        raise PackError(f"anchors: {path} does not match its sha256 in the pack manifest")
    records: list[AnchorRecord] = []
    with path.open("r", encoding="utf-8") as f:
        for lineno, raw in enumerate(f, start=1):
            if not raw.strip():
                continue
            try:
                rec = AnchorRecord.model_validate_json(raw)
            except ValidationError as e:
                raise PackError(f"{path}:{lineno}: invalid anchor record: {e}") from e
            if rec.source != "bundled":
                raise PackError(f"{path}:{lineno}: pack anchors must have source='bundled'")
            records.append(rec)
    if not records:
        raise PackError(f"anchors: {path} has no records")
    return records


# ---------------------------------------------------------------------------
# Tasks: tokenised units ready to score
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Unit:
    """One eval item. ``seqs`` are scored; ``reduce`` turns their per-token log-probs into (num, den)."""

    id: str
    seqs: tuple[TokenSeq, ...]
    answer: int = 0


@dataclass
class EvalTask:
    metric: str
    kind: EvalKind
    task: Task
    measure: Measure
    higher_is_better: bool
    units: list[Unit] = field(default_factory=list)
    normalize: bool = False
    skipped: int = 0

    @property
    def tokens(self) -> int:
        return sum(len(s.input_ids) for u in self.units for s in u.seqs)


def reduce_unit(task: EvalTask, unit: Unit, logprobs: Sequence[np.ndarray]) -> tuple[float, float]:
    """Per-item ``(num, den)`` for the aggregator."""
    if task.task in ("text", "completion", "chat"):
        lp = logprobs[0]
        return float(lp.sum()), float(lp.size)
    if task.task == "mc":
        scores = [float(lp.mean()) if task.normalize else float(lp.sum()) for lp in logprobs]
        best = int(np.argmax(np.asarray(scores)))
        return (1.0 if best == unit.answer else 0.0), 1.0
    if task.task == "pair":
        chosen, rejected = logprobs
        return float(chosen.mean() - rejected.mean()), 1.0
    raise ValueError(f"unknown task {task.task}")


def aggregate(measure: Measure, num: np.ndarray, den: np.ndarray) -> float:
    total_den = float(den.sum())
    if total_den <= 0:
        return float("nan")
    ratio = float(num.sum()) / total_den
    if measure == "ppl":
        try:
            return math.exp(-ratio)
        except OverflowError:
            return math.inf
    if measure == "accuracy":
        return 100.0 * ratio
    return ratio


def _aggregate_batch(measure: Measure, num: np.ndarray, den: np.ndarray, idx: np.ndarray) -> np.ndarray:
    """Vectorised :func:`aggregate` over bootstrap resamples ``idx`` of shape ``[B, n]``."""
    ratio = num[idx].sum(axis=1) / np.maximum(den[idx].sum(axis=1), 1e-12)
    if measure == "ppl":
        return np.exp(-ratio)
    if measure == "accuracy":
        return 100.0 * ratio
    return ratio


def paired_bootstrap_se(
    measure: Measure,
    cand: tuple[np.ndarray, np.ndarray],
    best: tuple[np.ndarray, np.ndarray],
    resamples: int,
    rng: np.random.Generator,
) -> float:
    """Standard error of ``metric(candidate) - metric(best)`` under paired item resampling."""
    n = cand[0].shape[0]
    if n < 2 or resamples < 2:
        return 0.0
    idx = rng.integers(0, n, size=(resamples, n))
    # A diverged item makes the SE non-finite; the caller handles that (fail closed), no warning needed.
    with np.errstate(invalid="ignore", over="ignore"):
        deltas = _aggregate_batch(measure, *cand, idx) - _aggregate_batch(measure, *best, idx)
        return float(np.std(deltas, ddof=1))


def regression_delta(measure: Measure, best_value: float) -> float:
    if measure == "ppl":
        return PPL_REL_DELTA * abs(best_value)
    if measure == "accuracy":
        return ACCURACY_DELTA
    if measure == "generation":
        return GENERATION_DELTA
    return 0.0


def judge(measure: Measure, higher_is_better: bool, cand: float, best: float, se: float) -> tuple[bool, bool]:
    """``(regressed, improved)``: regressed beyond ``max(2·SE, δ)``, improved beyond ``2·SE``."""
    if not (math.isfinite(cand) and math.isfinite(best) and math.isfinite(se)) or se < 0.0:
        return True, False
    gain = (cand - best) if higher_is_better else (best - cand)
    regressed = -gain > max(2.0 * se, regression_delta(measure, best))
    improved = gain > 2.0 * se
    return regressed, improved


def build_result(
    task: EvalTask,
    cand: tuple[np.ndarray, np.ndarray],
    best: tuple[np.ndarray, np.ndarray],
    resamples: int,
    rng: np.random.Generator,
) -> EvalResult:
    c = aggregate(task.measure, *cand)
    b = aggregate(task.measure, *best)
    se = paired_bootstrap_se(task.measure, cand, best, resamples, rng)
    # Pydantic's `se: float = Field(ge=0)` rejects NaN at construction time; represent a
    # diverged/non-finite bootstrap SE as +inf so callers still detect `not result_is_finite(r)`.
    if not math.isfinite(se):
        se = math.inf
    n = int(cand[0].shape[0])
    if n < MIN_JUDGE_ITEMS:
        if task.kind in ("likelihood", "generation"):
            # Required capability/safety metrics with too few paired items cannot rule out regressions:
            # fail closed instead of silently clearing regressions.
            regressed, improved = True, False
        else:
            # Personalization metric with too few paired items: report, never promote on it.
            regressed, improved = False, False
    else:
        regressed, improved = judge(task.measure, task.higher_is_better, c, b, se)
    return EvalResult(
        metric=task.metric,
        kind=task.kind,
        measure=task.measure,
        higher_is_better=task.higher_is_better,
        candidate=c,
        best=b,
        delta=c - b,
        se=se,
        regressed=regressed,
        improved=improved,
        n=n,
    )


def result_is_finite(r: EvalResult) -> bool:
    return all(math.isfinite(v) for v in (r.candidate, r.best, r.delta, r.se))


def _chat_unit(tokenizer: Any, item: ChatItem, max_len: int) -> Unit:
    msgs = messages_to_template(item.messages)
    if not msgs or msgs[-1]["role"] != "assistant":
        raise RenderError("chat item must end with an assistant turn")
    seq = encode_turn(
        tokenizer,
        msgs[:-1],
        msgs[-1],
        tools_to_template(item.tools),
        item.chat_template_kwargs,
        max_len,
        keep_span_head=True,
    )
    return Unit(item.id, (seq,))


def _pair_unit(tokenizer: Any, item: PairItem, max_len: int) -> Unit:
    msgs = messages_to_template(item.messages)
    tools = tools_to_template(item.tools)
    seqs = tuple(
        encode_turn(
            tokenizer,
            msgs,
            message_to_template_text("assistant", text),
            tools,
            item.chat_template_kwargs,
            max_len,
            content_only=True,
            keep_span_head=True,
        )
        for text in (item.chosen, item.rejected)
    )
    return Unit(item.id, seqs)


def message_to_template_text(role: str, text: str) -> dict[str, Any]:
    return {"role": role, "content": text}


def build_unit(tokenizer: Any, task: Task, item: BaseModel, max_len: int) -> Unit:
    if task == "text":
        assert isinstance(item, TextItem)
        return Unit(item.id, (encode_text(tokenizer, item.text, max_len),))
    if task == "completion":
        assert isinstance(item, CompletionItem)
        return Unit(item.id, (encode_text_completion(tokenizer, item.prompt, item.target, max_len, True),))
    if task == "chat":
        assert isinstance(item, ChatItem)
        return _chat_unit(tokenizer, item, max_len)
    if task == "mc":
        assert isinstance(item, McItem)
        if item.answer >= len(item.choices):
            raise RenderError("answer index out of range")
        seqs = tuple(encode_text_completion(tokenizer, item.prompt, c, max_len, True) for c in item.choices)
        return Unit(item.id, seqs, answer=item.answer)
    assert isinstance(item, PairItem)
    return _pair_unit(tokenizer, item, max_len)


def build_pack_tasks(
    pack_dir: str | Path,
    tokenizer: Any,
    max_len: int,
    metrics: Sequence[str] | None = None,
    dataset_chat: Sequence[AnchorExample] = (),
    on_error: Callable[[str], None] = lambda msg: None,
) -> list[EvalTask]:
    """Tokenise the pack (and the dataset's held-out chat turns) into eval tasks.

    The pack fails closed: a missing or unreadable manifest, a metric file that is missing, corrupt
    (sha256) or invalid, and - when ``metrics`` is None, the production default - any of the 15
    likelihood metrics of §4.7.5 missing from the pack raise :class:`PackError`; the run must not
    produce a candidate the gate cannot check for regressions. Metrics named explicitly in
    ``metrics`` but absent from the pack, and metrics with no scorable item, are reported through
    ``on_error`` and skipped (the gate sees them missing).

    ``multiturn_chat_ppl`` is scored on the user's held-out turns when the dataset has at least
    :data:`MIN_JUDGE_ITEMS` of them, otherwise on the pack's fallback items.
    """
    manifest = load_manifest(pack_dir)
    explicit = metrics is not None
    wanted = list(metrics) if metrics is not None else list(dict.fromkeys([*LIKELIHOOD_METRICS, *manifest.metrics]))
    use_dataset_chat = len(dataset_chat) >= MIN_JUDGE_ITEMS
    if dataset_chat and not use_dataset_chat:
        log.info(
            "%s: %d held-out user turns are too few; using the pack's items", DATASET_CHAT_METRIC, len(dataset_chat)
        )
    absent = [n for n in wanted if n not in manifest.metrics and not (n == DATASET_CHAT_METRIC and use_dataset_chat)]
    if absent and not explicit:
        raise PackError(f"{Path(pack_dir) / 'manifest.json'}: the eval pack lacks {', '.join(absent)}")
    tasks: list[EvalTask] = []
    for name in wanted:
        if name == DATASET_CHAT_METRIC and use_dataset_chat:
            task = EvalTask(name, "likelihood", "chat", "ppl", False)
            task.units = [Unit(a.id, (a.seq,)) for a in dataset_chat]
            tasks.append(task)
            continue
        spec = manifest.metrics.get(name)
        if spec is None:
            on_error(f"eval metric {name} is not in the eval pack; skipped")
            continue
        items = load_items(pack_dir, name, spec)
        task = EvalTask(name, spec.kind, spec.task, spec.measure, spec.higher_is_better, normalize=spec.normalize)
        limit = spec.max_tokens or max_len
        for item in items:
            try:
                task.units.append(build_unit(tokenizer, spec.task, item, limit))
            except RenderError as e:
                task.skipped += 1
                log.warning("%s: skipping item %s: %s", name, getattr(item, "id", "?"), e)
        if not task.units:
            on_error(f"eval metric {name}: no scorable items; skipped")
            continue
        tasks.append(task)
    return tasks


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------


@dataclass
class Scores:
    num: np.ndarray
    den: np.ndarray


class EvalDeadlineReached(Exception):
    """The evaluation budget expired. Discard the unfinished metric and proceed to export."""


def score_tasks(
    model: Any,
    tasks: Sequence[EvalTask],
    adapter_name: str | None,
    progress: Callable[[int, int], None] | None = None,
    should_stop: Callable[[], bool] = lambda: False,
    *,
    deadline_reached: Callable[[], bool] = lambda: False,
) -> dict[str, Scores]:
    """Score every unit with ``adapter_name`` enabled (None = bare base model)."""

    def check_budget() -> None:
        if should_stop():
            raise Interrupted(stop_reason(should_stop, "during evals"))
        if deadline_reached():
            raise EvalDeadlineReached

    check_budget()  # Avoid switching adapters when there is no time left.
    total = sum(len(t.units) for t in tasks)
    done = 0
    out: dict[str, Scores] = {}
    was_training = model.training
    model.eval()
    try:
        with active_adapter(model, adapter_name):
            for task in tasks:
                num = np.zeros(len(task.units), dtype=np.float64)
                den = np.zeros(len(task.units), dtype=np.float64)
                for i, unit in enumerate(task.units):
                    # Each choice or preference alternative needs a separate model forward.
                    lps = []
                    for seq in unit.seqs:
                        check_budget()
                        lps.append(span_token_logprobs(model, seq).double().numpy())
                    num[i], den[i] = reduce_unit(task, unit, lps)
                    done += 1
                    if progress:
                        progress(done, total)
                out[task.metric] = Scores(num, den)
    finally:
        model.train(was_training)
    return out


def compare(
    tasks: Sequence[EvalTask],
    cand: dict[str, Scores],
    best: dict[str, Scores],
    resamples: int,
    seed: int,
) -> list[EvalResult]:
    results: list[EvalResult] = []
    for task in tasks:
        if task.metric not in cand or task.metric not in best:
            continue
        rng = np.random.default_rng([seed, int.from_bytes(hashlib.sha1(task.metric.encode()).digest()[:4], "big")])
        c, b = cand[task.metric], best[task.metric]
        results.append(build_result(task, (c.num, c.den), (b.num, b.den), resamples, rng))
    return results


def write_json(path: Path, payload: Any) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
    tmp.replace(path)
