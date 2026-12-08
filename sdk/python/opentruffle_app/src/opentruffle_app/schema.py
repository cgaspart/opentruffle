"""JSON Schema inference from Python type hints, and a small validator for tool arguments."""

from __future__ import annotations

import inspect
import types
import typing
from collections.abc import Callable
from typing import Any, Literal, Union, get_args, get_origin

JsonSchema = dict[str, Any]

_PRIMITIVES: dict[type, str] = {str: "string", int: "integer", float: "number", bool: "boolean"}


class SchemaError(TypeError):
    """A parameter's type hint cannot be expressed as JSON Schema."""


def _is_optional(tp: Any) -> tuple[bool, Any]:
    origin = get_origin(tp)
    if origin in (Union, types.UnionType):
        args = [a for a in get_args(tp) if a is not type(None)]
        if len(args) != len(get_args(tp)):
            inner = args[0] if len(args) == 1 else Union[tuple(args)]  # noqa: UP007
            return True, inner
    return False, tp


def type_to_schema(tp: Any) -> JsonSchema:
    """Translate a type hint into a JSON Schema fragment."""
    if tp is Any or tp is inspect.Parameter.empty:
        return {}
    origin = get_origin(tp)
    if origin is typing.Annotated:
        base, *meta = get_args(tp)
        schema = type_to_schema(base)
        for m in meta:
            if isinstance(m, str):
                schema["description"] = m
            elif isinstance(m, dict):
                schema.update(m)
        return schema
    optional, inner = _is_optional(tp)
    if optional:
        return {"anyOf": [type_to_schema(inner), {"type": "null"}]}
    if origin in (Union, types.UnionType):
        return {"anyOf": [type_to_schema(a) for a in get_args(tp)]}
    if origin is Literal:
        values = list(get_args(tp))
        schema: JsonSchema = {"enum": values}
        kinds = {type(v) for v in values}
        if len(kinds) == 1 and next(iter(kinds)) in _PRIMITIVES:
            schema["type"] = _PRIMITIVES[next(iter(kinds))]
        return schema
    if tp in _PRIMITIVES:
        return {"type": _PRIMITIVES[tp]}
    if tp is type(None):
        return {"type": "null"}
    if tp in (list, tuple, set, frozenset) or origin in (list, tuple, set, frozenset):
        args = get_args(tp)
        schema = {"type": "array"}
        if origin is tuple and args and args[-1] is not Ellipsis:
            schema["prefixItems"] = [type_to_schema(a) for a in args]
            schema["minItems"] = schema["maxItems"] = len(args)
        elif args:
            schema["items"] = type_to_schema(args[0])
        if origin in (set, frozenset) or tp in (set, frozenset):
            schema["uniqueItems"] = True
        return schema
    if tp is dict or origin is dict:
        args = get_args(tp)
        schema = {"type": "object"}
        if len(args) == 2 and args[1] is not Any:
            schema["additionalProperties"] = type_to_schema(args[1])
        return schema
    if isinstance(tp, type) and typing.is_typeddict(tp):
        hints = typing.get_type_hints(tp, include_extras=True)
        required = sorted(getattr(tp, "__required_keys__", set(hints)))
        return {
            "type": "object",
            "properties": {k: type_to_schema(v) for k, v in hints.items()},
            "required": required,
            "additionalProperties": False,
        }
    raise SchemaError(f"cannot express {tp!r} as JSON Schema; pass schema= explicitly")


def function_schema(fn: Callable[..., Any], skip: set[str] | frozenset[str] = frozenset()) -> JsonSchema:
    """Input schema for a tool function from its signature (parameters in `skip` are injected, not arguments)."""
    sig = inspect.signature(fn)
    hints = typing.get_type_hints(fn, include_extras=True)
    props: dict[str, JsonSchema] = {}
    required: list[str] = []
    for name, p in sig.parameters.items():
        if name in skip or p.kind in (p.VAR_POSITIONAL, p.VAR_KEYWORD):
            continue
        schema = type_to_schema(hints.get(name, p.annotation))
        if p.default is inspect.Parameter.empty:
            required.append(name)
        elif p.default is None or isinstance(p.default, (str, int, float, bool, list, dict)):
            schema["default"] = p.default
        props[name] = schema
    out: JsonSchema = {"type": "object", "properties": props, "additionalProperties": False}
    if required:
        out["required"] = required
    return out


def _type_ok(value: Any, t: str) -> bool:
    match t:
        case "string":
            return isinstance(value, str)
        case "integer":
            return isinstance(value, int) and not isinstance(value, bool)
        case "number":
            return isinstance(value, (int, float)) and not isinstance(value, bool)
        case "boolean":
            return isinstance(value, bool)
        case "array":
            return isinstance(value, list)
        case "object":
            return isinstance(value, dict)
        case "null":
            return value is None
    return True


def validate(value: Any, schema: JsonSchema, path: str = "") -> list[str]:
    """Check `value` against the subset of JSON Schema `type_to_schema` produces. Returns error messages."""
    where = path or "arguments"
    if "anyOf" in schema:
        if any(not validate(value, s, path) for s in schema["anyOf"]):
            return []
        return [f"{where}: does not match any allowed type"]
    errors: list[str] = []
    t = schema.get("type")
    types_ = t if isinstance(t, list) else [t] if t else []
    if types_ and not any(_type_ok(value, x) for x in types_):
        return [f"{where}: expected {' or '.join(types_)}"]
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{where}: must be one of {schema['enum']}")
    if isinstance(value, dict):
        props = schema.get("properties", {})
        for name in schema.get("required", []):
            if name not in value:
                errors.append(f"{path + '.' if path else ''}{name}: required")
        extra = schema.get("additionalProperties", True)
        for k, v in value.items():
            sub = f"{path}.{k}" if path else k
            if k in props:
                errors.extend(validate(v, props[k], sub))
            elif extra is False:
                errors.append(f"{sub}: unexpected property")
            elif isinstance(extra, dict):
                errors.extend(validate(v, extra, sub))
    if isinstance(value, list):
        if "prefixItems" in schema:
            for i, (item, s) in enumerate(zip(value, schema["prefixItems"], strict=False)):
                errors.extend(validate(item, s, f"{where}[{i}]"))
            if len(value) != len(schema["prefixItems"]):
                errors.append(f"{where}: expected {len(schema['prefixItems'])} items")
        elif "items" in schema:
            for i, item in enumerate(value):
                errors.extend(validate(item, schema["items"], f"{where}[{i}]"))
    return errors
