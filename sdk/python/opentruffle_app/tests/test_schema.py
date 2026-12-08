from typing import Annotated, Any, Literal, TypedDict

import pytest

from opentruffle_app import SchemaError, function_schema, type_to_schema, validate


def test_primitives_and_containers():
    assert type_to_schema(str) == {"type": "string"}
    assert type_to_schema(int) == {"type": "integer"}
    assert type_to_schema(float) == {"type": "number"}
    assert type_to_schema(bool) == {"type": "boolean"}
    assert type_to_schema(list[str]) == {"type": "array", "items": {"type": "string"}}
    assert type_to_schema(dict[str, int]) == {"type": "object", "additionalProperties": {"type": "integer"}}
    assert type_to_schema(set[int]) == {"type": "array", "items": {"type": "integer"}, "uniqueItems": True}
    assert type_to_schema(tuple[int, str])["prefixItems"] == [{"type": "integer"}, {"type": "string"}]
    assert type_to_schema(Any) == {}


def test_optional_literal_annotated():
    assert type_to_schema(str | None) == {"anyOf": [{"type": "string"}, {"type": "null"}]}
    assert type_to_schema(Literal["us", "eu"]) == {"enum": ["us", "eu"], "type": "string"}
    assert type_to_schema(Annotated[int, "how many"]) == {"type": "integer", "description": "how many"}
    assert type_to_schema(Annotated[int, {"minimum": 1}]) == {"type": "integer", "minimum": 1}


def test_typeddict():
    class Point(TypedDict):
        x: int
        y: int

    s = type_to_schema(Point)
    assert s["required"] == ["x", "y"] and s["additionalProperties"] is False


def test_function_schema_defaults_and_skip():
    def f(ctx: object, query: str, limit: int = 10, tags: list[str] | None = None) -> str:
        return ""

    s = function_schema(f, {"ctx"})
    assert s["required"] == ["query"]
    assert s["properties"]["limit"] == {"type": "integer", "default": 10}
    assert "ctx" not in s["properties"]
    assert s["additionalProperties"] is False


def test_unsupported_type():
    class Thing:
        pass

    with pytest.raises(SchemaError):
        type_to_schema(Thing)


def test_validate():
    def f(name: str, count: int = 1, mode: Literal["a", "b"] = "a", nums: list[int] | None = None) -> None: ...

    s = function_schema(f)
    assert validate({"name": "x"}, s) == []
    assert validate({"name": "x", "count": 2, "mode": "b", "nums": [1, 2]}, s) == []
    assert validate({}, s) == ["name: required"]
    assert validate({"name": 1}, s) == ["name: expected string"]
    assert validate({"name": "x", "count": True}, s) == ["count: expected integer"]
    assert validate({"name": "x", "mode": "c"}, s) == ["mode: must be one of ['a', 'b']"]
    assert validate({"name": "x", "nums": [1, "2"]}, s) == ["nums: does not match any allowed type"]
    assert validate({"name": "x", "zzz": 1}, s) == ["zzz: unexpected property"]


def test_validate_constraints_and_strict_enum():
    # Numeric bounds
    num_s = {"type": "number", "minimum": 0, "maximum": 10}
    assert validate(0, num_s) == []
    assert validate(10, num_s) == []
    assert validate(-1, num_s) == ["arguments: must be >= 0"]
    assert validate(11, num_s) == ["arguments: must be <= 10"]
    assert validate(float("nan"), num_s) == ["arguments: expected number"]
    exc_s = {"type": "integer", "exclusiveMinimum": 0, "exclusiveMaximum": 5}
    assert validate(0, exc_s) == ["arguments: must be > 0"]
    assert validate(5, exc_s) == ["arguments: must be < 5"]

    # String constraints
    str_s = {"type": "string", "minLength": 2, "maxLength": 5, "pattern": "^[a-z]+$"}
    assert validate("abc", str_s) == []
    assert validate("a", str_s) == ["arguments: length must be >= 2"]
    assert validate("abcdef", str_s) == ["arguments: length must be <= 5"]
    assert validate("AB1", str_s) == ["arguments: does not match pattern '^[a-z]+$'"]

    # Array constraints & strict bool vs int uniqueness
    arr_s = {"type": "array", "minItems": 1, "maxItems": 3, "uniqueItems": True}
    assert validate([], arr_s) == ["arguments: must have at least 1 items"]
    assert validate([1, 2, 3, 4], arr_s) == ["arguments: must have at most 3 items"]
    assert validate([1, 1], arr_s) == ["arguments: items must be unique"]
    assert validate([True, 1], arr_s) == []

    # Type-strict enum: True must NOT match 1, False must NOT match 0.
    enum_s = {"enum": [0, 1]}
    assert validate(1, enum_s) == []
    assert validate(True, enum_s) == ["arguments: must be one of [0, 1]"]
    assert validate(False, enum_s) == ["arguments: must be one of [0, 1]"]
