"""The Hello app's tools and background cycle.

Read the install-step answers with ``ctx.config("name")``. Files go under
``ctx.env.connection_dir``, which is one directory per connection inside the app's /data volume.
"""

from __future__ import annotations

import contextlib
import json
import os
import tempfile
import threading
import time
from pathlib import Path
from typing import Annotated

from opentruffle_app import App, CycleContext, ToolContext, ToolError

_NOTES_LOCK = threading.Lock()

app = App(
    "hello",
    version="0.1.0",
    instructions="Greets the user and keeps short notes for this connection.",
)


def _notes_file(ctx: ToolContext) -> Path:
    return ctx.env.connection_dir / "notes.json"


def _load_notes(path: Path) -> list[dict]:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return []


@app.tool(read_only=True, title="Greet")
def greet(ctx: ToolContext, name: Annotated[str | None, "Who to greet (default: the user)"] = None) -> str:
    """Return a friendly greeting."""
    who = name or ctx.config("name") or "friend"
    return f"Hello, {who}!"


@app.tool(idempotent=False, title="Add note")
def add_note(ctx: ToolContext, text: Annotated[str, "The note text"]) -> dict:
    """Save a short note for this connection."""
    text = text.strip()
    if not text:
        raise ToolError("a note needs some text")
    path = _notes_file(ctx)
    with _NOTES_LOCK:
        notes = _load_notes(path)
        note = {"id": len(notes) + 1, "text": text, "at": int(time.time() * 1000)}
        notes.append(note)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".notes.")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(notes, f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(tmp)
            raise
    return note


@app.tool(read_only=True, title="List notes")
def list_notes(ctx: ToolContext) -> list[dict]:
    """List the notes saved for this connection."""
    with _NOTES_LOCK:
        return _load_notes(_notes_file(ctx))


@app.cycle
def cycle(ctx: CycleContext) -> None:
    """Each run submits one context line. Its external_id makes repeated runs dedupe."""
    runs = int(ctx.state.get("runs", 0)) + 1
    ctx.state["runs"] = runs
    who = ctx.config("name") or "friend"
    ctx.submit(
        f"Hello app check-in #{runs} for {who}.",
        uris=[f"hello://checkin/{runs}"],
        priority="low",
        external_id=f"checkin-{runs}",
    )
    ctx.log("info", f"check-in {runs} done")
