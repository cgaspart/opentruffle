"""The ``ot`` helper for opentruffle self-authored tools (spec section 4.10).

A tool is a file ``tool.py`` defining ``def run(args, ot): ...``. The runner passes this module
as ``ot``; ``import ot`` inside the tool gives the same object. Every call goes over the RPC
bridge to opentruffle core, which applies the permission gate to ``call_tool`` exactly as it
does for the agent. Tools never receive credentials: they compose the tools that already exist.

    def run(args, ot):
        prs = ot.call_tool("github.me.list_pull_requests", {"assignee": "@me"}).json()
        if not prs:
            return {"wake": False}
        ot.notify("Pull requests waiting", f"{len(prs)} assigned to you")
        return {"wake": True, "context": f"{len(prs)} PRs"}
"""

from __future__ import annotations

import base64
import json
import os
import sys
import threading
from typing import Any, BinaryIO, TextIO

__all__ = [
    "ApprovalRequired",
    "OtError",
    "RpcError",
    "ToolError",
    "ToolResult",
    "attach",
    "attach_file",
    "call_tool",
    "context",
    "get_attachment",
    "kv",
    "log",
    "notify",
    "progress",
    "submit_context",
    "workspace",
]

#: Information about the current invocation: tool name, trigger, run and thread ids.
context: dict[str, Any] = {}


class OtError(Exception):
    """Base class for errors raised by the ot helper."""


class RpcError(OtError):
    """The bridge refused or failed a request (bad arguments, limits, core unavailable)."""

    def __init__(self, message: str, code: str = "rpc_error") -> None:
        super().__init__(message)
        self.code = code


class ToolError(OtError):
    """A tool called through ``call_tool`` returned an error (including permission denials)."""

    def __init__(self, tool: str, content: str, data: Any = None) -> None:
        super().__init__(f"{tool}: {content}")
        self.tool = tool
        self.content = content
        self.data = data


class ApprovalRequired(OtError):
    """The permission gate parked the call on an approval; it runs once the user approves."""

    def __init__(self, tool: str, approval_id: str, reason: str | None = None) -> None:
        super().__init__(f"{tool} needs the user's approval ({reason or 'approval required'})")
        self.tool = tool
        self.approval_id = approval_id
        self.reason = reason


class ToolResult:
    """What a tool returned: ``content`` (text for a model) and optional structured ``data``."""

    __slots__ = ("content", "data", "citations")

    def __init__(self, content: str, data: Any = None, citations: list[Any] | None = None) -> None:
        self.content = content
        self.data = data
        self.citations = citations or []

    def json(self) -> Any:
        """The structured data, or the content parsed as JSON (the content itself if it is not JSON)."""
        if self.data is not None:
            return self.data
        try:
            return json.loads(self.content)
        except ValueError:
            return self.content

    def __str__(self) -> str:
        return self.content

    def __repr__(self) -> str:
        return f"ToolResult(content={self.content!r}, data={self.data!r})"


def _encode(message: dict[str, Any], default: Any = None) -> str:
    """One protocol line: strict JSON (no NaN or Infinity), ASCII-only.

    Raises ``ValueError`` for values JSON cannot represent and ``TypeError`` for unserialisable ones.
    """
    try:
        return json.dumps(message, ensure_ascii=True, allow_nan=False, default=default, separators=(",", ":"))
    except ValueError as exc:
        if "Out of range float" in str(exc):
            raise ValueError("NaN and Infinity cannot be sent to opentruffle (JSON has no such numbers)") from None
        raise


class _Channel:
    """Newline-delimited JSON requests to core; one request in flight at a time."""

    def __init__(self, rfile: BinaryIO, wfile: TextIO) -> None:
        self._r = rfile
        self._w = wfile
        self._lock = threading.RLock()
        self._next = 1

    def send(self, message: dict[str, Any]) -> None:
        # Strict JSON: NaN/Infinity are refused here (core could not parse them), and non-ASCII
        # text (including lone surrogates) is escaped so the line always encodes.
        line = _encode(message, default=str)
        with self._lock:
            self._w.write(line + "\n")
            self._w.flush()

    def request(self, method: str, params: dict[str, Any]) -> Any:
        with self._lock:
            rid = self._next
            self._next += 1
            try:
                self.send({"type": "request", "id": rid, "method": method, "params": params})
            except ValueError as exc:
                raise RpcError(f"{method}: {exc}", "invalid_params") from None
            while True:
                raw = self._r.readline()
                if not raw:
                    raise RpcError("the connection to opentruffle closed", "closed")
                try:
                    msg = json.loads(raw)
                except ValueError:
                    continue
                if msg.get("type") == "response" and msg.get("id") == rid:
                    break
        if not msg.get("ok"):
            err = msg.get("error") or {}
            raise RpcError(str(err.get("message", "request failed")), str(err.get("code", "rpc_error")))
        return msg.get("result")


_channel: _Channel | None = None


def _bind(rfile: BinaryIO, wfile: TextIO, ctx: dict[str, Any]) -> _Channel:
    """Called once by the runner: connect the helper to the bridge."""
    global _channel
    _channel = _Channel(rfile, wfile)
    context.clear()
    context.update(ctx)
    return _channel


def _rpc(method: str, params: dict[str, Any]) -> Any:
    if _channel is None:
        raise RpcError("ot is only available inside an opentruffle sandbox run", "unbound")
    return _channel.request(method, params)


def call_tool(name: str, args: dict[str, Any] | None = None) -> ToolResult:
    """Call a built-in tool or an app tool (``<app>.<connection>.<tool>``) through the permission gate.

    Raises ``ToolError`` when the tool fails or is blocked, and ``ApprovalRequired`` when the call
    waits for the user's approval.
    """
    if not isinstance(name, str) or not name:
        raise RpcError("call_tool needs a tool name", "invalid_params")
    if args is None:
        args = {}
    if not isinstance(args, dict):
        raise RpcError("call_tool args must be a dict", "invalid_params")
    res = _rpc("call_tool", {"name": name, "args": args}) or {}
    approval = res.get("approval")
    if approval:
        raise ApprovalRequired(name, str(approval.get("id", "")), approval.get("reason"))
    content = str(res.get("content", ""))
    if res.get("is_error"):
        raise ToolError(name, content, res.get("data"))
    return ToolResult(content, res.get("data"), res.get("citations"))


def notify(title: str, body: str = "", urgency: str = "normal", link: str | None = None) -> None:
    """Send the user a notification (push, or the fallback channels); urgency: low|normal|high|urgent."""
    params: dict[str, Any] = {"title": title, "body": body, "urgency": urgency}
    if link:
        params["link"] = link
    _rpc("notify", params)


def submit_context(
    content: str,
    uris: list[str] | None = None,
    priority: str = "normal",
    external_id: str | None = None,
    occurred_at: int | None = None,
) -> dict[str, Any]:
    """Submit an item to the Home feed's triage (like a background app's context line)."""
    params: dict[str, Any] = {"content": content, "uris": list(uris or []), "priority": priority}
    if external_id is not None:
        params["external_id"] = external_id
    if occurred_at is not None:
        params["occurred_at"] = int(occurred_at)
    return _rpc("submit_context", params) or {}


def workspace() -> str:
    """Return the path to the persistent shared workspace (``OT_WORKSPACE`` or ``/workspace``)."""
    return os.environ.get("OT_WORKSPACE") or "/workspace"


def get_attachment(attachment_id: str, dest: str | None = None) -> dict[str, Any]:
    """Copy a stored attachment into the persistent workspace and return ``{path, rel_path, filename, mime, bytes}``."""
    if not isinstance(attachment_id, str) or not attachment_id.strip():
        raise RpcError("get_attachment needs an attachment_id", "invalid_params")
    params: dict[str, Any] = {"id": attachment_id.strip()}
    if dest is not None:
        if not isinstance(dest, str) or not dest.strip():
            raise RpcError("get_attachment dest must be a non-empty relative path", "invalid_params")
        params["dest"] = dest
    res = _rpc("attachment.stage", params) or {}
    rel_path = str(res.get("rel_path", ""))
    return {
        **res,
        "path": os.path.join(workspace(), rel_path) if rel_path else workspace(),
    }


def attach(
    data: bytes | bytearray | str,
    filename: str,
    mime: str | None = None,
    caption: str | None = None,
) -> dict[str, Any]:
    """Save generated bytes (or UTF-8 text) as a chat attachment; returns ``{id, filename, mime, bytes, url}``."""
    if not isinstance(filename, str) or not filename.strip():
        raise RpcError("attach needs a non-empty filename", "invalid_params")
    if isinstance(data, str):
        raw = data.encode("utf-8")
    elif isinstance(data, (bytes, bytearray)):
        raw = bytes(data)
    else:
        raise RpcError("attach data must be bytes or str", "invalid_params")
    params: dict[str, Any] = {
        "filename": filename,
        "data_base64": base64.b64encode(raw).decode("ascii"),
    }
    if mime:
        params["mime"] = mime
    if caption:
        params["caption"] = caption
    return _rpc("attachment.put", params) or {}


def attach_file(
    path: str,
    filename: str | None = None,
    mime: str | None = None,
    caption: str | None = None,
) -> dict[str, Any]:
    """Save a file inside the sandbox as a chat attachment.

    When ``path`` resolves inside the mounted workspace (``OT_WORKSPACE``), core reads it
    directly from disk via ``attachment.put_workspace`` (zero base64 overhead, up to 64 MiB).
    Otherwise it falls back to ``attachment.put`` over JSON-RPC.
    """
    if not isinstance(path, str) or not path.strip():
        raise RpcError("attach_file needs a path", "invalid_params")
    ws_env = os.environ.get("OT_WORKSPACE")
    if ws_env:
        abs_path = os.path.abspath(path)
        real_ws = os.path.realpath(ws_env)
        real_path = os.path.realpath(abs_path)
        try:
            common = os.path.commonpath([real_ws, real_path])
        except ValueError:
            common = ""
        if common == real_ws and real_path != real_ws:
            rel = os.path.relpath(real_path, real_ws).replace(os.sep, "/")
            if not any(part.startswith(".") for part in rel.split("/")):
                params: dict[str, Any] = {"path": rel}
                if filename:
                    params["filename"] = filename
                if mime:
                    params["mime"] = mime
                if caption:
                    params["caption"] = caption
                return _rpc("attachment.put_workspace", params) or {}
    with open(path, "rb") as f:
        raw = f.read()
    return attach(raw, filename or os.path.basename(path), mime=mime, caption=caption)


def progress(message: str) -> None:
    """Show a short status line on the tool's action chip."""
    if _channel is not None:
        _channel.send({"type": "progress", "msg": str(message)[:500]})


def log(message: str, level: str = "info") -> None:
    """Write a line to opentruffle's log (``print`` output also ends up there)."""
    if _channel is not None:
        _channel.send({"type": "log", "level": level, "msg": str(message)[:4000]})
    else:
        print(message, file=sys.stderr)


class _Kv:
    """A small persistent key-value store private to this tool (JSON values)."""

    def get(self, key: str, default: Any = None) -> Any:
        res = _rpc("kv.get", {"key": key}) or {}
        return res["value"] if res.get("found") else default

    def set(self, key: str, value: Any) -> None:
        _rpc("kv.set", {"key": key, "value": value})

    def delete(self, key: str) -> bool:
        res = _rpc("kv.delete", {"key": key}) or {}
        return bool(res.get("deleted"))

    def keys(self) -> list[str]:
        res = _rpc("kv.keys", {}) or {}
        return list(res.get("keys", []))

    def __getitem__(self, key: str) -> Any:
        res = _rpc("kv.get", {"key": key}) or {}
        if not res.get("found"):
            raise KeyError(key)
        return res["value"]

    def __setitem__(self, key: str, value: Any) -> None:
        self.set(key, value)

    def __contains__(self, key: object) -> bool:
        return isinstance(key, str) and bool((_rpc("kv.get", {"key": key}) or {}).get("found"))


kv = _Kv()
