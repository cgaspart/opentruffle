"""A dependency-free MCP server over streamable HTTP (JSON responses, stateless).

Implements the subset opentruffle uses: `initialize`, `ping`, `tools/list`, `tools/call` and
notifications. Every POST carries one JSON-RPC message (a batch array is also accepted) and gets
an `application/json` answer, which the streamable HTTP transport allows; there is no server-sent
event stream, so GET answers 405.
"""

from __future__ import annotations

import hmac
import json
import logging
import socketserver
import sys
import threading
from collections.abc import Callable
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlparse

log = logging.getLogger("opentruffle_app.mcp")

SUPPORTED_PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
MAX_BODY = 8 * 1024 * 1024

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603


class RpcError(Exception):
    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data


Handler = Callable[[dict[str, Any]], Any]


class McpDispatcher:
    """JSON-RPC method dispatch for an MCP server (transport independent)."""

    def __init__(
        self,
        name: str,
        version: str,
        list_tools: Callable[[], list[dict[str, Any]]],
        call_tool: Callable[[str, dict[str, Any]], dict[str, Any]],
        instructions: str | None = None,
    ) -> None:
        self.name = name
        self.version = version
        self.instructions = instructions
        self._list_tools = list_tools
        self._call_tool = call_tool

    def _initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        requested = params.get("protocolVersion")
        version = requested if requested in SUPPORTED_PROTOCOL_VERSIONS else LATEST_PROTOCOL_VERSION
        result: dict[str, Any] = {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": self.name, "version": self.version},
        }
        if self.instructions:
            result["instructions"] = self.instructions
        return result

    def _call(self, params: dict[str, Any]) -> dict[str, Any]:
        name = params.get("name")
        if not isinstance(name, str):
            raise RpcError(INVALID_PARAMS, "tools/call needs a tool name")
        args = params.get("arguments")
        if args is None:
            args = {}
        if not isinstance(args, dict):
            raise RpcError(INVALID_PARAMS, "tool arguments must be an object")
        return self._call_tool(name, args)

    def handle(self, msg: Any) -> dict[str, Any] | None:
        """Handle one JSON-RPC message; returns the response, or None for notifications/responses."""
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
            return _error(None, INVALID_REQUEST, "not a JSON-RPC 2.0 message")
        if "method" not in msg:
            return None  # a response to a server request; we never send any
        id_ = msg.get("id")
        is_notification = "id" not in msg
        method = msg["method"]
        raw_params = msg.get("params")
        params = {} if raw_params is None else raw_params
        if not isinstance(params, dict):
            return None if is_notification else _error(id_, INVALID_PARAMS, "params must be an object")
        if is_notification:
            return None
        try:
            match method:
                case "initialize":
                    result = self._initialize(params)
                case "ping":
                    result = {}
                case "tools/list":
                    result = {"tools": self._list_tools()}
                case "tools/call":
                    result = self._call(params)
                case "resources/list":
                    result = {"resources": []}
                case "prompts/list":
                    result = {"prompts": []}
                case _:
                    raise RpcError(METHOD_NOT_FOUND, f"method not found: {method}")
        except RpcError as err:
            return _error(id_, err.code, str(err), err.data)
        except Exception as err:
            log.exception("MCP %s failed", method)
            return _error(id_, INTERNAL_ERROR, f"internal error: {err}")
        return {"jsonrpc": "2.0", "id": id_, "result": result}


def _error(id_: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": id_, "error": err}


def _local_origin(origin: str) -> bool:
    host = urlparse(origin).hostname or ""
    return host in ("localhost", "127.0.0.1", "::1")


REQUEST_TIMEOUT_S = 30.0
_MAX_CHUNK_LINE = 1024
_MAX_TRAILERS = 64


def make_handler(dispatcher: McpDispatcher, path: str, token: str | None) -> type[BaseHTTPRequestHandler]:
    class McpHttpHandler(BaseHTTPRequestHandler):
        server_version = "opentruffle-app"
        protocol_version = "HTTP/1.1"
        timeout = REQUEST_TIMEOUT_S

        def setup(self) -> None:
            super().setup()
            self.connection.settimeout(REQUEST_TIMEOUT_S)

        def log_message(self, format: str, *args: Any) -> None:
            log.debug("%s %s", self.address_string(), format % args)

        def _send(
            self,
            status: int,
            body: Any = None,
            headers: dict[str, str] | None = None,
            *,
            close: bool = False,
        ) -> None:
            if close:
                self.close_connection = True
            data = b"" if body is None else json.dumps(body, separators=(",", ":")).encode()
            self.send_response(status)
            if body is not None:
                self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(data)))
            if close:
                self.send_header("connection", "close")
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if data:
                self.wfile.write(data)

        def _check(self) -> bool:
            if urlparse(self.path).path.rstrip("/") != path.rstrip("/"):
                self._send(HTTPStatus.NOT_FOUND, {"error": "not found"}, close=True)
                return False
            origin = self.headers.get("origin")
            # DNS-rebinding protection (MCP transport security): browsers must come from loopback.
            if origin and not _local_origin(origin):
                self._send(HTTPStatus.FORBIDDEN, {"error": "origin not allowed"}, close=True)
                return False
            if token:
                auth = self.headers.get("authorization", "")
                given = auth[7:] if auth[:7].lower() == "bearer " else ""
                if not hmac.compare_digest(given.encode(), token.encode()):
                    self._send(
                        HTTPStatus.UNAUTHORIZED,
                        {"error": "unauthorized"},
                        {"www-authenticate": "Bearer"},
                        close=True,
                    )
                    return False
            return True

        def _read_chunked(self) -> bytes | None:
            chunks: list[bytes] = []
            total = 0
            while True:
                line = self.rfile.readline(_MAX_CHUNK_LINE + 1)
                if not line or len(line) > _MAX_CHUNK_LINE or not line.endswith(b"\n"):
                    self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "malformed chunked body"), close=True)
                    return None
                size_part = line.split(b";", 1)[0].strip()
                try:
                    size = int(size_part, 16)
                except ValueError:
                    self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "invalid chunk size"), close=True)
                    return None
                if size < 0:
                    self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "invalid chunk size"), close=True)
                    return None
                if total + size > MAX_BODY:
                    self._send(
                        HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                        _error(None, INVALID_REQUEST, "body too large"),
                        close=True,
                    )
                    return None
                if size == 0:
                    for _ in range(_MAX_TRAILERS + 1):
                        trailer = self.rfile.readline(_MAX_CHUNK_LINE + 1)
                        if not trailer or trailer in (b"\r\n", b"\n"):
                            return b"".join(chunks)
                        if len(trailer) > _MAX_CHUNK_LINE:
                            break
                    self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "malformed chunked trailers"), close=True)
                    return None
                data = self.rfile.read(size)
                crlf = self.rfile.read(2)
                if len(data) != size or crlf != b"\r\n":
                    self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "truncated chunked body"), close=True)
                    return None
                chunks.append(data)
                total += size

        def _read_body(self) -> bytes | None:
            te_headers = self.headers.get_all("transfer-encoding") or []
            cl_headers = self.headers.get_all("content-length") or []
            if te_headers and cl_headers:
                self._send(
                    HTTPStatus.BAD_REQUEST,
                    _error(None, INVALID_REQUEST, "conflicting Content-Length and Transfer-Encoding"),
                    close=True,
                )
                return None
            if te_headers:
                if len(te_headers) != 1 or te_headers[0].strip().lower() != "chunked":
                    self._send(
                        HTTPStatus.NOT_IMPLEMENTED,
                        _error(None, INVALID_REQUEST, "unsupported Transfer-Encoding"),
                        close=True,
                    )
                    return None
                return self._read_chunked()
            if len(cl_headers) > 1:
                self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "multiple Content-Length headers"), close=True)
                return None
            if cl_headers:
                try:
                    length = int(cl_headers[0].strip())
                except ValueError:
                    self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "invalid Content-Length"), close=True)
                    return None
                if length < 0:
                    self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "negative Content-Length"), close=True)
                    return None
            else:
                length = 0
            if length > MAX_BODY:
                self._send(
                    HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                    _error(None, INVALID_REQUEST, "body too large"),
                    close=True,
                )
                return None
            raw = self.rfile.read(length) if length else b""
            if len(raw) != length:
                self._send(HTTPStatus.BAD_REQUEST, _error(None, INVALID_REQUEST, "truncated request body"), close=True)
                return None
            return raw

        def do_POST(self) -> None:
            if not self._check():
                return
            raw = self._read_body()
            if raw is None:
                return
            try:
                msg = json.loads(raw)
            except ValueError:
                self._send(HTTPStatus.BAD_REQUEST, _error(None, PARSE_ERROR, "invalid JSON"), close=True)
                return
            if isinstance(msg, list):
                if not msg:
                    self._send(HTTPStatus.OK, _error(None, INVALID_REQUEST, "empty batch"))
                    return
                out = [r for r in (dispatcher.handle(m) for m in msg) if r is not None]
                self._send(HTTPStatus.OK, out) if out else self._send(HTTPStatus.ACCEPTED)
                return
            res = dispatcher.handle(msg)
            if res is None:
                self._send(HTTPStatus.ACCEPTED)
            else:
                self._send(HTTPStatus.OK, res)

        def do_GET(self) -> None:
            if self._check():
                self._send(HTTPStatus.METHOD_NOT_ALLOWED, None, {"allow": "POST"})

        def do_DELETE(self) -> None:
            if self._check():
                self._send(HTTPStatus.METHOD_NOT_ALLOWED, None, {"allow": "POST"})

    return McpHttpHandler


class McpHttpServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self) -> None:
        # HTTPServer.server_bind also looks the address up in reverse DNS, before the socket listens:
        # where DNS is slow, the app would not accept connections for that long.
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def serve(
    dispatcher: McpDispatcher,
    host: str,
    port: int,
    path: str = "/mcp",
    token: str | None = None,
    ready: Callable[[McpHttpServer], None] | None = None,
) -> None:
    """Serve until SIGTERM/SIGINT."""
    server = McpHttpServer((host, port), make_handler(dispatcher, path, token))
    if ready:
        ready(server)
    print(f"opentruffle app {dispatcher.name} listening on {host}:{server.server_address[1]}{path}", file=sys.stderr)
    import signal

    def stop(*_: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGTERM, stop)
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
