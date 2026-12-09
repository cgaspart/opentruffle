---
name: opentruffle-api
description: Call an opentruffle box directly - the OpenAI-compatible API (/v1/chat/completions, /v1/embeddings), the MCP server at /mcp for Claude Code or Codex, `ot infer` with /mcp tools, and the authenticated HTTP API under /api with its SSE event stream.
---

# Calling the opentruffle box directly

Every endpoint takes an API key as `Authorization: Bearer <key>`. Keys come from Settings →
Account → API keys or `ot keys create <label> --scope …`. The scopes are:

| Scope | Grants |
|-------|--------|
| `infer` | `/v1/*` (and the `/if2/v1/*` alias) |
| `mcp` | the MCP server at `/mcp` |
| `shortcuts` | `/api/shortcuts/*` (iOS Shortcuts) |
| `api` | the HTTP API under `/api` (conversations, threads, memory, approvals, read-only status/settings) |
| `admin` | privileged and mutating routes (settings, secrets, devices, API keys, apps, connections, profiles, air-gap, remote, backups, restore, reset, updates, logs, browser profiles, sandbox tools, Dream, long jobs) |

Base URLs: `http://127.0.0.1:7300` on the box, `https://opentruffle.local:7443` on the LAN (trust
the box's CA, `/etc/opentruffle/tls/ca.crt`), or `https://<name>.<tailnet>.ts.net` over Tailscale.

## OpenAI-compatible API (no memory, no agent)

```sh
curl -s "$OT_URL/v1/chat/completions" -H "Authorization: Bearer $OT_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Translate to German: good morning"}],"reasoning":{"enabled":false}}'
```

- `GET /v1/models`, `POST /v1/chat/completions` (streaming, tools, images), `POST /v1/embeddings`.
- `reasoning: {"enabled": bool}` turns the model's thinking on or off. Streamed thinking arrives as
  `delta.reasoning_content`.
- Any OpenAI SDK works with `base_url = "$OT_URL/v1"` and the key as `api_key`.
- These calls go to the same engine as the assistant and share its slots. A 503 means the
  engines are loading or switching profiles, so retry.

The CLI wraps this as `ot infer`:

```sh
ot infer "translate to German: good morning"
git diff | ot infer --system "Review this diff. Be brief." --json    # {ok, text, reasoning, usage, …}
ot infer --mcp "what do you remember about Sam?"                     # the model may call the box's MCP tools
ot infer --attach chart.png "what does this chart show?" --json   # images: local png, jpeg, gif, bmp (or data: URL)
ot infer                                                             # REPL: /mcp, /attach, /reset, /system, /reasoning on|off
```

Images go out as inline `data:` `image_url` parts (local `png`, `jpeg`, `gif` or `bmp` files, at
most 8 per message and 20 MiB each; `/v1/chat/completions` rejects remote `http(s)` image URLs to
prevent server-side fetches); `--attach` repeats. In the REPL, `/attach <file>` adds an image to
the next message, `/attach` lists them, `/detach` drops them, and `/temperature` and `/max-tokens`
set the sampling.

## MCP server (`/mcp`)

Streamable HTTP, stateless, MCP protocol `2025-11-25` (also accepts `2025-06-18` and
`2025-03-26`), scope `mcp`.
Its tools are `convo_send`, `convo_history`, `memory_search`, `memory_write`, `home_cards` and
`schedule_create`. Call `tools/list` for their exact input schemas.

Claude Code:

```sh
claude mcp add --transport http opentruffle "$OT_URL/mcp" --header "Authorization: Bearer $OT_API_KEY"
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.opentruffle]
url = "https://box.tail1234.ts.net/mcp"
bearer_token_env_var = "OT_API_KEY"
```

`convo_send` runs a full agent turn (memory, apps, approvals) like `ot convo` and waits up to
`timeout_s` seconds (default 60 s, max 120 s). Use `ot convo --json` for long tasks or when you
need run ids, tool calls and approvals.

## HTTP API (`/api`)

The route table is the source of truth: `packages/shared/src/api.ts` (paths, auth, zod request
and response schemas). Errors use one envelope, `{"error": {"code", "message", "details"?}}`.
The useful routes:

| Route | Purpose |
|-------|---------|
| `GET /api/auth/status` | `{setup_complete, authenticated}` (no auth) |
| `POST /api/threads/:id/messages` `{text, mode?, attachment_ids?}` | send; returns `{node_id, run_id}` (202) |
| `GET /api/runs/:id/events` | SSE for one run: `run.status`, `node.created`, `node.delta`, `node.completed`, `approval.created`; ends after a final status |
| `GET /api/threads/:id/nodes?before=&limit=` | messages, tool calls and results |
| `POST /api/approvals/:id` `{decision: approve\|reject, note?}` | decide an approval |
| `GET /api/events` | the box-wide SSE stream (`Last-Event-ID` replays) |
| `GET /api/system/status` | engines, profile, memory, Dream, air-gap |
| `POST /api/shortcuts/ask` `{text}` | ask and wait up to 60 s for `{text}` |

SSE frames look like `id: <seq>`, `event: <type>`, `data: <json>`. Thread ids: `0` is main, `-1` is
bulletin, `-2` is system, and positive ids are side chats and card threads.
