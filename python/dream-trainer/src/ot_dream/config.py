"""Trainer contract models (pydantic mirror of ``packages/shared/src/dream.ts``).

The zod schemas in ``@opentruffle/shared`` are authoritative. Their JSON Schemas are committed under
``packages/shared/schemas/*.schema.json`` and ``tests/test_contract_schemas.py`` checks these models
and the files the trainer writes against them.

Conventions that keep the mirror exact:

* zod ``.optional()`` (absent allowed, ``null`` rejected) is declared as ``T = Field(default=None)``
  with a non-nullable annotation, and :class:`ContractModel` drops such fields from the output when
  they are unset, so we never emit ``null`` where the contract does not allow it.
* zod ``.nullable()`` is ``T | None`` (required unless zod also gives a default).
* zod objects strip unknown keys, so models ignore extra fields.
"""

from __future__ import annotations

import json
import math
import types
import typing
from pathlib import Path
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, model_serializer

MAX_SAFE_INT = 9007199254740991

Id = Annotated[str, Field(min_length=1)]
NodeId = Annotated[int, Field(gt=0, le=MAX_SAFE_INT)]
Timestamp = Annotated[int, Field(ge=0, le=MAX_SAFE_INT)]
Int = Annotated[int, Field(ge=-MAX_SAFE_INT, le=MAX_SAFE_INT)]


def _allows_none(annotation: Any) -> bool:
    if annotation is None or annotation is type(None) or annotation is Any:
        return True
    origin = typing.get_origin(annotation)
    if origin is Annotated:
        return _allows_none(typing.get_args(annotation)[0])
    if origin in (Union, types.UnionType):
        return any(_allows_none(a) for a in typing.get_args(annotation))
    return False


class NonFiniteValueError(ValueError):
    """A contract value is NaN or infinite (JSON has no such number; zod's ``z.number()`` rejects null)."""


def _check_finite(model: str, name: str, value: Any) -> None:
    if isinstance(value, float) and not math.isfinite(value):
        raise NonFiniteValueError(f"{model}.{name} is {value}; contract numbers must be finite")
    if isinstance(value, list):
        for i, v in enumerate(value):
            _check_finite(model, f"{name}[{i}]", v)


class ContractModel(BaseModel):
    """Base for contract models: ignores unknown keys, never serialises ``null`` for optional fields
    and refuses to serialise non-finite numbers (which would come out as ``null`` and break the
    orchestrator's parse instead of surfacing as a trainer error)."""

    model_config = ConfigDict(extra="ignore")

    @model_serializer(mode="wrap")
    def _drop_absent_optionals(self, handler: Any) -> Any:
        # An unset optional nested model reaches here as None (its field default).
        if isinstance(self, BaseModel):
            for name in type(self).model_fields:
                _check_finite(type(self).__name__, name, getattr(self, name, None))
        data = handler(self)
        if isinstance(data, dict):
            for name, field in type(self).model_fields.items():
                if name in data and data[name] is None and not _allows_none(field.annotation):
                    del data[name]
        return data

    def to_json(self) -> str:
        return json.dumps(self.model_dump(mode="json"), ensure_ascii=False, separators=(",", ":"))


# ---------------------------------------------------------------------------
# Chat messages (packages/shared/src/inference.ts)
# ---------------------------------------------------------------------------


class TextPart(ContractModel):
    type: Literal["text"]
    text: str


class ImageUrl(ContractModel):
    url: str
    detail: Literal["auto", "low", "high"] = Field(default=None)


class ImagePart(ContractModel):
    type: Literal["image_url"]
    image_url: ImageUrl


ContentPart = Annotated[TextPart | ImagePart, Field(discriminator="type")]


class ToolCallFunction(ContractModel):
    name: str
    arguments: str


class ToolCall(ContractModel):
    id: str
    type: Literal["function"] = "function"
    function: ToolCallFunction


class SystemChatMessage(ContractModel):
    role: Literal["system"]
    content: str


class UserChatMessage(ContractModel):
    role: Literal["user"]
    content: str | list[ContentPart]
    name: str = Field(default=None)


class AssistantChatMessage(ContractModel):
    role: Literal["assistant"]
    content: str | None
    reasoning_content: str = Field(default=None)
    tool_calls: list[ToolCall] = Field(default=None)


class ToolChatMessage(ContractModel):
    role: Literal["tool"]
    content: str
    tool_call_id: str
    name: str = Field(default=None)


ChatMessage = Annotated[
    SystemChatMessage | UserChatMessage | AssistantChatMessage | ToolChatMessage,
    Field(discriminator="role"),
]


class ToolFunctionSpec(ContractModel):
    name: str
    description: str
    parameters: dict[str, Any]


class ToolSpec(ContractModel):
    type: Literal["function"]
    function: ToolFunctionSpec


# ---------------------------------------------------------------------------
# dream/<night>/config.json (TrainerConfig)
# ---------------------------------------------------------------------------


class LoraSettings(ContractModel):
    r: Int = 16
    alpha: Int = 32
    dropout: float = 0.05
    target_regex: list[str] = Field(default=None)


class LossSettings(ContractModel):
    topk: Int = 64
    edge_mask: Int = 4
    gamma: float = 8
    beta: float = 2
    future_window: Int = 16
    signal_top_frac: float = 0.1
    random_frac: float = 0.05
    anchor_frac: float = 0.25


class OptimSettings(ContractModel):
    lr: float = 1e-4
    warmup_frac: float = 0.03
    grad_clip: float = 1.0
    effective_batch: Int = 16
    max_seq_len: Int = 8192


class EvalSettings(ContractModel):
    pack_dir: str = "/evals"
    metrics: list[str] = Field(default=None)
    bootstrap: Int = 1000


class ExportSettings(ContractModel):
    gguf: bool = True


class TrainerConfig(ContractModel):
    schema_version: Literal[1]
    night: str
    base_model_dir: str = "/base"
    work_dir: str = "/work"
    adapters_dir: str = "/adapters"
    output_adapter_id: Id
    init_adapter_dir: str | None
    teacher_adapter_dir: str | None
    best_adapter_dir: str | None
    deadline: Timestamp
    consolidation: bool = False
    seed: Int = 1234
    lora: LoraSettings = Field(default_factory=LoraSettings)
    loss: LossSettings = Field(default_factory=LossSettings)
    optim: OptimSettings = Field(default_factory=OptimSettings)
    evals: EvalSettings = Field(default_factory=EvalSettings)
    export: ExportSettings = Field(default_factory=ExportSettings)

    @property
    def output_adapter_dir(self) -> Path:
        return Path(self.adapters_dir) / self.output_adapter_id


# ---------------------------------------------------------------------------
# dataset.jsonl (DatasetRecord)
# ---------------------------------------------------------------------------

LessonCategory = Literal["intent", "preference", "voice", "tool_use", "recovery", "grounding"]


class _RenderFields(ContractModel):
    tools: list[ToolSpec] = []
    chat_template_kwargs: dict[str, Any] = {}


class LessonRecord(_RenderFields):
    type: Literal["lesson"]
    id: str
    lesson_id: Id
    category: LessonCategory
    split: Literal["train", "heldout"]
    moment_node_id: NodeId
    student_prompt: list[ChatMessage]
    teacher_prompt: list[ChatMessage]
    completion: AssistantChatMessage


class AnchorRecord(_RenderFields):
    type: Literal["anchor"]
    id: str
    source: Literal["bundled", "user_unchanged"]
    prompt: list[ChatMessage]
    completion: AssistantChatMessage


class PersonalizationRecord(_RenderFields):
    type: Literal["personalization"]
    id: str
    lesson_id: Id | None
    kind: Literal["gold", "authored"]
    target_role: Literal["assistant", "user"]
    prompt: list[ChatMessage]
    target: str
    contrast: str


DatasetRecord = Annotated[LessonRecord | AnchorRecord | PersonalizationRecord, Field(discriminator="type")]
DATASET_RECORD = TypeAdapter(DatasetRecord)

# ---------------------------------------------------------------------------
# Trainer outputs: evals.json, metrics.json, stdout JSONL
# ---------------------------------------------------------------------------

DreamPhase = Literal[
    "generating",
    "linting",
    "exporting",
    "stopping_engines",
    "teacher",
    "training",
    "evals_likelihood",
    "converting",
    "evals_generation",
    "gating",
    "summarising",
    "restoring",
]

Measure = Literal["ppl", "accuracy", "loglik", "generation", "margin"]
EvalKind = Literal["likelihood", "generation", "personalization"]


class EvalResult(ContractModel):
    metric: str
    kind: EvalKind
    measure: Measure
    higher_is_better: bool
    candidate: float
    best: float
    delta: float
    se: float = Field(ge=0)
    regressed: bool
    improved: bool
    n: Int = Field(default=None)


class GateDecision(ContractModel):
    decision: Literal["promote", "reject"]
    reasons: list[str]
    results: list[EvalResult]


class AdapterMetrics(ContractModel):
    train_loss: float = Field(default=None)
    steps: Int = Field(default=None)
    scored_tokens: Int = Field(default=None)
    wall_s: float = Field(default=None)
    peak_mem_gb: float = Field(default=None)
    consolidation: bool = Field(default=None)
    gate: GateDecision = Field(default=None)


class TrainerEvalsFile(ContractModel):
    schema_version: Literal[1]
    likelihood: list[EvalResult]
    personalization: list[EvalResult]


class TrainerMetricsFile(AdapterMetrics):
    schema_version: Literal[1]
    adapter_dir: str
    gguf_path: str | None


class ProgressLine(ContractModel):
    type: Literal["progress"]
    phase: DreamPhase
    pct: float
    line: str = Field(default=None)


class MetricLine(ContractModel):
    type: Literal["metric"]
    name: str
    value: float
    step: Int = Field(default=None)


class EvalLine(ContractModel):
    type: Literal["eval"]
    result: EvalResult


class DoneLine(ContractModel):
    type: Literal["done"]
    adapter_dir: str
    gguf_path: str | None
    metrics: AdapterMetrics


class ErrorLine(ContractModel):
    type: Literal["error"]
    message: str
    fatal: bool = True


TrainerLine = Annotated[
    ProgressLine | MetricLine | EvalLine | DoneLine | ErrorLine,
    Field(discriminator="type"),
]
TRAINER_LINE = TypeAdapter(TrainerLine)

# ---------------------------------------------------------------------------
# Loading
# ---------------------------------------------------------------------------


class ContractError(ValueError):
    """A contract file failed validation."""


def load_config(path: str | Path) -> TrainerConfig:
    p = Path(path)
    try:
        return TrainerConfig.model_validate_json(p.read_bytes())
    except ValidationError as e:
        raise ContractError(f"{p}: invalid trainer config: {e}") from e
    except OSError as e:
        raise ContractError(f"{p}: cannot read trainer config: {e}") from e


def parse_dataset_line(line: str) -> LessonRecord | AnchorRecord | PersonalizationRecord:
    return DATASET_RECORD.validate_json(line)


def load_dataset(path: str | Path) -> list[LessonRecord | AnchorRecord | PersonalizationRecord]:
    p = Path(path)
    records: list[LessonRecord | AnchorRecord | PersonalizationRecord] = []
    seen: set[str] = set()
    try:
        fh = p.open("r", encoding="utf-8")
    except OSError as e:
        raise ContractError(f"{p}: cannot read dataset: {e}") from e
    with fh:
        for lineno, raw in enumerate(fh, start=1):
            if not raw.strip():
                continue
            try:
                rec = parse_dataset_line(raw)
            except ValidationError as e:
                raise ContractError(f"{p}:{lineno}: invalid dataset record: {e}") from e
            if rec.id in seen:
                raise ContractError(f"{p}:{lineno}: duplicate record id {rec.id!r}")
            seen.add(rec.id)
            records.append(rec)
    return records
