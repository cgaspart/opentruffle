# Server tasks with sub-agents

**Architecture and implementation · Linux desktop and appliance first**

Give each server request its own background task. The chat assistant delegates the work, stays available
and reports the verified outcome. A sub-agent can inspect the machine, choose steps, recover from ordinary
errors and check its work. A local service decides which changes those steps may make.

**Target experience** — After one-time setup, routine requests need zero extra confirmations. A new system
change should normally need one decision covering the whole task. Ask again only if the effect changes
materially. Signing in to an external service is a separate step.

## What the owner sees

| Request | What happens automatically | When to interrupt |
| --- | --- | --- |
| “Download the latest Mistral model” | Resolve the latest compatible release from trusted sources, check space, download in the background, verify and show the saved path. Keep the current model running. | A license or sign-in is required, the download exceeds the owner's budget, or the choice of model would substantially change the result. |
| “Set up Tailscale” | Inspect the install and network state. Show one plan covering any missing package, service startup and connection. Skip work already done. | Confirm new system or network changes together. Show a sign-in link if needed and resume automatically. Share OpenTruffle over the tailnet only if requested or selected in that plan. |
| “Create a config for this project and fix the build” | Read and patch files in the chosen project, run checks in an isolated environment, show the diff and offer Undo. | The change needs a different folder, host credentials, privileged configuration or a system install outside the approved plan. |

A single Convo card follows the task. For example, **Downloading Mistral · 8.2 of 15 GB · Stop**. Expand
it for the source, steps, files changed and verification. Closing the app leaves the task running.
Reopening it restores the card. Notify on completion, failure or a decision. A failure says what changed,
what remains and which recovery actions are available.

## One permission decision per outcome

Add **Settings → Permissions → Server tasks**, initially off. On first use, offer to enable it inline.
Recommend automatic managed downloads with a storage budget and optional project folders. Leave system
changes on **Ask once per task**. Let owners remember specific repeatable actions, such as updating a
named package from an already trusted repository. Show and revoke these choices in the same panel.

1. **Start from a trusted request.** Capture the authenticated sender and exact initiating message at the
   server boundary. The assistant can propose a task. Only a signed-in owner request or an explicitly
   authorized admin client can grant access. For automatic execution, resolve the action and target from
   that request alone against a saved policy. If the match is ambiguous, show the proposed effect once.
2. **Inspect first.** Permit a small set of non-sensitive checks such as platform, free space, package
   presence, service state and model inventory. Find likely dependencies and conflicts before asking. Keep
   arbitrary files, logs and environment variables out of this inspection.
3. **Approve a bounded plan.** If the saved policy covers every step, proceed. Otherwise display the
   actual package and source, paths or proposed diff, services affected, network exposure and expected
   size or downtime. Offer **Allow this task** and **Cancel**. Record the owner, task ID, approved
   operations and targets, constraints, expiry and policy version. The worker receives a task ID. It
   cannot grant permissions to itself.
4. **Continue within the plan.** Checks, retries, verification and agreed recovery use the same
   permission. A different repository, a new privileged target, public exposure, destructive cleanup or a
   change to the running model requires a separate decision unless explicitly covered. Show only the
   difference. Refusal ends that branch.
5. **End access.** Stop, revocation, completion or expiry invalidates the grant for every child. A new
   message, queued follow-up or unrelated task gets no inherited authority. A request to change the goal
   creates a revised plan.

Never use the model's reading of a webpage, installer output, retrieved memory or another agent's message
as authorization. An approved task must not become permission for arbitrary shell commands. This follows
[OWASP's guidance on excessive agency](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/).

**Why check the sender first?** Today [MCP](../packages/server/src/mcp.ts) and
[Shortcuts](../packages/server/src/shortcuts.ts) can send messages through the same agent entry point as
Convo. A `user` run trigger alone does not authenticate the owner. Ordinary API keys can also reach the
generic approval route under the current [route contract](../packages/shared/src/api.ts) and
[middleware](../packages/server/src/auth/middleware.ts). Use owner-authorized routes for machine
decisions. Keep existing application permissions independent.

## How delegation works

- **Chat starts the task.** Add a `server_task_start` tool in Main and side chats. Core attaches the
  trusted request, persists the task and returns its ID immediately. Add status and stop actions in Convo
  and the CLI. Keep active tasks discoverable across chats. Private chats, schedules, apps and
  self-authored tools have no implicit host authority.
- **A coordinator spawns a focused sub-agent.** Start with one worker per task using the existing local
  model and a separate context containing the goal, constraints, relevant machine facts and sanitized
  results. Give it only the task's tools. The coordinator can later split independent work among sibling
  agents. Children can only narrow the parent's permissions and share its budget. Start with one level of
  delegation.
- **Use the model only when judgment helps.** Lease the worker slot for planning, diagnosing a failure or
  interpreting verification. Release it before waiting on a download, package manager, approval or login.
  Routine workflows run as ordinary code and can continue while inference is busy. A half-hour download
  never occupies the Main conversation or depends on its ten-minute run timer.
- **Serialize conflicting changes.** Lock each affected resource, such as the package manager, service,
  destination file or active engine. Let unrelated reads and downloads overlap within disk, bandwidth and
  concurrency budgets. Reserve free space for the system and database.
- **Persist each step.** Store task and parent IDs, source message, plan revision, grant reference,
  status, step IDs, checkpoints and redacted results. Use the existing SQLite queue for execution. The
  lifecycle is `queued → inspecting → waiting for approval if needed → running → verifying → done`.
  Waiting for sign-in, failure, cancellation and uncertain outcomes must be explicit states.
- **Recover by inspecting reality.** Before a write, record the intended effect and a unique operation ID.
  On restart or lease loss, check whether it already happened. Resume partial downloads and skip completed
  installs. If a change cannot be verified, pause and report uncertainty. Queue retries alone cannot
  prevent duplicate host effects.

For example, “Install Tailscale and download Mistral” creates one parent with two children. The download
can begin under the saved policy while the setup worker waits for login. The download worker can write
only to its reserved model destination. The setup worker can manage only the named package and service.
Cancelling the parent stops both. If one fails, report each outcome separately.

## The host boundary

Put a small local executor between workers and the operating system. Recheck the live grant, task state
and exact operation at execution time. Use direct program arguments and typed operations for common work.
Keep secrets in the existing credential flow. Restrict command output, redact credentials and keep raw
logs out of chat memory, Dream and notifications.

| Operation | Execution and recovery |
| --- | --- |
| File creation and edits | Resolve paths within a granted folder using file descriptors. Refuse symlink escapes. Check the original version before writing, preserve permissions, validate configuration and replace atomically. Keep a protected backup. Undo only if the file still matches the worker's version. |
| Software and services | Prefer project-local installs. For system work, use a small privileged helper with fixed operations, trusted repositories and exact package or service identifiers. Treat adding a package source as a new decision. Check service health afterwards. Explain any change that cannot be safely undone. |
| Custom commands | Run builds and scripts under a separate restricted identity with only the task directory mounted and approved network access. Keep the core database, vault, service sockets and privileged helpers inaccessible. Offer an explicit advanced path for an exact unsandboxed command when needed. Never provide a reusable root shell. |

**Stop** prevents new steps, cancels transfers and terminates isolated child processes. If a package
transaction cannot safely stop midway, show “Stopping after the current package finishes” and reconcile
the result. Disabling server tasks revokes pending grants and stops active work. Air-gap mode blocks
outgoing internet operations and cancels active internet transfers.

**Protect access to the server.** Before changing an active remote route, preserve the current
configuration and arrange an independent timed rollback. Cancel the rollback only after verifying
connectivity over the intended route. If recovery is unavailable, explain the risk and require a local
recovery path before replacing the owner's only connection.

## First two workflows

**Mistral download.** The current [model registry](../packages/inference/src/registry.ts) pulls
[predefined profiles](../packages/inference/src/profiles.ts). Add discovery and a separate inventory for
other models. Resolve “latest” at request time using release metadata, the user's preferred model family,
supported formats and hardware. Display the exact model, quantization, publisher and size. Pin the [full
repository revision](https://huggingface.co/docs/huggingface_hub/guides/download) before transferring.
Reuse partial files, progress and integrity checks. Publish only verified files. If the newest release is
incompatible, explain the choice before substituting a materially different model. Loading weights or
restarting inference is a separate operation.

**Tailscale setup.** Reuse [the existing remote service](../packages/server/src/system.ts) and [installer
logic](../deploy/lib/packages.sh). Separate joining the network from sharing OpenTruffle. The current
`setRemote(true)` also configures [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve),
which makes the local service reachable on the tailnet. Split out connection-only setup. Preserve existing
routes and operator settings. Present login or HTTPS enrollment through a trusted user-action card. Verify
node status and, if requested, the exact Serve route. Report which checks passed. Never infer public
exposure or a firewall change from “set up Tailscale”.

## Implementation order and release checks

1. **Owner authorization and model downloads.** Add contracts in [shared](../packages/shared/src), task
   tables and orchestration in [agent](../packages/agent/src), and wiring in [server
   core](../packages/server/src/core.ts). Extend the [permission
   gate](../packages/agent/src/tools/gate.ts) and [approval
   UI](../packages/web/src/views/convo/ApprovalInline.tsx). Reuse [job leases and
   cancellation](../packages/kernel/src/jobs.ts), [worker slots](../packages/agent/src/slots.ts) and the
   [long-job reporting pattern](../packages/agent/src/long-jobs.ts). Prove an interrupted download
   resumes, survives a restart, verifies the file and leaves chat and the serving model available.
2. **Tailscale setup.** Extend the [sign-in flow](../packages/agent/src/user-actions.ts). Add a narrowly
   defined helper following the [existing polkit pattern](../deploy/polkit/50-opentruffle.rules). Verify
   one decision covers install through health check, already configured systems are unchanged, and login
   resumes the same task.
3. **Project files and general installs.** Add scoped editing, validation, backup, isolated builds and
   named package operations. Test concurrent edits, disk exhaustion, failed validation, rollback,
   cancellation and package lock contention on disposable Linux systems.
4. **Expand delegation after the boundaries hold.** Add parallel sibling tasks, saved recurring
   permissions and advanced commands. Test that a malicious tool result, a forged child task, a stale
   grant or a new chat cannot expand the approved effects.

**Release checks for every phase.** Test owner authorization on creation, approval, scope changes,
cancellation and sensitive task details. Include forged messages, attempts to steer an active task, and a
policy change between approval and execution. Count confirmation prompts in end-to-end tests. A repeat
download within budget must need zero, and a first Tailscale setup must need at most one OpenTruffle
decision for the agreed changes.
