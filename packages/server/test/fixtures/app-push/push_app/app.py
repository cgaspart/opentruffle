"""Tools and cycle that reach core over HTTP (OT_CORE_URL + OT_APP_TOKEN), not through JSONL."""

from __future__ import annotations

from typing import Annotated

from opentruffle_app import App, CycleContext, ToolContext, submit_text

app = App("push", version="0.1.0", instructions="Pushes context items to opentruffle.")


@app.tool(idempotent=False, title="Push note")
def push_note(ctx: ToolContext, text: Annotated[str, "The text to push"]) -> dict:
    """Send a context item to opentruffle right away."""
    return ctx.submit_text(text, uris=["push://note"], priority="normal")


@app.cycle
def cycle(ctx: CycleContext) -> None:
    """Each run pushes one item over HTTP. Its external_id makes repeated runs dedupe."""
    runs = int(ctx.state.get("runs", 0)) + 1
    ctx.state["runs"] = runs
    out = submit_text(
        f"Push app check-in #{runs}.",
        ["push://checkin"],
        "low",
        external_id=f"push-checkin-{runs}",
        env=ctx.env,
    )
    ctx.log("info", f"pushed {out.get('id')}")
