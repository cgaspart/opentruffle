import json
import socket
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler
from urllib.parse import urlparse

import pytest

from opentruffle_app import App, AppEnv, McpClientError, ToolContext, ToolError, call_tool
from opentruffle_app.mcp import McpHttpServer, make_handler


def make_app() -> App:
    app = App("demo", version="1.2.3", instructions="Demo tools.")

    @app.tool(read_only=True, title="Add")
    def add(a: int, b: int = 1) -> int:
        """Add two numbers."""
        return a + b

    @app.tool(destructive=True, payment=True)
    def buy(item: str, ctx: ToolContext) -> dict:
        """Buy something."""
        return {"bought": item, "region": ctx.config("region")}

    @app.tool
    def fail(reason: str) -> str:
        raise ToolError(f"nope: {reason}")

    @app.tool
    def crash() -> str:
        raise RuntimeError("boom")

    return app


@pytest.fixture
def server() -> Iterator[tuple[str, str]]:
    token = "ot_app_test"
    env = AppEnv.from_environ({"OT_CONFIG_REGION": "eu", "OT_APP_TOKEN": token})
    srv = McpHttpServer(("127.0.0.1", 0), make_handler(make_app().dispatcher(env), "/mcp", token))
    t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}/mcp", token
    srv.shutdown()
    srv.server_close()


def post(url: str, msg: object, token: str | None = None, headers: dict[str, str] | None = None):
    h = {"content-type": "application/json", "accept": "application/json, text/event-stream", **(headers or {})}
    if token:
        h["authorization"] = f"Bearer {token}"
    req = urllib.request.Request(url, data=json.dumps(msg).encode(), method="POST", headers=h)
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            body = res.read()
            return res.status, json.loads(body) if body else None
    except urllib.error.HTTPError as err:
        return err.code, None


def test_initialize_negotiates_versions(server):
    url, token = server
    status, res = post(
        url, {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}, token
    )
    assert status == 200
    assert res["result"]["protocolVersion"] == "2025-06-18"
    assert res["result"]["serverInfo"] == {"name": "demo", "version": "1.2.3"}
    assert res["result"]["instructions"] == "Demo tools."
    _, res = post(
        url, {"jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}}, token
    )
    assert res["result"]["protocolVersion"] == "2025-11-25"
    status, res = post(url, {"jsonrpc": "2.0", "method": "notifications/initialized"}, token)
    assert (status, res) == (202, None)


def test_tools_list_and_call(server):
    url, token = server
    _, res = post(url, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, token)
    tools = {t["name"]: t for t in res["result"]["tools"]}
    assert set(tools) == {"add", "buy", "fail", "crash"}
    assert tools["add"]["annotations"] == {"readOnlyHint": True, "title": "Add"}
    assert tools["add"]["inputSchema"]["required"] == ["a"]
    assert "ctx" not in tools["buy"]["inputSchema"]["properties"]
    assert tools["buy"]["_meta"] == {"dev.opentruffle/payment": True}

    def call(name: str, args: dict) -> dict:
        msg = {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": name, "arguments": args}}
        return post(url, msg, token)[1]["result"]

    assert call("add", {"a": 2, "b": 5})["content"][0]["text"] == "7"
    bought = call("buy", {"item": "tea"})
    assert bought["structuredContent"] == {"bought": "tea", "region": "eu"}
    assert call("fail", {"reason": "x"}) == {"content": [{"type": "text", "text": "nope: x"}], "isError": True}
    assert call("crash", {})["isError"] is True
    bad = call("add", {"a": "two"})
    assert bad["isError"] is True and "a: expected integer" in bad["content"][0]["text"]

    _, res = post(url, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "nope"}}, token)
    assert res["error"]["code"] == -32602
    _, res = post(url, {"jsonrpc": "2.0", "id": 4, "method": "sampling/createMessage"}, token)
    assert res["error"]["code"] == -32601


def test_batches_and_bad_json(server):
    url, token = server
    status, res = post(url, [{"jsonrpc": "2.0", "id": 1, "method": "ping"}, {"jsonrpc": "2.0", "method": "x"}], token)
    assert status == 200 and res == [{"jsonrpc": "2.0", "id": 1, "result": {}}]
    req = urllib.request.Request(url, data=b"{", method="POST", headers={"authorization": f"Bearer {token}"})
    with pytest.raises(urllib.error.HTTPError) as err:
        urllib.request.urlopen(req, timeout=5)
    assert err.value.code == 400


def test_auth_origin_and_path(server):
    url, token = server
    assert post(url, {"jsonrpc": "2.0", "id": 1, "method": "ping"})[0] == 401
    assert post(url, {"jsonrpc": "2.0", "id": 1, "method": "ping"}, "wrong")[0] == 401
    assert post(url, {"jsonrpc": "2.0", "id": 1, "method": "ping"}, token, {"origin": "https://evil.example"})[0] == 403
    assert (
        post(url, {"jsonrpc": "2.0", "id": 1, "method": "ping"}, token, {"origin": "http://localhost:3000"})[0] == 200
    )
    assert post(url.replace("/mcp", "/other"), {"jsonrpc": "2.0", "id": 1, "method": "ping"}, token)[0] == 404
    req = urllib.request.Request(url, method="GET", headers={"authorization": f"Bearer {token}"})
    with pytest.raises(urllib.error.HTTPError) as err:
        urllib.request.urlopen(req, timeout=5)
    assert err.value.code == 405


def test_call_tool_client(server):
    url, token = server
    env = AppEnv.from_environ({"OT_MCP_URL": url, "OT_APP_TOKEN": token})
    assert call_tool("add", {"a": 40, "b": 2}, env=env)["content"][0]["text"] == "42"


def test_server_start_does_not_use_reverse_dns(monkeypatch):
    def lookup(*_):
        raise AssertionError("reverse DNS lookup")

    monkeypatch.setattr("socket.getfqdn", lookup)
    McpHttpServer(("127.0.0.1", 0), make_handler(make_app().dispatcher(AppEnv({})), "/mcp", None)).server_close()


def test_duplicate_tool_names_rejected():
    app = App("x")

    @app.tool
    def a() -> str:
        return ""

    with pytest.raises(ValueError):
        app.tool(a)


def _raw_http(url: str, payload: bytes) -> bytes:
    parsed = urlparse(url)
    with socket.create_connection((parsed.hostname, parsed.port), timeout=5) as sock:
        sock.sendall(payload)
        chunks: list[bytes] = []
        while True:
            data = sock.recv(4096)
            if not data:
                break
            chunks.append(data)
        return b"".join(chunks)


def test_http_hardening_content_length_chunked_and_keepalive(server):
    url, token = server
    parsed = urlparse(url)
    host = f"{parsed.hostname}:{parsed.port}"

    # Negative Content-Length -> 400 + Connection: close (never OOMs or hangs).
    neg = _raw_http(
        url,
        f"POST /mcp HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\nContent-Length: -1\r\n\r\n".encode(),
    )
    assert neg.startswith(b"HTTP/1.1 400 ")
    assert b"connection: close" in neg.lower()

    # Non-integer Content-Length -> 400 + Connection: close.
    bad_cl = _raw_http(
        url,
        f"POST /mcp HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\nContent-Length: abc\r\n\r\n".encode(),
    )
    assert bad_cl.startswith(b"HTTP/1.1 400 ")
    assert b"connection: close" in bad_cl.lower()

    # Early 401 sets Connection: close so unread body bytes cannot desync keep-alive.
    unauth = _raw_http(
        url,
        f"POST /mcp HTTP/1.1\r\nHost: {host}\r\nContent-Length: 20\r\n\r\n01234567890123456789".encode(),
    )
    assert unauth.startswith(b"HTTP/1.1 401 ")
    assert b"connection: close" in unauth.lower()

    # Valid Transfer-Encoding: chunked request works cleanly.
    body = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "ping"}).encode()
    chunked = (
        f"POST /mcp HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\n"
        f"Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        f"{len(body):x}\r\n"
    ).encode() + body + b"\r\n0\r\n\r\n"
    ok_chunked = _raw_http(url, chunked)
    assert ok_chunked.startswith(b"HTTP/1.1 200 ")
    assert b'"id":7' in ok_chunked

    # Conflicting Content-Length + Transfer-Encoding rejected with 400.
    smuggle = _raw_http(
        url,
        f"POST /mcp HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\n"
        f"Content-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n".encode(),
    )
    assert smuggle.startswith(b"HTTP/1.1 400 ")

    # L30: Empty batch [] returns JSON-RPC -32600 (not 202).
    status, res = post(url, [], token)
    assert status == 200 and res["error"]["code"] == -32600

    # L30: Falsy non-dict params/arguments are rejected with -32602 instead of coerced to {}.
    status, res = post(url, {"jsonrpc": "2.0", "id": 1, "method": "ping", "params": []}, token)
    assert status == 200 and res["error"]["code"] == -32602
    status, res = post(
        url,
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "add", "arguments": []}},
        token,
    )
    assert status == 200 and res["error"]["code"] == -32602


def test_call_tool_sse_session_headers_and_http_error(server):
    # HTTPError wrapped in McpClientError.
    url, _ = server
    bad_env = AppEnv.from_environ({"OT_MCP_URL": url, "OT_APP_TOKEN": "wrong"})
    with pytest.raises(McpClientError, match="MCP HTTP 401"):
        call_tool("add", {"a": 1}, env=bad_env)

    # Stateful SSE server requiring Mcp-Session-Id and MCP-Protocol-Version.
    seen_headers: list[dict[str, str]] = []
    deleted: list[str] = []

    class SseMcpHandler(BaseHTTPRequestHandler):
        def log_message(self, *args: object) -> None:
            pass

        def do_DELETE(self) -> None:
            deleted.append(self.headers.get("mcp-session-id", ""))
            self.send_response(200)
            self.send_header("content-length", "0")
            self.end_headers()

        def do_POST(self) -> None:
            raw = self.rfile.read(int(self.headers.get("content-length") or 0))
            msg = json.loads(raw)
            seen_headers.append({k.lower(): v for k, v in self.headers.items()})
            method = msg.get("method")
            if method == "initialize":
                payload = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "result": {"protocolVersion": "2025-11-25", "capabilities": {}, "serverInfo": {"name": "sse"}},
                    }
                ).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("mcp-session-id", "sess-42")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            elif method == "notifications/initialized":
                self.send_response(202)
                self.send_header("content-length", "0")
                self.end_headers()
            elif method == "tools/call":
                sse = (
                    'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n'
                    f'event: message\ndata: {json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"content": [{"type": "text", "text": "sse-ok"}]}})}\n\n'
                ).encode()
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(sse)))
                self.end_headers()
                self.wfile.write(sse)

    srv = McpHttpServer(("127.0.0.1", 0), SseMcpHandler)
    t = threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    t.start()
    try:
        sse_url = f"http://127.0.0.1:{srv.server_address[1]}/mcp"
        env = AppEnv.from_environ({"OT_MCP_URL": sse_url})
        res = call_tool("ping", {}, env=env)
        assert res["content"][0]["text"] == "sse-ok"
        assert seen_headers[1].get("mcp-session-id") == "sess-42"
        assert seen_headers[1].get("mcp-protocol-version") == "2025-11-25"
        assert seen_headers[2].get("mcp-session-id") == "sess-42"
        assert seen_headers[2].get("mcp-protocol-version") == "2025-11-25"
        assert deleted == ["sess-42"]
    finally:
        srv.shutdown()
        srv.server_close()
