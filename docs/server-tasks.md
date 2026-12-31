# Server tasks

Ask in Main or a side chat for work on the machine running OpenTruffle. Give the
agent the outcome you want and any paths or constraints that matter.

> In /srv/reports, find the script that builds the weekly report, change the output
> to CSV, run it against the sample data and tell me how many rows it produced.

The assistant delegates the goal to a local background agent. You can continue
chatting or close the browser. The task card shows the current command, output,
questions and final result. Expand the steps to see what happened. Reopen a
card from **Settings → Permissions → Server tasks → Recent tasks**.

When a delegated task finishes, the assistant replies in the chat that started it.
If the chat is busy, the reply waits its turn. After a failed step, the worker
gets a chance to correct the problem within the same approved task. If it
cannot finish, the assistant reports the failure and the next step. A question
on the card still needs your answer. Stopping a task or resetting the chat
suppresses the follow-up. Standalone CLI and API tasks keep their results on
the card and in the task detail.

## Choosing access

| Setting | What happens |
| --- | --- |
| Ask once per task (default) | Review the proposed goal. **Allow task** authorizes the worker to choose and run all the commands needed for that goal. **Decline** prevents execution. |
| Automatic | When chat delegates, the worker gets your original message, without chat history or the assistant's rewritten goal. Include paths and constraints in that message. Direct owner API and CLI requests use the goal you supply. |
| Off | Stops open tasks and prevents new ones. |

These permissions are separate from connected accounts. A signed-in owner or
an admin API key can start and control tasks. Private chats, ordinary API keys,
MCP, Shortcuts, apps and scheduled runs cannot delegate. Air-gap mode stops
open tasks and blocks new tasks because Bash can reach the network.

**Allowing a task gives a model real shell access.** Commands run as the
OpenTruffle service account, with its filesystem and network access. The goal
guides the model. The OS enforces permissions. A mistaken command or a malicious
instruction in a file can cause damage. The checks for obvious disk wipes and
protected OpenTruffle paths are best-effort accident prevention. Do not rely on
them to isolate the shell from anything the service account can access.

Prefer a non-root service account. Software installs can use local package
managers and writable destinations. System-wide changes may require an
administrator. Shell sessions are noninteractive. If the task needs a login or
a privileged step, do that outside chat and reply to the task card to resume.
Keep passwords and other secrets out of task goals and replies.

## Stopping and undoing

- **Stop task** cancels the worker and signals its active Bash process group.
  **Stop all tasks** cancels all open tasks. Switch to **Off** to also prevent
  new ones. Detached processes and services started by a command may outlive it.
- **Undo** appears on changes made through the file tools after the task stops.
  Undo multiple changes to the same file in reverse order. It checks the current
  content and permissions before restoring a backup or removing a created file.
  A file recreated after deletion is left alone. New directories remain in place.
- Shell commands, package installs and service changes have no automatic rollback.
  Review the steps after a stop or interruption. A restart marks interrupted
  workers failed to avoid replaying a command that might have taken effect.
  Queued work and pending questions or approvals survive a restart.

## CLI

Use an owner login or admin key against the intended box. Task and step IDs
are shown by `list` and `show`.

```sh
ot tasks start "Check which filesystem is low on space and list the largest directories"
ot tasks list
ot tasks show TASK_ID
ot tasks approve TASK_ID
ot tasks answer TASK_ID QUESTION_ID "Use /srv/reports"
ot tasks stop TASK_ID
ot tasks undo TASK_ID STEP_ID
ot tasks stop-all
ot tasks policy ask
```

## How it works

The main assistant has `server_task_start`, `server_task_status` and
`server_task_stop`. Core captures the initiating sender and checks ownership
again on task routes. Each task runs its own tool loop on the job queue. Up
to three workers can be active, with the shared inference slot leased only
while generating a response. Each worker sees the result of its last action
before it chooses what to do next. A task can make up to 100 tool calls.

- `shell` runs a fresh Bash process with a selected environment and an optional
  working directory. Commands default to one hour and can request up to four.
- `file_list`, `file_read`, `file_search`, `file_write`, `file_edit` and
  `file_delete` use absolute paths. File changes support regular UTF-8 files
  up to 2 MiB. Edits use exact matches and writes use a temporary file and
  rename. Use Bash for binary files or larger transfers.
- `ask_user` saves a question and releases the worker. The reply resumes the
  same task with a bounded record of earlier steps.

Task goals, questions, answers, step previews, file diffs and results are stored
locally in SQLite. Live output streams to owner clients. Common credential
patterns are masked on a best-effort basis. Original file backups under
`<data_dir>/server-task-backups/` are plaintext with mode `0600` and may
contain secrets. Treat both the database and that directory as sensitive.
For chat delegations, a short worker report and the assistant's reply become
part of the conversation history. Step logs and backups stay separate.
