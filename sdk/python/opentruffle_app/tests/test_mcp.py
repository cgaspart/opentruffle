import json
import threading
import urllib.error
import urllib.request
from collections.abc import Iterator

import pytest

from opentruffle_app import App, AppEnv, ToolContext, ToolError, call_tool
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


def test_duplicate_tool_names_rejected():
    app = App("x")

    @app.tool
    def a() -> str:
        return ""

    with pytest.raises(ValueError):
        app.tool(a)
