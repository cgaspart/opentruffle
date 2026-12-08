# opentruffle-app

The Python SDK for opentruffle apps. It has no runtime dependencies: only the standard library is needed.

An app has two parts, and each is optional:

- **Foreground**: an MCP server that exposes tools to the agent.
- **Background**: a periodic cycle that prints context as JSONL on stdout.

```python
from opentruffle_app import App, CycleContext

app = App("hello", version="0.1.0")


@app.tool(read_only=True)
def greet(name: str) -> str:
    """Greet someone by name."""
    return f"Hello, {name}!"


@app.cycle
def cycle(ctx: CycleContext) -> None:
    ctx.submit("Hello from the background cycle", external_id="hello-1")


if __name__ == "__main__":
    app.main()
```

Run it with one of these commands:

- `python -m yourapp serve` starts the foreground MCP server on `$OT_MCP_HOST:$OT_MCP_PORT$OT_MCP_PATH`.
- `python -m yourapp cycle` runs one background cycle.
- `python -m yourapp tools` prints the tool list as JSON.

See `docs/app-sdk.md` in the opentruffle repository for the full reference. It covers the manifest, environment variables, the JSONL protocol, OAuth and secrets.

## Development

```sh
uv run pytest
uv run ruff check . && uv run ruff format --check .
```
