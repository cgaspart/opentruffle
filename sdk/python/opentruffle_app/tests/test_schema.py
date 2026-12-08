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
