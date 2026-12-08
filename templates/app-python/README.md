# Hello: an example opentruffle app

This template is a starting point for an opentruffle app written in Python. It includes:

- **Foreground tools**: `greet`, `add_note` and `list_notes`, served over MCP by `python3 -m hello_app serve`.
- **A background cycle**: `python3 -m hello_app cycle` writes a JSONL context line on each run. The schedule is hourly.
- **An install step**: a `text` step that asks for your name. The app reads it with `ctx.config("name")`.

## Try it locally

```sh
uv run python -m hello_app tools                      # print the MCP tool list
OT_CONFIG_NAME=Ada uv run python -m hello_app cycle   # one background cycle (prints JSONL)
OT_MCP_HOST=127.0.0.1 OT_MCP_PORT=8080 uv run python -m hello_app serve
```

## Install it into opentruffle

Go to Settings, then Apps, then Install from source, and enter the path to this directory (or a git URL).

- **With Podman**, opentruffle builds the `Containerfile` and runs the app in a sandbox. The build context is this directory only: the SDK is vendored in `vendor/opentruffle-app`.
- **Without Podman**, a local path (or anything in dev mode) runs `foreground.command` and `background.command` as plain processes on the host, with `cwd` set to this directory. Git URLs always need Podman outside dev mode.

## Make it yours

1. Change `bundle_id`, `name` and `description` in `opentruffle.app.yaml`.
2. Rename the `hello_app` package. Update both commands in the manifest and the Containerfile to match.
3. Add tools with `@app.tool`. Use `read_only=True` for tools that change nothing; every other tool follows the connection's permission level.

The reference for the manifest, environment variables, the JSONL protocol, OAuth and secrets is `docs/app-sdk.md`.
