"""Background cycles: the JSONL protocol on stdout (spec §4.9 Runtime)."""

from __future__ import annotations

import contextlib
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import IO, Any, Literal

from .env import PRIORITIES, AppEnv, Priority, call_tool

LogLevel = Literal["debug", "info", "warn", "error"]


class AuthFailure(Exception):
    """Raise from a cycle when the service rejects the stored credentials.

    Three consecutive auth failures set the connection to `needs_auth` and ask the user to sign in.
    """


class CycleContext:
    """What a background cycle gets: emit context items, report auth failures, keep state."""

    def __init__(self, env: AppEnv | None = None, out: IO[str] | None = None) -> None:
        self.env = env or AppEnv.from_environ()
        self._out = out or sys.stdout
        self.items = 0
        self.auth_failures = 0
        self._state: dict[str, Any] | None = None

    # --- JSONL -------------------------------------------------------------------------

    def _emit(self, obj: dict[str, Any]) -> None:
        self._out.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
        self._out.flush()

    def submit(
        self,
        content: str,
        uris: list[str] | None = None,
        priority: Priority = "normal",
        *,
        external_id: str | None = None,
        occurred_at: int | float | None = None,
    ) -> None:
        """Hand one context item to opentruffle (deduplicated by `external_id`)."""
        if not content or not content.strip():
            raise ValueError("content must not be empty")
        if priority not in PRIORITIES:
            raise ValueError(f"priority must be one of {PRIORITIES}")
        line: dict[str, Any] = {"type": "context", "content": content, "uris": list(uris or []), "priority": priority}
        if external_id is not None:
            line["external_id"] = str(external_id)
        if occurred_at is not None:
            line["occurred_at"] = int(occurred_at)
        self._emit(line)
        self.items += 1

    def auth_failure(self, detail: str | None = None) -> None:
        """Report that the service rejected our credentials."""
        line: dict[str, Any] = {"type": "auth_failure"}
        if detail:
            line["detail"] = detail
        self._emit(line)
        self.auth_failures += 1

    def log(self, level: LogLevel, msg: str) -> None:
        self._emit({"type": "log", "level": level, "msg": msg})

    # --- conveniences --------------------------------------------------------------------

    def secret(self, name: str, default: str | None = None) -> str | None:
        return self.env.secret(name, default)

    def config(self, name: str, default: str | None = None) -> str | None:
        return self.env.config(name, default)

    @property
    def oauth_token(self) -> str | None:
        return self.env.oauth_token

    @property
    def data_dir(self) -> Path:
        """This connection's private directory under /data."""
        return self.env.connection_dir

    @property
    def state(self) -> dict[str, Any]:
        """JSON state persisted across cycles (e.g. a sync cursor); saved when the cycle succeeds."""
        if self._state is None:
            f = self.data_dir / "state.json"
            try:
                self._state = json.loads(f.read_text("utf-8")) if f.exists() else {}
            except ValueError:
                self._state = {}
        return self._state

    def save_state(self) -> None:
        if self._state is None:
            return
        target = self.data_dir / "state.json"
        fd, tmp = tempfile.mkstemp(dir=self.data_dir, prefix=".state.")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(self._state, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, target)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise

    def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> dict[str, Any]:
        """Call this app's own foreground tool (A4)."""
        return call_tool(name, arguments, env=self.env)

    @staticmethod
    def now_ms() -> int:
        return int(time.time() * 1000)


def run_cycle(fn: Any, env: AppEnv | None = None) -> int:
    """Run a cycle function with stdout reserved for JSONL. Returns the process exit code."""
    real_stdout = sys.stdout
    ctx = CycleContext(env, out=real_stdout)
    # Stray print() calls go to stderr so they cannot corrupt the JSONL stream.
    with contextlib.redirect_stdout(sys.stderr):
        try:
            fn(ctx)
        except AuthFailure as err:
            ctx.auth_failure(str(err) or None)
            return 0
        except Exception as err:
            ctx.log("error", f"cycle failed: {type(err).__name__}: {err}")
            import traceback

            traceback.print_exc()
            return 1
    ctx.save_state()
    return 0
