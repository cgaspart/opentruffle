"""What opentruffle passes to an app process (see docs/app-sdk.md, "Environment")."""

from __future__ import annotations

import contextlib
import http.client
import json
import os
import re
import socket
import urllib.error
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

Priority = Literal["low", "normal", "high", "urgent"]
PRIORITIES: tuple[str, ...] = ("low", "normal", "high", "urgent")


def _key(prefix: str, name: str) -> str:
    return prefix + re.sub(r"[^A-Z0-9]+", "_", name.upper())


@dataclass(frozen=True)
class AppEnv:
    """The runtime environment of an app process, read from `OT_*` variables."""

    app_id: str = ""
    connection_id: str = ""
    connection_label: str = ""
    core_url: str = ""
    app_token: str = ""
    mcp_url: str = ""
    data_dir: Path = field(default_factory=lambda: Path("."))
    mcp_host: str = "0.0.0.0"
    mcp_port: int = 8080
    mcp_path: str = "/mcp"
    raw: Mapping[str, str] = field(default_factory=dict)

    @classmethod
    def from_environ(cls, environ: Mapping[str, str] | None = None) -> AppEnv:
        e = dict(os.environ if environ is None else environ)
        return cls(
            app_id=e.get("OT_APP_ID", ""),
            connection_id=e.get("OT_CONNECTION_ID", ""),
            connection_label=e.get("OT_CONNECTION_LABEL", ""),
            core_url=e.get("OT_CORE_URL", "").rstrip("/"),
            app_token=e.get("OT_APP_TOKEN", ""),
            mcp_url=e.get("OT_MCP_URL", ""),
            data_dir=Path(e.get("OT_DATA_DIR", ".")),
            mcp_host=e.get("OT_MCP_HOST", "0.0.0.0"),
            mcp_port=int(e.get("OT_MCP_PORT", "8080")),
            mcp_path=e.get("OT_MCP_PATH", "/mcp"),
            raw=e,
        )

    def secret(self, name: str, default: str | None = None) -> str | None:
        """A `secret` install step's value (`OT_SECRET_<ID>`)."""
        return self.raw.get(_key("OT_SECRET_", name), default)

    def config(self, name: str, default: str | None = None) -> str | None:
        """A `text` install step's value (`OT_CONFIG_<ID>`)."""
        return self.raw.get(_key("OT_CONFIG_", name), default)

    @property
    def oauth_token(self) -> str | None:
        """The connection's OAuth access token (refreshed by core; the process restarts on rotation)."""
        return self.raw.get("OT_OAUTH_ACCESS_TOKEN") or None

    @property
    def connection_dir(self) -> Path:
        """A private directory for this connection under the app's /data volume."""
        d = self.data_dir / "connections" / (self.connection_id or "default")
        d.mkdir(parents=True, exist_ok=True)
        return d


class CoreError(RuntimeError):
    """opentruffle core rejected a request from the app."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"{status}: {message}")
        self.status = status


class _UnixHTTPConnection(http.client.HTTPConnection):
    """HTTP/1.1 connection over a Unix domain socket (`unix:///path/to.sock`)."""

    def __init__(self, socket_path: str, timeout: float = 15.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        try:
            sock.connect(self._socket_path)
        except Exception:
            sock.close()
            raise
        self.sock = sock


def _extract_error_detail(raw: bytes) -> str:
    detail = raw.decode("utf-8", "replace")
    with contextlib.suppress(ValueError, KeyError, TypeError):
        detail = json.loads(detail)["error"]["message"]
    return str(detail)


def submit_text(
    content: str,
    uris: list[str] | None = None,
    priority: Priority = "normal",
    *,
    external_id: str | None = None,
    occurred_at: int | None = None,
    env: AppEnv | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Send a context item to core right away (`POST /api/apps/context`, A2).

    Supports both `unix:///path/to.sock` (Podman containers) and `http://`/`https://`
    (ProcessRunner / development). Background cycles normally use `CycleContext.submit`, which
    writes JSONL instead. Returns `{"id": ..., "deduped": bool}`.
    """
    e = env or AppEnv.from_environ()
    if not e.core_url or not e.app_token:
        raise CoreError(0, "OT_CORE_URL and OT_APP_TOKEN are not set (is this running under opentruffle?)")
    if priority not in PRIORITIES:
        raise ValueError(f"priority must be one of {PRIORITIES}")
    body: dict[str, Any] = {"content": content, "uris": list(uris or []), "priority": priority}
    if external_id is not None:
        body["external_id"] = external_id
    if occurred_at is not None:
        body["occurred_at"] = int(occurred_at)
    payload = json.dumps(body).encode()
    headers = {"content-type": "application/json", "authorization": f"Bearer {e.app_token}"}
    if e.core_url.startswith("unix://"):
        sock_path = e.core_url[len("unix://") :]
        if not sock_path:
            raise CoreError(0, "invalid unix:// OT_CORE_URL")
        conn = _UnixHTTPConnection(sock_path, timeout=timeout)
        try:
            conn.request("POST", "/api/apps/context", body=payload, headers={**headers, "host": "localhost"})
            res = conn.getresponse()
            raw = res.read()
            if 200 <= res.status < 300:
                return json.loads(raw or b"{}")
            raise CoreError(res.status, _extract_error_detail(raw))
        except CoreError:
            raise
        except OSError as err:
            raise CoreError(0, f"cannot reach core socket {sock_path}: {err}") from None
        finally:
            conn.close()
    req = urllib.request.Request(
        f"{e.core_url}/api/apps/context",
        data=payload,
        method="POST",
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as err:
        raise CoreError(err.code, _extract_error_detail(err.read())) from None


class McpClientError(RuntimeError):
    """A JSON-RPC or transport error from an MCP server."""


def _parse_sse_response(raw: bytes, id_: int) -> dict[str, Any]:
    text = raw.decode("utf-8", "replace")
    data_lines: list[str] = []

    def try_event(lines: list[str]) -> dict[str, Any] | None:
        if not lines:
            return None
        payload = "\n".join(lines).strip()
        if not payload:
            return None
        try:
            parsed = json.loads(payload)
        except ValueError:
            return None
        items = parsed if isinstance(parsed, list) else [parsed]
        for item in items:
            if isinstance(item, dict) and item.get("id") == id_:
                return item
        return None

    for line in text.splitlines():
        if line == "":
            found = try_event(data_lines)
            if found is not None:
                return found
            data_lines.clear()
        elif line.startswith("data:"):
            val = line[5:]
            if val.startswith(" "):
                val = val[1:]
            data_lines.append(val)
    found = try_event(data_lines)
    if found is not None:
        return found
    raise McpClientError("MCP SSE response contained no matching JSON-RPC result")


def call_tool(
    name: str, arguments: dict[str, Any] | None = None, *, env: AppEnv | None = None, timeout: float = 60.0
) -> dict[str, Any]:
    """Call one of the app's own foreground tools through `OT_MCP_URL` (A4). Returns the MCP CallToolResult."""
    e = env or AppEnv.from_environ()
    if not e.mcp_url:
        raise McpClientError("OT_MCP_URL is not set: the app has no foreground server")
    base_headers = {"content-type": "application/json", "accept": "application/json, text/event-stream"}
    if e.app_token:
        base_headers["authorization"] = f"Bearer {e.app_token}"
    session_id: str | None = None
    protocol_version: str | None = None

    def rpc(method: str, params: dict[str, Any], id_: int | None) -> Any:
        nonlocal session_id, protocol_version
        msg: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "params": params}
        if id_ is not None:
            msg["id"] = id_
        req_headers = dict(base_headers)
        if session_id:
            req_headers["mcp-session-id"] = session_id
        if protocol_version:
            req_headers["mcp-protocol-version"] = protocol_version
        req = urllib.request.Request(e.mcp_url, data=json.dumps(msg).encode(), method="POST", headers=req_headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                sid = res.headers.get("mcp-session-id")
                if sid:
                    session_id = sid
                ctype = (res.headers.get("content-type") or "").lower()
                raw = res.read()
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "replace")
            raise McpClientError(f"MCP HTTP {err.code}: {detail or err.reason}") from None
        except urllib.error.URLError as err:
            raise McpClientError(f"MCP connection error: {err.reason}") from None
        except OSError as err:
            raise McpClientError(f"MCP transport error: {err}") from None
        if id_ is None or not raw:
            return None
        if "text/event-stream" in ctype:
            data = _parse_sse_response(raw, id_)
        else:
            try:
                data = json.loads(raw)
            except ValueError as err:
                raise McpClientError(f"MCP server returned invalid JSON: {err}") from None
        if isinstance(data, dict) and "error" in data:
            err_obj = data["error"]
            msg_text = err_obj.get("message", "MCP error") if isinstance(err_obj, dict) else str(err_obj)
            raise McpClientError(msg_text)
        result = data.get("result") if isinstance(data, dict) else None
        if method == "initialize" and isinstance(result, dict):
            pv = result.get("protocolVersion")
            if isinstance(pv, str) and pv:
                protocol_version = pv
        return result

    try:
        rpc(
            "initialize",
            {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "opentruffle-app", "version": "1"},
            },
            1,
        )
        rpc("notifications/initialized", {}, None)
        return rpc("tools/call", {"name": name, "arguments": arguments or {}}, 2)
    finally:
        if session_id:
            del_headers = {k: v for k, v in base_headers.items() if k != "content-type"}
            del_headers["mcp-session-id"] = session_id
            if protocol_version:
                del_headers["mcp-protocol-version"] = protocol_version
            del_req = urllib.request.Request(e.mcp_url, method="DELETE", headers=del_headers)
            with contextlib.suppress(Exception):
                with urllib.request.urlopen(del_req, timeout=5.0):
                    pass
