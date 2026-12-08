import io
import json
import socket
import socketserver
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import ClassVar

import pytest

from opentruffle_app import App, AppEnv, AuthFailure, CoreError, CycleContext, run_cycle, submit_text


def lines(buf: io.StringIO) -> list[dict]:
    return [json.loads(line) for line in buf.getvalue().splitlines() if line]


def env_for(tmp_path: Path, **extra: str) -> AppEnv:
    return AppEnv.from_environ({"OT_DATA_DIR": str(tmp_path), "OT_CONNECTION_ID": "c1", **extra})


def test_context_lines(tmp_path):
    out = io.StringIO()
    ctx = CycleContext(env_for(tmp_path), out=out)
    ctx.submit(
        "Recovery 82%", uris=["whoop://cycle/1"], priority="high", external_id="cycle-1", occurred_at=1765000000000.0
    )
    ctx.log("info", "synced")
    ctx.auth_failure("token expired")
    assert lines(out) == [
        {
            "type": "context",
            "content": "Recovery 82%",
            "uris": ["whoop://cycle/1"],
            "priority": "high",
            "external_id": "cycle-1",
            "occurred_at": 1765000000000,
        },
        {"type": "log", "level": "info", "msg": "synced"},
        {"type": "auth_failure", "detail": "token expired"},
    ]
    with pytest.raises(ValueError):
        ctx.submit("x", priority="extreme")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        ctx.submit("   ")


def test_run_cycle_keeps_stdout_clean_and_saves_state(tmp_path, capsys, monkeypatch):
    env = env_for(tmp_path, OT_SECRET_API_KEY="k", OT_CONFIG_REGION="eu")

    def cycle(ctx: CycleContext) -> None:
        print("stray debug output")
        n = ctx.state.get("n", 0) + 1
        ctx.state["n"] = n
        ctx.submit(f"run {n} {ctx.secret('api_key')} {ctx.config('region')}", external_id=f"run-{n}")

    assert run_cycle(cycle, env) == 0
    assert run_cycle(cycle, env) == 0
    captured = capsys.readouterr()
    out = [json.loads(line) for line in captured.out.splitlines()]
    assert [o["content"] for o in out] == ["run 1 k eu", "run 2 k eu"]
    assert "stray debug output" in captured.err
    assert json.loads((tmp_path / "connections" / "c1" / "state.json").read_text()) == {"n": 2}


def test_run_cycle_auth_failure_and_crash(tmp_path, capsys):
    env = env_for(tmp_path)

    def denied(ctx: CycleContext) -> None:
        ctx.state["cursor"] = "should-not-save"
        raise AuthFailure("401 from api")

    assert run_cycle(denied, env) == 0
    assert json.loads(capsys.readouterr().out) == {"type": "auth_failure", "detail": "401 from api"}
    assert not (tmp_path / "connections" / "c1" / "state.json").exists()

    def broken(ctx: CycleContext) -> None:
        raise KeyError("x")

    assert run_cycle(broken, env) == 1
    line = json.loads(capsys.readouterr().out)
    assert line["type"] == "log" and line["level"] == "error" and "KeyError" in line["msg"]


def test_app_without_cycle(capsys):
    assert App("x").run_cycle() == 2


class _Recorder(BaseHTTPRequestHandler):
    calls: ClassVar[list[tuple[str, dict, str]]] = []

    def log_message(self, *args: object) -> None:
        pass

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        _Recorder.calls.append((self.path, body, self.headers.get("authorization", "")))
        ok = self.headers.get("authorization") == "Bearer good"
        data = json.dumps(
            {"id": "ctx1", "deduped": False}
            if ok
            else {"error": {"code": "unauthorized", "message": "unknown app token"}}
        ).encode()
        self.send_response(202 if ok else 401)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def test_submit_text():
    srv = HTTPServer(("127.0.0.1", 0), _Recorder)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{srv.server_address[1]}"
    try:
        env = AppEnv.from_environ({"OT_CORE_URL": base + "/", "OT_APP_TOKEN": "good"})
        assert submit_text("Package delivered", ["https://track/1"], "high", external_id="p1", env=env) == {
            "id": "ctx1",
            "deduped": False,
        }
        path, body, auth = _Recorder.calls[-1]
        assert path == "/api/apps/context" and auth == "Bearer good"
        assert body == {
            "content": "Package delivered",
            "uris": ["https://track/1"],
            "priority": "high",
            "external_id": "p1",
        }
        with pytest.raises(CoreError) as err:
            submit_text("x", env=AppEnv.from_environ({"OT_CORE_URL": base, "OT_APP_TOKEN": "bad"}))
        assert err.value.status == 401 and "unknown app token" in str(err.value)
        with pytest.raises(CoreError):
            submit_text("x", env=AppEnv.from_environ({}))
    finally:
        srv.shutdown()
        srv.server_close()


class _UnixHTTPServer(socketserver.UnixStreamServer):
    address_family = socket.AF_UNIX


def test_submit_text_unix_socket():
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="ot-sock-") as d:
        sock_path = Path(d) / "ctx.sock"
        srv = _UnixHTTPServer(str(sock_path), _Recorder)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            env = AppEnv.from_environ({"OT_CORE_URL": f"unix://{sock_path}", "OT_APP_TOKEN": "good"})
            assert submit_text("From container", ["app://1"], "normal", external_id="u1", env=env) == {
                "id": "ctx1",
                "deduped": False,
            }
            path, body, auth = _Recorder.calls[-1]
            assert path == "/api/apps/context" and auth == "Bearer good"
            assert body["content"] == "From container"

            with pytest.raises(CoreError) as err:
                submit_text("x", env=AppEnv.from_environ({"OT_CORE_URL": f"unix://{sock_path}", "OT_APP_TOKEN": "bad"}))
            assert err.value.status == 401 and "unknown app token" in str(err.value)
        finally:
            srv.shutdown()
            srv.server_close()


def test_save_state_cleans_up_temp_file_on_error(tmp_path):
    ctx = CycleContext(env_for(tmp_path), out=io.StringIO())
    ctx.state["bad"] = object()
    with pytest.raises(TypeError):
        ctx.save_state()
    leftover = list((tmp_path / "connections" / "c1").glob(".state.*"))
    assert leftover == []
