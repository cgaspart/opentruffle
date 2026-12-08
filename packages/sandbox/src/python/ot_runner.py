"""Entry point of the opentruffle sandbox (spec section 4.10).

Protocol (newline-delimited JSON):
  core -> runner (stdin):   one ``start`` message, then ``response`` messages to the runner's requests
  runner -> core (stdout):  ``request`` / ``progress`` / ``log`` messages and one final ``result``

The tool's own output (``print``, tracebacks) goes to stderr: the original stdout is kept on a
private descriptor for the protocol and file descriptor 1 is pointed at stderr before the tool is
imported, so nothing the tool writes can be mistaken for a protocol message.

Modes:
  run    import ``--tool`` (default /tool/tool.py) and call ``run(args, ot)``
  check  compile the ``code`` in the start message and verify it defines ``run(args, ot)``
"""

from __future__ import annotations

import ast
import asyncio
import base64
import importlib.util
import inspect
import json
import os
import signal
import sys
import traceback
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import ot  # noqa: E402  (after the sys.path fix above)

MAX_TRACEBACK = 8000


def _default(value: Any) -> Any:
    if isinstance(value, ot.ToolResult):
        return {"content": value.content, "data": value.data}
    if isinstance(value, (set, frozenset, tuple)):
        return list(value)
    if isinstance(value, (bytes, bytearray)):
        return base64.b64encode(bytes(value)).decode("ascii")
    if hasattr(value, "isoformat"):
        return value.isoformat()
    return str(value)


def _error(exc: BaseException) -> dict[str, Any]:
    err: dict[str, Any] = {
        "type": type(exc).__name__,
        "message": str(exc),
        "traceback": "".join(traceback.format_exception(exc))[-MAX_TRACEBACK:],
    }
    if isinstance(exc, ot.ApprovalRequired):
        err.update({"approval_id": exc.approval_id, "tool": exc.tool, "reason": exc.reason})
    elif isinstance(exc, ot.ToolError):
        err.update({"tool": exc.tool})
    return err


def check_source(code: str) -> dict[str, Any]:
    """Compile without executing; the module must define ``run`` taking (args, ot)."""
    try:
        tree = ast.parse(code, filename="tool.py")
        compile(tree, "tool.py", "exec")
    except SyntaxError as exc:
        return {"ok": False, "error": f"SyntaxError: {exc.msg} (line {exc.lineno}, column {exc.offset})"}
    except ValueError as exc:  # e.g. null bytes
        return {"ok": False, "error": f"invalid source: {exc}"}
    run_def = None
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "run":
            run_def = node
    if run_def is None:
        return {"ok": False, "error": "tool.py must define a top-level function run(args, ot)"}
    a = run_def.args
    positional = len(a.posonlyargs) + len(a.args)
    if positional < 2 and a.vararg is None:
        return {"ok": False, "error": "run must accept two arguments: run(args, ot)"}
    return {"ok": True}


def load_tool(path: str) -> Any:
    spec = importlib.util.spec_from_file_location("tool", path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules["tool"] = module
    spec.loader.exec_module(module)
    fn = getattr(module, "run", None)
    if not callable(fn):
        raise TypeError("tool.py does not define run(args, ot)")
    return fn


def call_run(fn: Any, args: Any) -> Any:
    result = fn(args, ot)
    if inspect.isawaitable(result):

        async def _await() -> Any:
            return await result

        result = asyncio.run(_await())
    return result


def _on_alarm(_signum: int, _frame: Any) -> None:
    raise TimeoutError("the tool ran out of time")


def main(argv: list[str]) -> int:
    tool_path = "/tool/tool.py"
    if "--tool" in argv:
        i = argv.index("--tool")
        if i + 1 < len(argv):
            tool_path = argv[i + 1]

    # Keep the real stdout for the protocol; everything else that writes to fd 1 lands on stderr.
    proto = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)
    sys.stdout = os.fdopen(1, "w", encoding="utf-8", buffering=1, closefd=False)
    stdin = sys.stdin.buffer

    def finish(payload: dict[str, Any]) -> int:
        try:
            line = ot._encode({"type": "result", **payload}, default=_default)
        except (TypeError, ValueError, RecursionError) as exc:
            err = _error(exc)
            err["message"] = f"the tool's result cannot be sent: {err['message']}"
            line = ot._encode({"type": "result", "ok": False, "error": err}, default=str)
        proto.write(line + "\n")
        proto.flush()
        return 0

    raw = stdin.readline()
    if not raw:
        return 2
    try:
        start = json.loads(raw)
    except ValueError:
        return 2
    if start.get("type") != "start":
        return 2

    mode = start.get("mode", "run")
    if mode == "check":
        return finish({"ok": True, "value": check_source(str(start.get("code", "")))})

    deadline = int(start.get("deadline_s") or 0)
    if deadline > 0 and hasattr(signal, "SIGALRM"):
        signal.signal(signal.SIGALRM, _on_alarm)
        signal.alarm(deadline)

    ot._bind(stdin, proto, dict(start.get("context") or {}))
    try:
        fn = load_tool(tool_path)
        value = call_run(fn, start.get("args") or {})
    except BaseException as exc:  # noqa: BLE001  (report everything, including SystemExit)
        if isinstance(exc, KeyboardInterrupt):
            raise
        traceback.print_exception(exc)
        return finish({"ok": False, "error": _error(exc)})
    finally:
        if deadline > 0 and hasattr(signal, "SIGALRM"):
            signal.alarm(0)
    return finish({"ok": True, "value": value})


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
