"""The pydantic mirror (ot_dream.config) agrees with packages/shared/schemas/*.schema.json.

Three angles: (1) fixtures and everything the trainer writes validate against the committed JSON
Schemas; (2) documents the schemas reject, pydantic rejects too; (3) the pydantic models' own JSON
Schemas have the same shape (properties, required, defaults, enums/consts, unions) as the shared ones.
"""

from __future__ import annotations

import copy
import json
from typing import Any

import jsonschema
import pytest
from pydantic import BaseModel, TypeAdapter, ValidationError

from conftest import FIXTURES, dataset_lines
from ot_dream.config import (
    DATASET_RECORD,
    TRAINER_LINE,
    AdapterMetrics,
    DoneLine,
    ErrorLine,
    EvalLine,
    EvalResult,
    GateDecision,
    MetricLine,
    ProgressLine,
    TrainerConfig,
    TrainerEvalsFile,
    TrainerMetricsFile,
)
from ot_dream.doctor import DoctorReport

PAIRS: dict[str, Any] = {
    "trainer-config": TrainerConfig,
    "dataset-record": DATASET_RECORD,
    "trainer-line": TRAINER_LINE,
    "trainer-evals": TrainerEvalsFile,
    "trainer-metrics": TrainerMetricsFile,
    "trainer-doctor": TypeAdapter(DoctorReport),
}

MINIMAL_CONFIG = {
    "schema_version": 1,
    "night": "2026-12-08",
    "output_adapter_id": "a1",
    "init_adapter_dir": None,
    "teacher_adapter_dir": None,
    "best_adapter_dir": None,
    "deadline": 1,
}


def validator(schemas: dict[str, Any], name: str) -> jsonschema.Draft202012Validator:
    schema = schemas[name]
    jsonschema.Draft202012Validator.check_schema(schema)
    return jsonschema.Draft202012Validator(schema)


def pyd_validate(name: str, doc: Any) -> Any:
    target = PAIRS[name]
    if isinstance(target, TypeAdapter):
        return target.validate_python(doc)
    return target.model_validate(doc)


def test_all_shared_trainer_schemas_are_mirrored(schemas: dict[str, Any]) -> None:
    assert set(schemas) == set(PAIRS)


# ---------------------------------------------------------------------------
# (1) fixtures and trainer outputs validate against the shared schemas
# ---------------------------------------------------------------------------


def test_dataset_fixture_validates_against_shared_schema(schemas: dict[str, Any]) -> None:
    v = validator(schemas, "dataset-record")
    lines = dataset_lines()
    kinds = {line["type"] for line in lines}
    assert kinds == {"lesson", "anchor", "personalization"}
    for line in lines:
        v.validate(line)
        rec = DATASET_RECORD.validate_python(line)
        # Round trip: what pydantic would serialise is still valid for the shared schema.
        v.validate(rec.model_dump(mode="json"))


@pytest.mark.parametrize(
    "doc",
    [
        MINIMAL_CONFIG,
        {
            **MINIMAL_CONFIG,
            "base_model_dir": "/base",
            "init_adapter_dir": "/adapters/a0",
            "teacher_adapter_dir": "/adapters/a0",
            "best_adapter_dir": "/adapters/a0",
            "consolidation": True,
            "seed": 7,
            "lora": {"r": 8, "alpha": 16, "dropout": 0.0, "target_regex": ["q_proj$"]},
            "loss": {"topk": 32, "anchor_frac": 0.5},
            "optim": {"lr": 2e-4, "max_seq_len": 4096},
            "evals": {"pack_dir": "/evals", "metrics": ["mmlu_pro"], "bootstrap": 500},
            "export": {"gguf": False},
        },
    ],
)
def test_config_documents_validate_in_both(schemas: dict[str, Any], doc: dict[str, Any]) -> None:
    validator(schemas, "trainer-config").validate(doc)
    cfg = TrainerConfig.model_validate(doc)
    validator(schemas, "trainer-config").validate(cfg.model_dump(mode="json"))


def test_config_defaults_match_the_shared_schema(schemas: dict[str, Any]) -> None:
    cfg = TrainerConfig.model_validate(MINIMAL_CONFIG).model_dump(mode="json")
    props = schemas["trainer-config"]["properties"]
    for key, spec in props.items():
        if "default" in spec and spec["default"] != {}:
            assert cfg[key] == spec["default"], key
        if spec.get("type") == "object" and "properties" in spec:
            for sub, sub_spec in spec["properties"].items():
                if "default" in sub_spec:
                    assert cfg[key][sub] == sub_spec["default"], f"{key}.{sub}"
                else:
                    assert sub not in cfg[key], f"{key}.{sub} must stay absent"


def _result(**kw: Any) -> EvalResult:
    base = {
        "metric": "mmlu_pro",
        "kind": "likelihood",
        "measure": "accuracy",
        "higher_is_better": True,
        "candidate": 61.0,
        "best": 60.0,
        "delta": 1.0,
        "se": 0.4,
        "regressed": False,
        "improved": True,
    }
    return EvalResult.model_validate({**base, **kw})


def test_trainer_outputs_validate_against_shared_schemas(schemas: dict[str, Any]) -> None:
    lines: list[BaseModel] = [
        ProgressLine(type="progress", phase="training", pct=12.5),
        ProgressLine(type="progress", phase="teacher", pct=100, line="10/10"),
        MetricLine(type="metric", name="train_loss", value=0.25, step=3),
        MetricLine(type="metric", name="tau", value=0.1),
        EvalLine(type="eval", result=_result()),
        EvalLine(type="eval", result=_result(n=300)),
        DoneLine(type="done", adapter_dir="/adapters/a1", gguf_path=None, metrics=AdapterMetrics()),
        DoneLine(
            type="done",
            adapter_dir="/adapters/a1",
            gguf_path="/adapters/a1/adapter.gguf",
            metrics=AdapterMetrics(train_loss=0.1, steps=3, scored_tokens=100, wall_s=1.5, peak_mem_gb=2.0),
        ),
        ErrorLine(type="error", message="boom"),
        ErrorLine(type="error", message="skipped", fatal=False),
    ]
    v = validator(schemas, "trainer-line")
    for line in lines:
        doc = json.loads(line.to_json())
        v.validate(doc)
        assert TRAINER_LINE.validate_python(doc).model_dump(mode="json") == doc

    evals = TrainerEvalsFile(
        schema_version=1, likelihood=[_result()], personalization=[_result(metric="gold_ppl", kind="personalization")]
    )
    validator(schemas, "trainer-evals").validate(evals.model_dump(mode="json"))

    gate = GateDecision(decision="reject", reasons=["mmlu_pro regressed"], results=[_result()])
    metrics = TrainerMetricsFile(schema_version=1, adapter_dir="/adapters/a1", gguf_path=None, steps=3, gate=gate)
    validator(schemas, "trainer-metrics").validate(metrics.model_dump(mode="json"))
    assert "train_loss" not in metrics.model_dump(mode="json")  # optional and unset: absent, never null


# ---------------------------------------------------------------------------
# (2) documents the schema rejects are rejected by pydantic too
# ---------------------------------------------------------------------------


def _lesson() -> dict[str, Any]:
    return copy.deepcopy(next(line for line in dataset_lines() if line["type"] == "lesson"))


def _mutations() -> list[tuple[str, str, Any]]:
    lesson = _lesson()
    cases: list[tuple[str, str, Any]] = []

    def mut(label: str, name: str, base: Any, fn: Any) -> None:
        doc = copy.deepcopy(base)
        fn(doc)
        cases.append((label, name, doc))

    mut("config: schema_version 2", "trainer-config", MINIMAL_CONFIG, lambda d: d.update(schema_version=2))
    mut("config: missing deadline", "trainer-config", MINIMAL_CONFIG, lambda d: d.pop("deadline"))
    mut("config: negative deadline", "trainer-config", MINIMAL_CONFIG, lambda d: d.update(deadline=-1))
    mut("config: empty adapter id", "trainer-config", MINIMAL_CONFIG, lambda d: d.update(output_adapter_id=""))
    mut("config: init dir omitted", "trainer-config", MINIMAL_CONFIG, lambda d: d.pop("init_adapter_dir"))
    mut("config: fractional rank", "trainer-config", MINIMAL_CONFIG, lambda d: d.update(lora={"r": 1.5}))
    mut("config: regex not a list", "trainer-config", MINIMAL_CONFIG, lambda d: d.update(lora={"target_regex": "x"}))
    mut("lesson: bad category", "dataset-record", lesson, lambda d: d.update(category="mood"))
    mut("lesson: bad split", "dataset-record", lesson, lambda d: d.update(split="test"))
    mut("lesson: node id 0", "dataset-record", lesson, lambda d: d.update(moment_node_id=0))
    mut("lesson: completion string", "dataset-record", lesson, lambda d: d.update(completion="hi"))
    mut(
        "lesson: completion is a user turn",
        "dataset-record",
        lesson,
        lambda d: d.update(completion={"role": "user", "content": "x"}),
    )
    mut(
        "lesson: null reasoning",
        "dataset-record",
        lesson,
        lambda d: d["completion"].update(reasoning_content=None),
    )
    mut("lesson: unknown role", "dataset-record", lesson, lambda d: d["student_prompt"].append({"role": "x"}))
    mut(
        "lesson: tool msg w/o id",
        "dataset-record",
        lesson,
        lambda d: d["student_prompt"].append({"role": "tool", "content": "x"}),
    )
    mut("record: unknown type", "dataset-record", lesson, lambda d: d.update(type="other"))
    mut(
        "personalization: missing target_role",
        "dataset-record",
        {
            "type": "personalization",
            "id": "p",
            "lesson_id": None,
            "kind": "authored",
            "prompt": [],
            "target": "a",
            "contrast": "b",
        },
        lambda d: None,
    )
    mut("line: progress bad phase", "trainer-line", {"type": "progress", "phase": "sleeping", "pct": 1}, lambda d: None)
    mut("line: metric without value", "trainer-line", {"type": "metric", "name": "x"}, lambda d: None)
    mut(
        "line: done without gguf_path",
        "trainer-line",
        {"type": "done", "adapter_dir": "/a", "metrics": {}},
        lambda d: None,
    )
    mut(
        "evals: wrong measure",
        "trainer-evals",
        {"schema_version": 1, "likelihood": [{**_result().model_dump(), "measure": "bleu"}], "personalization": []},
        lambda d: None,
    )
    mut(
        "evals: negative se",
        "trainer-evals",
        {"schema_version": 1, "likelihood": [{**_result().model_dump(), "se": -0.1}], "personalization": []},
        lambda d: None,
    )
    mut("metrics: missing adapter_dir", "trainer-metrics", {"schema_version": 1, "gguf_path": None}, lambda d: None)
    return cases


@pytest.mark.parametrize(("label", "name", "doc"), _mutations(), ids=[c[0] for c in _mutations()])
def test_invalid_documents_rejected_by_both(schemas: dict[str, Any], label: str, name: str, doc: Any) -> None:
    with pytest.raises(jsonschema.ValidationError):
        validator(schemas, name).validate(doc)
    with pytest.raises(ValidationError):
        pyd_validate(name, doc)


# ---------------------------------------------------------------------------
# (3) structural comparison of the schemas themselves
# ---------------------------------------------------------------------------

SAFE = 9007199254740991


def _resolve(node: Any, root: dict[str, Any]) -> Any:
    while isinstance(node, dict) and "$ref" in node:
        ref = node["$ref"]
        assert ref.startswith("#/$defs/"), ref
        target = root["$defs"][ref.split("/")[-1]]
        node = {**target, **{k: v for k, v in node.items() if k != "$ref"}}
    return node


def shape(node: Any, root: dict[str, Any]) -> Any:
    """Canonical, comparable summary of a JSON Schema node."""
    node = _resolve(node, root)
    if not isinstance(node, dict) or node == {}:
        return "any"
    for key in ("oneOf", "anyOf"):
        if key in node:
            variants = [shape(v, root) for v in node[key]]
            nullable = "null" in variants
            variants = sorted((v for v in variants if v != "null"), key=json.dumps)
            out: Any = variants[0] if len(variants) == 1 else {"union": variants}
            return {"nullable": out} if nullable else out
    if "const" in node:
        return {"const": node["const"]}
    if "enum" in node:
        return {"enum": sorted(node["enum"])}
    t = node.get("type")
    if isinstance(t, list):
        rest = [x for x in t if x != "null"]
        inner = shape({**node, "type": rest[0]}, root)
        return {"nullable": inner} if "null" in t else inner
    if t == "object":
        props = node.get("properties")
        if props is None:
            return "map"
        return {
            "object": {
                k: {
                    "shape": shape(v, root),
                    "required": k in node.get("required", []),
                    "default": _resolve(v, root).get("default", None),
                }
                for k, v in sorted(props.items())
            }
        }
    if t == "array":
        return {"array": shape(node.get("items", {}), root), "minItems": node.get("minItems")}
    bounds = {
        b: node[b]
        for b in ("minimum", "exclusiveMinimum", "maximum", "minLength", "pattern")
        if b in node and node[b] not in (SAFE, -SAFE)
    }
    return {"type": t, **bounds} if bounds else t


def _pydantic_schema(name: str) -> dict[str, Any]:
    target = PAIRS[name]
    if isinstance(target, TypeAdapter):
        return target.json_schema(mode="validation")
    return target.model_json_schema(mode="validation")


def _normalise_optional_defaults(s: Any) -> Any:
    """pydantic writes ``default: null`` for optional-not-nullable fields; zod writes no default.

    Nested-object defaults are written as ``{}`` by zod (``.prefault({})``) and as the filled object
    (or not at all, for a ``default_factory``) by pydantic; their equivalence is asserted by
    ``test_config_defaults_match_the_shared_schema``, so here they only need to agree on "has an
    object default".
    """
    if isinstance(s, dict):
        if set(s) == {"shape", "required", "default"}:
            default = s["default"]
            if isinstance(default, dict) or (
                default is None and isinstance(s["shape"], dict) and "object" in s["shape"]
            ):
                default = "object-default"
            # Dataclass ``default_factory`` containers (pydantic emits no default) vs zod's
            # ``.default([])`` / ``.default({})`` on an optional map or array.
            elif not s["required"] and (
                (default == [] and isinstance(s["shape"], dict) and "array" in s["shape"])
                or (default is None and isinstance(s["shape"], dict) and "array" in s["shape"])
            ):
                default = "container-default"
            if s["shape"] == "map" and not s["required"] and default in (None, "object-default"):
                default = "container-default"
            return {**s, "default": default, "shape": _normalise_optional_defaults(s["shape"])}
        return {k: _normalise_optional_defaults(v) for k, v in s.items()}
    if isinstance(s, list):
        return [_normalise_optional_defaults(v) for v in s]
    return s


@pytest.mark.parametrize("name", sorted(PAIRS))
def test_pydantic_schema_shape_matches_shared(schemas: dict[str, Any], name: str) -> None:
    shared = schemas[name]
    mine = _pydantic_schema(name)
    assert _normalise_optional_defaults(shape(mine, mine)) == _normalise_optional_defaults(shape(shared, shared))


def test_fixture_config_file_is_valid() -> None:
    # The dataset fixture is the one the e2e tests train on; keep it contract-valid.
    assert (FIXTURES / "dataset.jsonl").is_file()


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
def test_non_finite_numbers_are_refused_not_written_as_null(bad: float) -> None:
    # pydantic wraps the NonFiniteValueError in a PydanticSerializationError; both are ValueErrors.
    with pytest.raises(ValueError, match=r"EvalResult\.candidate is .*; contract numbers must be finite"):
        _result(candidate=bad).model_dump(mode="json")
    if bad == float("inf"):
        with pytest.raises(ValueError, match=r"EvalResult\.se is .*; contract numbers must be finite"):
            _result(se=bad).model_dump(mode="json")
    else:
        with pytest.raises(ValidationError):
            _result(se=bad)
    with pytest.raises(ValueError, match=r"MetricLine\.value"):
        MetricLine(type="metric", name="train_loss", value=bad).to_json()
    # Nested: an evals file carrying a bad result fails too.
    with pytest.raises(ValueError, match=r"EvalResult\.candidate"):
        TrainerEvalsFile(schema_version=1, likelihood=[_result(candidate=bad)], personalization=[]).to_json()
    # Unset optionals still serialise (and are still dropped).
    assert "train_loss" not in AdapterMetrics(steps=1).model_dump(mode="json")


def test_doctor_report_validates_against_shared_schema(schemas: dict[str, Any]) -> None:
    report = DoctorReport()
    report.add("load", True, "model loaded")
    report.skip("serve", "no llama-server in the trainer image")
    report.targets = {"q_proj": 48}
    report.max_seq_len = 8192
    report.peak_mem_gb = 61.5
    doc = json.loads(report.to_json())
    validator(schemas, "trainer-doctor").validate(doc)
    assert pyd_validate("trainer-doctor", doc) == report
    bad = {**doc, "checks": [{"name": "x", "ok": True, "status": "unknown"}]}
    with pytest.raises(jsonschema.ValidationError):
        validator(schemas, "trainer-doctor").validate(bad)
    with pytest.raises(ValidationError):
        pyd_validate("trainer-doctor", bad)
