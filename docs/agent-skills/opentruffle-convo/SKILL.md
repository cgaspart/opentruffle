---
name: opentruffle-convo
description: Talk to the assistant on an opentruffle box from a script or coding agent with `ot convo --json` - send a message, wait for the run, read the answer, tool calls, citations and pending approvals, and handle exit codes 0/1/2/3/75/124/130.
---

# Talking to the opentruffle assistant

`ot convo` sends a message to a thread on the box and waits for the agent's run to finish. The
agent there has the user's memory, apps and tools, so ask it things only it can answer (the user's
email, calendar, notes, home) or that should be remembered. For plain model calls with no memory
use `ot infer` (see `opentruffle-api`).

Prerequisite: `ot whoami` exits 0. If it exits 3, ask the user to run `ot login` (see
`docs/agent-skills/README.md`).

## One-shot JSON

```sh
ot convo --json --timeout 300 "What's on my calendar tomorrow?"
echo "Summarise this for Sam: $(cat notes.md)" | ot convo --json
ot convo --json --thread 12 --attach report.pdf "What are the three main risks?"
```

The message comes from the arguments, or from stdin when no arguments are given. The command
prints one JSON document:

```json
{
  "ok": true,
  "status": "ok",
  "exit_code": 0,
  "thread_id": 0,
  "run_id": "01JF…",
  "node_id": 4211,
  "text": "Tomorrow you have …",
  "answer_node_id": 4215,
  "tool_calls": [
    {"id": "call_1", "name": "calendar.list_events", "args": {"day": "2026-12-09"}, "result": "…", "is_error": false}
  ],
  "citations": [],
  "approvals": [],
  "error": null,
  "wall_ms": 8412
}
```

`status` is one of `ok`, `error`, `interaction_required`, `interrupted`, `timeout`,
`fence_lost`. `--thinking` adds a `thinking` field with the model's reasoning. Read `text` for
the answer (`jq -r .text`). In `tool_calls`, `result` is the tool's structured result when it
returned one, else its text output.

If the box loses its inference engine mid-run, core retries the run once by itself under a new
run id. `ot` follows the retry and reports its outcome: `run_id` is then the retry's, and
`retried_from` lists the lost run.

## Exit codes and what to do

| Exit | `status` | Meaning | Next step |
|------|----------|---------|-----------|
| 0 | `ok` | answered | use `text` |
| 1 | `error` | the run failed | report `error` |
| 1 | `fence_lost` | the engine was lost and core's automatic retry failed too | **do not resend** (core already retried); report it and check `ot doctor` |
| 2 | | bad arguments | fix the command |
| 3 | | not logged in, key rejected or lacks the `api` scope | ask the user for `ot login` |
| 75 | `interaction_required` | **the run is paused on an approval** | see below |
| 75 | | box unreachable or engines loading (503/429) | wait 10–30 s and retry |
| 124 | `timeout` | `--timeout` elapsed, or the run hit its own limit | `ot convo wait <run_id> --thread <thread_id> --json` |
| 130 | `interrupted` | interrupted (Ctrl-C, or someone pressed stop) | |

The default `--timeout` is 900 s. On a timeout the run keeps going on the box unless you add
`--interrupt-on-timeout`.

## Approvals (exit 75, `status: "interaction_required"`)

Tools that write (send an email, buy something, change a device) can need the user's approval.
The run then pauses and the document lists what is waiting:

```json
"approvals": [{"id": "apr_7", "tool": "gmail.send", "args": {"to": "sam@example.com"}, "reason": "Sends an email", "state": "pending"}]
```

Do not approve on your own. Show the user the tool, the arguments and the reason, and only if
they say yes:

```sh
ot approvals approve apr_7 --wait --json          # resumes the run and waits for its answer
ot approvals reject apr_7 --note "not now" --json # the model sees the note
```

With `--wait`, the result is the run's next outcome, the same JSON document as above. It exits
75 again only if the run pauses on another approval (listed in `approvals`).

The user can also approve on their phone. To wait for that, run
`ot convo wait <run_id> --thread <thread_id> --json`: it keeps waiting while the run is paused
on the approvals that are already pending, and exits 75 only for a new one
(`--return-on-approval` exits 75 at once while the run is paused).

## Threads

- `main` (id 0) is the user's main conversation. Prefer a side chat for agent work, so the
  user's main thread stays clean: `ot convo new "Release notes" --json` prints `{"thread": {"id": 57, …}}`,
  then use `--thread 57`.
- `ot convo threads --json`, `ot convo history --thread 57 --limit 20 --json`.
- `ot convo search "invoice from acme" --json` searches all conversations.
- `--mode queue` waits for the thread's current run, `--mode steer` redirects it.
- `--no-wait` returns at once with `{"status": "accepted", "run_id": …}`; collect later with
  `ot convo wait`.
- `ot convo interrupt --thread 57` stops a running answer.
- `ot convo rename 57 "Release notes v2" --json`, `ot convo hide 57` (hidden from the list, kept)
  and `ot convo restore 57`. `ot convo threads --all --json` includes hidden threads. Main cannot
  be hidden.
- `ot convo reset --thread 57` starts the thread's context fresh (history kept).
  `--hard` also deletes the history and needs `--yes` without a terminal. Only do this when the user asks.

## Interactive use

`ot convo` with no message on a terminal opens a REPL (`/help` lists `/thread`, `/main`, `/new`,
`/threads [all]`, `/rename`, `/hide`, `/restore`, `/history`, `/approve`, `/reject`,
`/interrupt`, `/reset`, `/thinking`). Agents should use the JSON form.
