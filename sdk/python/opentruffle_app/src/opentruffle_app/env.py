"""What opentruffle passes to an app process (see docs/app-sdk.md, "Environment")."""

from __future__ import annotations

import contextlib
import json
import os
import re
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

    Background cycles normally use `CycleContext.submit`, which writes JSONL instead. Returns
    `{"id": ..., "deduped": bool}`.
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
    req = urllib.request.Request(
        f"{e.core_url}/api/apps/context",
        data=json.dumps(body).encode(),
        method="POST",
        headers={"content-type": "application/json", "authorization": f"Bearer {e.app_token}"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            return json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", "replace")
        with contextlib.suppress(ValueError, KeyError, TypeError):
            detail = json.loads(detail)["error"]["message"]
        raise CoreError(err.code, str(detail)) from None


class McpClientError(RuntimeError):
    """A JSON-RPC error from an MCP server."""


def call_tool(
    name: str, arguments: dict[str, Any] | None = None, *, env: AppEnv | None = None, timeout: float = 60.0
) -> dict[str, Any]:
    """Call one of the app's own foreground tools through `OT_MCP_URL` (A4). Returns the MCP CallToolResult."""
    e = env or AppEnv.from_environ()
    if not e.mcp_url:
        raise McpClientError("OT_MCP_URL is not set: the app has no foreground server")
    headers = {"content-type": "application/json", "accept": "application/json, text/event-stream"}
    if e.app_token:
        headers["authorization"] = f"Bearer {e.app_token}"

    def rpc(method: str, params: dict[str, Any], id_: int | None) -> Any:
        msg: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "params": params}
        if id_ is not None:
            msg["id"] = id_
        req = urllib.request.Request(e.mcp_url, data=json.dumps(msg).encode(), method="POST", headers=headers)
        with urllib.request.urlopen(req, timeout=timeout) as res:
            raw = res.read()
        if id_ is None or not raw:
            return None
        data = json.loads(raw)
        if "error" in data:
            raise McpClientError(data["error"].get("message", "MCP error"))
        return data.get("result")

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
