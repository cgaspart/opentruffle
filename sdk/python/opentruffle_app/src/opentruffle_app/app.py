"""The `App` object: register tools and a background cycle, then `app.main()`."""

from __future__ import annotations

import argparse
import inspect
import json
import logging
import sys
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, TypeVar

from . import mcp
from .cycle import CycleContext, run_cycle
from .env import AppEnv, Priority, submit_text
from .schema import JsonSchema, function_schema, validate

F = TypeVar("F", bound=Callable[..., Any])

log = logging.getLogger("opentruffle_app")


class ToolError(Exception):
    """Raise from a tool to return an error result the model can read and recover from."""


class ToolContext:
    """Injected into tools that declare a `ctx: ToolContext` parameter."""

    def __init__(self, env: AppEnv) -> None:
        self.env = env

    def secret(self, name: str, default: str | None = None) -> str | None:
        return self.env.secret(name, default)

    def config(self, name: str, default: str | None = None) -> str | None:
        return self.env.config(name, default)

    @property
    def oauth_token(self) -> str | None:
        return self.env.oauth_token

    def submit_text(self, content: str, uris: list[str] | None = None, priority: Priority = "normal", **kw: Any) -> Any:
        """Push a context item to opentruffle now (A2)."""
        return submit_text(content, uris, priority, env=self.env, **kw)


@dataclass
class ToolSpec:
    name: str
    fn: Callable[..., Any]
    description: str
    input_schema: JsonSchema
    annotations: dict[str, Any]
    ctx_param: str | None
    title: str | None = None
    icon: str | None = None
    meta: dict[str, Any] = field(default_factory=dict)

    def describe(self) -> dict[str, Any]:
        d: dict[str, Any] = {"name": self.name, "description": self.description, "inputSchema": self.input_schema}
        if self.title:
            d["title"] = self.title
        if self.annotations:
            d["annotations"] = self.annotations
        if self.icon:
            d["icons"] = [{"src": self.icon}]
        if self.meta:
            d["_meta"] = self.meta
        return d


def _to_result(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and "content" in value and isinstance(value["content"], list):
        return value  # already an MCP CallToolResult
    if value is None:
        return {"content": [{"type": "text", "text": "done"}]}
    if isinstance(value, str):
        return {"content": [{"type": "text", "text": value}]}
    if isinstance(value, (dict, list, int, float, bool)):
        text = json.dumps(value, ensure_ascii=False, indent=2)
        result: dict[str, Any] = {"content": [{"type": "text", "text": text}]}
        if isinstance(value, dict):
            result["structuredContent"] = value
        return result
    return {"content": [{"type": "text", "text": str(value)}]}


class App:
    """An opentruffle app.

    >>> app = App("hello", version="0.1.0")
    >>> @app.tool(read_only=True)
    ... def greet(name: str) -> str:
    ...     "Say hello."
    ...     return f"Hello {name}"
    """

    def __init__(self, name: str, version: str = "0.0.0", instructions: str | None = None) -> None:
        self.name = name
        self.version = version
        self.instructions = instructions
        self._tools: dict[str, ToolSpec] = {}
        self._cycle: Callable[[CycleContext], Any] | None = None

    # --- registration ----------------------------------------------------------------------

    def tool(
        self,
        fn: F | None = None,
        *,
        name: str | None = None,
        description: str | None = None,
        schema: JsonSchema | None = None,
        read_only: bool | None = None,
        destructive: bool | None = None,
        idempotent: bool | None = None,
        open_world: bool | None = None,
        payment: bool | None = None,
        title: str | None = None,
        icon: str | None = None,
    ) -> Any:
        """Register a foreground tool. The input schema comes from the type hints unless `schema` is given.

        `read_only=True` marks a tool that changes nothing: opentruffle runs those without asking.
        Anything else is a write and follows the connection's permission (spec §4.3).
        """

        def register(f: F) -> F:
            tool_name = name or f.__name__
            if tool_name in self._tools:
                raise ValueError(f"tool {tool_name!r} is already registered")
            params = inspect.signature(f).parameters
            ctx_param = next(
                (p.name for p in params.values() if p.annotation in (ToolContext, "ToolContext") or p.name == "ctx"),
                None,
            )
            skip = {ctx_param} if ctx_param else set()
            annotations: dict[str, Any] = {}
            for key, value in (
                ("readOnlyHint", read_only),
                ("destructiveHint", destructive),
                ("idempotentHint", idempotent),
                ("openWorldHint", open_world),
            ):
                if value is not None:
                    annotations[key] = value
            if title:
                annotations["title"] = title
            meta = {"dev.opentruffle/payment": True} if payment else {}
            doc = inspect.getdoc(f) or ""
            self._tools[tool_name] = ToolSpec(
                name=tool_name,
                fn=f,
                description=description or doc or tool_name,
                input_schema=schema or function_schema(f, skip),
                annotations=annotations,
                ctx_param=ctx_param,
                title=title,
                icon=icon,
                meta=meta,
            )
            return f

        return register(fn) if fn is not None else register

    def cycle(self, fn: Callable[[CycleContext], Any]) -> Callable[[CycleContext], Any]:
        """Register the background cycle (one per app)."""
        if self._cycle is not None:
            raise ValueError("a cycle is already registered")
        self._cycle = fn
        return fn

    @property
    def tools(self) -> list[ToolSpec]:
        return list(self._tools.values())

    # --- execution ---------------------------------------------------------------------------

    def call(self, name: str, arguments: dict[str, Any], env: AppEnv | None = None) -> dict[str, Any]:
        """Run a tool and return an MCP CallToolResult (errors become `isError` results)."""
        spec = self._tools.get(name)
        if spec is None:
            raise mcp.RpcError(mcp.INVALID_PARAMS, f"unknown tool: {name}")
        errors = validate(arguments, spec.input_schema)
        if errors:
            return {"content": [{"type": "text", "text": "invalid arguments: " + "; ".join(errors)}], "isError": True}
        kwargs = dict(arguments)
        if spec.ctx_param:
            kwargs[spec.ctx_param] = ToolContext(env or AppEnv.from_environ())
        try:
            return _to_result(spec.fn(**kwargs))
        except ToolError as err:
            return {"content": [{"type": "text", "text": str(err)}], "isError": True}
        except Exception as err:
            log.exception("tool %s failed", name)
            return {"content": [{"type": "text", "text": f"{type(err).__name__}: {err}"}], "isError": True}

    def dispatcher(self, env: AppEnv | None = None) -> mcp.McpDispatcher:
        e = env or AppEnv.from_environ()
        return mcp.McpDispatcher(
            self.name,
            self.version,
            list_tools=lambda: [t.describe() for t in self._tools.values()],
            call_tool=lambda n, a: self.call(n, a, e),
            instructions=self.instructions,
        )

    def serve(self, env: AppEnv | None = None, ready: Callable[[mcp.McpHttpServer], None] | None = None) -> None:
        """Run the foreground MCP server (OT_MCP_HOST/PORT/PATH; bearer OT_APP_TOKEN when set)."""
        e = env or AppEnv.from_environ()
        mcp.serve(self.dispatcher(e), e.mcp_host, e.mcp_port, e.mcp_path, token=e.app_token or None, ready=ready)

    def run_cycle(self, env: AppEnv | None = None) -> int:
        if self._cycle is None:
            print(f"{self.name} has no background cycle", file=sys.stderr)
            return 2
        return run_cycle(self._cycle, env)

    def main(self, argv: list[str] | None = None) -> None:
        """CLI: `python -m yourapp serve` (default) | `cycle` | `tools`."""
        parser = argparse.ArgumentParser(prog=self.name, description=f"{self.name} {self.version} (opentruffle app)")
        parser.add_argument("command", nargs="?", default="serve", choices=["serve", "cycle", "tools"])
        parser.add_argument("--log-level", default="INFO")
        args = parser.parse_args(argv)
        logging.basicConfig(
            level=args.log_level.upper(), stream=sys.stderr, format="%(levelname)s %(name)s: %(message)s"
        )
        if args.command == "serve":
            self.serve()
        elif args.command == "cycle":
            sys.exit(self.run_cycle())
        else:
            print(json.dumps([t.describe() for t in self._tools.values()], indent=2))
