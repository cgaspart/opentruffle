import { readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { type Approval, ApprovalState, type Node, type SendMode, type Thread } from '@opentruffle/shared';
import { type Args, bool, type Command, intOption, list, requirePositional, str } from '../command.js';
import type { Ctx } from '../context.js';
import { CliError, EXIT, errorMessage, UsageError } from '../exit.js';
import type { ApiClient } from '../http/client.js';
import { formatTime, stripMarks, table, truncate } from '../output.js';
import {
  completeRunApprovals,
  exitCodeForRun,
  fetchRunNodes,
  parseThreadId,
  type RunEvent,
  type RunOutput,
  summarizeRun,
  type WaitStatus,
  waitForRun,
} from './run-wait.js';

/** Default wait: the agent's own wall-clock limit is 10 min (AGENT_LIMITS.wallClockMs) plus queueing. */
export const DEFAULT_TIMEOUT_S = 900;

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.heic': 'image/heic',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
};
export const mimeFor = (file: string) => MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';

/** The `--json` document of a convo run (documented in docs/agent-skills/opentruffle-convo). */
export interface ConvoResult extends RunOutput {
  ok: boolean;
  status: WaitStatus | 'accepted';
  exit_code: number;
  thread_id: number;
  run_id: string;
  node_id: number;
  error: string | null;
  wall_ms: number;
  /** Fence-lost runs core retried (§4.1); `run_id` is then the retry's. Absent without a retry. */
  retried_from?: string[];
}

const STATUS_FOR_JSON: Partial<Record<WaitStatus, string>> = { cli_timeout: 'timeout', cli_interrupted: 'interrupted' };

/** Streams a run to the terminal: answer text on stdout, thinking/tool activity on stderr. */
class StreamPrinter {
  private readonly printed = new Map<number, string>();
  private lastNode: number | null = null;
  private progress = new Map<number, string>();

  constructor(
    private readonly ctx: Ctx,
    private readonly showThinking: boolean,
  ) {}

  onEvent = (e: RunEvent): void => {
    if (e.type === 'node.delta') {
      const p = e.payload as { node_id: number; channel: string; delta: string };
      if (p.channel === 'text') {
        this.text(p.node_id, (this.printed.get(p.node_id) ?? '') + p.delta);
      } else if (p.channel === 'thinking' && this.showThinking) {
        this.ctx.io.stderr.write(p.delta);
      } else if (p.channel === 'progress' && this.progress.get(p.node_id) !== p.delta) {
        this.progress.set(p.node_id, p.delta);
        this.ctx.err(`  … ${p.delta}`);
      }
    } else if (e.type === 'node.created') {
      const n = (e.payload as { node: Node }).node;
      if (n.kind === 'tool_call') {
        const name = (n.data as { name?: string } | null)?.name ?? 'tool';
        this.ctx.err(`  → ${name}`);
      } else if (n.kind === 'action') {
        const label = (n.data as { label?: string } | null)?.label;
        if (label) this.ctx.err(`  → ${label}`);
      }
    } else if (e.type === 'approval.created') {
      const a = (e.payload as { approval: Approval }).approval;
      this.ctx.err(`  ! approval needed for ${a.tool}${a.reason ? `: ${a.reason}` : ''} (id ${a.id})`);
    }
  };

  private text(nodeId: number, full: string): void {
    const before = this.printed.get(nodeId) ?? '';
    if (this.lastNode !== null && this.lastNode !== nodeId && before === '') this.ctx.io.stdout.write('\n\n');
    if (full.startsWith(before)) this.ctx.io.stdout.write(full.slice(before.length));
    else this.ctx.io.stdout.write(full);
    this.printed.set(nodeId, full);
    this.lastNode = nodeId;
  }

  /** Print whatever of the final answer the stream did not deliver (e.g. after a reconnect). */
  finish(out: RunOutput): void {
    if (out.answer_node_id !== null && out.text) {
      const before = this.printed.get(out.answer_node_id) ?? '';
      if (before !== out.text) this.text(out.answer_node_id, out.text);
    }
    if (this.lastNode !== null) this.ctx.io.stdout.write('\n');
  }
}

export interface SendOptions {
  threadId: number;
  text: string;
  mode: SendMode;
  attachments: string[];
  replyTo?: number;
  timeoutMs: number;
  wait: boolean;
  interruptOnTimeout: boolean;
  thinking: boolean;
  json: boolean;
}

async function uploadAttachments(ctx: Ctx, client: ApiClient, files: string[]): Promise<string[]> {
  if (!files.length) return [];
  const uploads = files.map((f) => {
    const path = resolve(ctx.deps.cwd, f);
    try {
      if (!statSync(path).isFile()) throw new Error('not a file');
      return { name: basename(path), mime: mimeFor(path), data: readFileSync(path) };
    } catch (err) {
      throw new CliError(`cannot read attachment ${f}: ${errorMessage(err)}`, EXIT.usage);
    }
  });
  const res = await client.upload(uploads);
  return res.attachments.map((a) => a.id);
}

/** Send a message and (unless --no-wait) wait for the run; returns the exit code. */
export async function sendAndWait(ctx: Ctx, client: ApiClient, o: SendOptions): Promise<number> {
  const started = ctx.deps.now();
  const attachmentIds = await uploadAttachments(ctx, client, o.attachments);
  const sent = await client.call('POST /threads/:id/messages', {
    params: { id: o.threadId },
    body: {
      text: o.text,
      attachment_ids: attachmentIds,
      mode: o.mode,
      ...(o.replyTo !== undefined ? { reply_to: o.replyTo } : {}),
    },
  });
  if (!o.wait) {
    const doc = {
      ok: true,
      status: 'accepted' as const,
      exit_code: EXIT.ok,
      thread_id: o.threadId,
      run_id: sent.run_id,
      node_id: sent.node_id,
    };
    if (o.json) ctx.printJson(doc);
    else
      ctx.out(
        `sent (run ${sent.run_id}, node ${sent.node_id}); follow it with: ot convo wait ${sent.run_id} --thread=${o.threadId}`,
      );
    return EXIT.ok;
  }
  return followRun(ctx, client, {
    threadId: o.threadId,
    runId: sent.run_id,
    nodeId: sent.node_id,
    timeoutMs: o.timeoutMs,
    interruptOnTimeout: o.interruptOnTimeout,
    thinking: o.thinking,
    json: o.json,
    started,
  });
}

export interface FollowOptions {
  threadId: number;
  runId: string;
  nodeId: number;
  timeoutMs: number;
  interruptOnTimeout: boolean;
  thinking: boolean;
  json: boolean;
  started: number;
  /** Keep waiting while the run is parked on approvals being decided (see WaitOptions). */
  throughApprovals?: boolean;
  expectApprovals?: string[] | 'current';
}

/** Wait for a run, print it (streaming or JSON) and map its outcome to an exit code. */
export async function followRun(ctx: Ctx, client: ApiClient, o: FollowOptions): Promise<number> {
  const printer = o.json ? null : new StreamPrinter(ctx, o.thinking);
  let wait = await ctx.deps.interrupts.scope((signal) =>
    waitForRun(client, {
      threadId: o.threadId,
      runId: o.runId,
      signal,
      timeoutMs: o.timeoutMs,
      sinceNodeId: o.nodeId,
      sleep: ctx.deps.sleep,
      ...(o.throughApprovals ? { throughApprovals: true } : {}),
      ...(o.expectApprovals ? { expectApprovals: o.expectApprovals } : {}),
      ...(printer ? { onEvent: printer.onEvent } : {}),
    }),
  );
  if (!o.json && wait.retriedFrom.length) {
    ctx.err(`(the engine was lost mid-run; core retried it as run ${wait.runId})`);
  }
  if (wait.status === 'cli_interrupted' || (wait.status === 'cli_timeout' && o.interruptOnTimeout)) {
    const why = wait.status;
    try {
      await client.call('POST /threads/:id/interrupt', { params: { id: o.threadId } });
      if (!o.json)
        ctx.err(why === 'cli_interrupted' ? '\n^C interrupting the run…' : '\ntimed out; interrupting the run…');
      const settled = await waitForRun(client, {
        threadId: o.threadId,
        runId: wait.runId,
        timeoutMs: 10_000,
        sinceNodeId: o.nodeId,
        sleep: ctx.deps.sleep,
        followRetry: false,
      });
      if (settled.status !== 'cli_timeout') {
        for (const [k, v] of wait.approvals) if (!settled.approvals.has(k)) settled.approvals.set(k, v);
        wait = {
          ...settled,
          retriedFrom: wait.retriedFrom,
          status: why === 'cli_timeout' ? 'cli_timeout' : settled.status,
        };
      }
    } catch (err) {
      ctx.verbose(`interrupt failed: ${errorMessage(err)}`);
    }
  }
  let output: RunOutput;
  try {
    const nodes = await fetchRunNodes(client, o.threadId, wait.runId, o.nodeId);
    try {
      await completeRunApprovals(client, wait.runId, nodes, wait.approvals);
    } catch (err) {
      ctx.verbose(`could not fetch the run's approvals: ${errorMessage(err)}`);
    }
    output = summarizeRun(nodes, wait.approvals);
  } catch (err) {
    ctx.verbose(`could not fetch the run's nodes: ${errorMessage(err)}`);
    output = summarizeRun([], wait.approvals);
  }
  const exit = exitCodeForRun(wait.status);
  if (o.json) {
    const doc: ConvoResult = {
      ok: exit === EXIT.ok,
      status: (STATUS_FOR_JSON[wait.status] ?? wait.status) as WaitStatus,
      exit_code: exit,
      thread_id: o.threadId,
      run_id: wait.runId,
      node_id: o.nodeId,
      ...output,
      thinking: o.thinking ? output.thinking : '',
      error: wait.error,
      wall_ms: ctx.deps.now() - o.started,
      ...(wait.retriedFrom.length ? { retried_from: wait.retriedFrom } : {}),
    };
    if (!o.thinking) delete (doc as Partial<ConvoResult>).thinking;
    ctx.printJson(doc);
    return exit;
  }
  printer?.finish(output);
  switch (wait.status) {
    case 'ok':
      break;
    case 'interaction_required':
      for (const a of output.approvals) {
        ctx.err(`waiting for approval ${a.id}${a.tool ? ` (${a.tool})` : ''}: ot approvals approve ${a.id}`);
      }
      if (!output.approvals.length) ctx.err('the run is waiting for your input');
      break;
    case 'cli_timeout':
      ctx.err(
        `timed out after ${Math.round(o.timeoutMs / 1000)} s; the run continues: ot convo wait ${wait.runId} --thread=${o.threadId}`,
      );
      break;
    case 'cli_interrupted':
    case 'interrupted':
      ctx.err('interrupted');
      break;
    case 'fence_lost':
      ctx.err(
        `run fence_lost${wait.error ? `: ${wait.error}` : ''} (core retries a lost run once by itself; do not resend the message)`,
      );
      break;
    default:
      ctx.err(`run ${wait.status}${wait.error ? `: ${wait.error}` : ''}`);
  }
  return exit;
}

function sendOptions(ctx: Ctx, a: Args, text: string, threadId: number): SendOptions {
  const mode = (str(a, 'mode') ?? 'send') as SendMode;
  if (!['send', 'queue', 'steer'].includes(mode)) throw new UsageError(`--mode must be send, queue or steer`);
  const timeout = intOption(a, 'timeout', { min: 1 }) ?? DEFAULT_TIMEOUT_S;
  const replyTo = intOption(a, 'reply-to', { min: 1 });
  return {
    threadId,
    text,
    mode,
    attachments: list(a, 'attach'),
    ...(replyTo !== undefined ? { replyTo } : {}),
    timeoutMs: timeout * 1000,
    wait: !bool(a, 'no-wait'),
    interruptOnTimeout: bool(a, 'interrupt-on-timeout'),
    thinking: bool(a, 'thinking'),
    json: ctx.json,
  };
}

const SEND_OPTIONS = {
  thread: { type: 'string', value: '<id>', description: 'thread id, or main (default), bulletin, system' },
  mode: { type: 'string', value: '<mode>', description: 'send (default), queue (after the current run) or steer' },
  attach: { type: 'string', multiple: true, value: '<file>', description: 'attach a file' },
  'reply-to': { type: 'string', value: '<node>', description: 'reply to a node id' },
  timeout: {
    type: 'string',
    value: '<seconds>',
    description: `stop waiting after this long (default ${DEFAULT_TIMEOUT_S})`,
  },
  'interrupt-on-timeout': { type: 'boolean', description: 'interrupt the run when --timeout elapses' },
  'no-wait': { type: 'boolean', description: 'return as soon as the message is accepted' },
  thinking: { type: 'boolean', description: 'show (or include in JSON) the reasoning' },
} as const satisfies Command['options'];

async function runSend(ctx: Ctx, a: Args): Promise<number> {
  const threadId = parseThreadId(str(a, 'thread'));
  let text = a.positionals.join(' ').trim();
  if (!text && !ctx.io.stdinIsTTY) text = (await ctx.io.readStdin()).trim();
  if (!text) {
    if (ctx.json || !ctx.io.stdinIsTTY) throw new UsageError('missing message (pass it as an argument or on stdin)');
    return repl(ctx, a, threadId);
  }
  const client = ctx.client();
  return sendAndWait(ctx, client, sendOptions(ctx, a, text, threadId));
}

const REPL_HELP = `Commands:
  /help                 this help
  /main                 switch to the Main thread
  /thread <id>          switch thread (main, bulletin, or an id)
  /threads [all]        list threads (all: include hidden ones)
  /new [title]          start a side chat and switch to it
  /rename <title>       rename the current thread
  /hide [id]            hide a side chat (default: the current one; back to Main)
  /restore <id>         bring back a hidden thread and switch to it
  /history [n]          show the last n messages
  /interrupt            stop the thread's running answer
  /reset [hard]         reset the thread's context (hard also deletes its history)
  /approve <id> [note]  approve a pending tool call
  /reject <id> [note]   reject a pending tool call
  /thinking             toggle showing the reasoning
  /exit                 quit (or Ctrl-D)
Ctrl-C interrupts a running answer.`;

async function repl(ctx: Ctx, a: Args, initialThread: number): Promise<number> {
  const client = ctx.client();
  let threadId = initialThread;
  let thinking = bool(a, 'thinking');
  ctx.err(`Connected to ${client.origin}, thread ${threadLabel(threadId)}. /help for commands, Ctrl-D to quit.`);
  for (;;) {
    const line = await ctx.io.prompt(`${threadLabel(threadId)} › `);
    if (line === null) break;
    const input = line.trim();
    if (!input) continue;
    try {
      if (input.startsWith('/')) {
        const [cmd = '', ...rest] = input.slice(1).split(/\s+/);
        const arg = rest.join(' ');
        if (cmd === 'exit' || cmd === 'quit') break;
        if (cmd === 'help') ctx.err(REPL_HELP);
        else if (cmd === 'main') threadId = 0;
        else if (cmd === 'thread') threadId = parseThreadId(arg || 'main');
        else if (cmd === 'threads') {
          if (arg && arg !== 'all') throw new UsageError('/threads takes no argument or "all"');
          await printThreads(ctx, client, arg === 'all');
        } else if (cmd === 'rename') {
          const thread = await renameThread(client, threadId, arg);
          ctx.err(`renamed ${threadLabel(thread.id)} to "${thread.title}"`);
        } else if (cmd === 'hide') {
          const id = arg ? parseThreadId(arg) : threadId;
          await setThreadHidden(client, id, true);
          ctx.err(`hid ${threadLabel(id)} (/restore ${id} brings it back)`);
          if (id === threadId) {
            threadId = 0;
            ctx.err('switched to main');
          }
        } else if (cmd === 'restore') {
          if (!arg) throw new UsageError('/restore needs a thread id (see /threads all)');
          const id = parseThreadId(arg);
          await setThreadHidden(client, id, false);
          threadId = id;
          ctx.err(`restored ${threadLabel(id)} and switched to it`);
        } else if (cmd === 'interrupt') {
          await client.call('POST /threads/:id/interrupt', { params: { id: threadId } });
          ctx.err('interrupted');
        } else if (cmd === 'new') {
          const { thread } = await client.call('POST /threads', {
            body: { kind: 'side', ...(arg ? { title: arg } : {}) },
          });
          threadId = thread.id;
          ctx.err(`switched to side chat ${thread.id}`);
        } else if (cmd === 'history') {
          const n = arg ? Number(arg) : 10;
          if (!Number.isInteger(n) || n < 1 || n > 200) {
            throw new UsageError('/history takes a positive integer between 1 and 200');
          }
          await printHistory(ctx, client, threadId, n);
        } else if (cmd === 'reset') {
          await client.call('POST /threads/:id/reset', { params: { id: threadId }, body: { hard: arg === 'hard' } });
          ctx.err(arg === 'hard' ? 'thread reset (history deleted)' : 'thread context reset');
        } else if (cmd === 'approve' || cmd === 'reject') {
          const [id, ...note] = rest;
          if (!id) throw new UsageError(`/${cmd} needs an approval id`);
          await decide(client, id, cmd, note.join(' ') || undefined);
          ctx.err(`${cmd === 'approve' ? 'approved' : 'rejected'} ${id}`);
        } else if (cmd === 'thinking') {
          thinking = !thinking;
          ctx.err(`thinking ${thinking ? 'shown' : 'hidden'}`);
        } else ctx.err(`unknown command /${cmd} (try /help)`);
        continue;
      }
      await sendAndWait(ctx, client, {
        ...sendOptions(ctx, a, input, threadId),
        attachments: [],
        thinking,
        json: false,
        wait: true,
      });
    } catch (err) {
      ctx.err(`error: ${errorMessage(err)}`);
      if (err instanceof CliError && err.exitCode === EXIT.auth) return err.exitCode;
    }
  }
  return EXIT.ok;
}

const threadLabel = (id: number) =>
  id === 0 ? 'main' : id === -1 ? 'bulletin' : id === -2 ? 'system' : id === -3 ? 'private' : `#${id}`;

/** `PATCH /threads/:id` with a new title (1–200 characters, like the PWA). */
export async function renameThread(client: ApiClient, threadId: number, title: string): Promise<Thread> {
  const t = title.trim();
  if (!t) throw new UsageError('missing the new title');
  if (t.length > 200) throw new UsageError('a thread title is at most 200 characters');
  return (await client.call('PATCH /threads/:id', { params: { id: threadId }, body: { title: t } })).thread;
}

/** `POST /threads/:id/hide` or `/restore` (local hide; nothing is deleted). Main, Bulletin and System cannot be hidden. */
export async function setThreadHidden(client: ApiClient, threadId: number, hidden: boolean): Promise<Thread> {
  if (threadId <= 0) throw new UsageError(`the ${threadLabel(threadId)} thread cannot be hidden or restored`);
  const res = hidden
    ? await client.call('POST /threads/:id/hide', { params: { id: threadId } })
    : await client.call('POST /threads/:id/restore', { params: { id: threadId } });
  // The contract types every thread action's response as `{ok} | {thread}`; hide/restore send the thread.
  if (!('thread' in res)) throw new CliError(`core did not return the thread after ${hidden ? 'hide' : 'restore'}`);
  return res.thread;
}

async function decide(client: ApiClient, id: string, cmd: 'approve' | 'reject', note?: string) {
  return client.call('POST /approvals/:id', {
    params: { id },
    body: { decision: cmd, ...(note ? { note } : {}) },
  });
}

async function printThreads(ctx: Ctx, client: ApiClient, all: boolean): Promise<void> {
  const { threads } = await client.call('GET /threads', { query: { include_hidden: all } });
  if (ctx.json) return ctx.printJson({ threads });
  ctx.out(
    table(
      threads.map((t) => [
        t.id,
        t.kind,
        t.title ?? (t.id === 0 ? 'Main' : ''),
        t.unread_count,
        t.running ? 'running' : '',
        t.hidden ? 'hidden' : '',
      ]),
      ['ID', 'KIND', 'TITLE', 'UNREAD', 'STATE', ''],
    ),
  );
}

async function printHistory(ctx: Ctx, client: ApiClient, threadId: number, limit: number): Promise<void> {
  const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
  const { nodes } = await client.call('GET /threads/:id/nodes', {
    params: { id: threadId },
    query: { limit: Math.min(200, safeLimit * 4) },
  });
  const messages = nodes
    .filter((n) => n.kind === 'message' && (n.role === 'user' || n.role === 'assistant'))
    .sort((x, y) => x.id - y.id)
    .slice(-safeLimit);
  if (ctx.json) return ctx.printJson({ thread_id: threadId, messages });
  for (const n of messages) {
    ctx.out(`${n.role === 'user' ? 'you' : 'assistant'} (#${n.id}, ${new Date(n.created_at).toISOString()}):`);
    ctx.out(n.content);
    ctx.out();
  }
}

export const convoCommand: Command = {
  name: 'convo',
  summary: 'talk to the assistant (one-shot, JSON or interactive)',
  usage: '[<message...>]',
  description: `With a message: sends it and streams the answer (stdout) and tool activity (stderr).
With --json: prints one JSON document {ok, status, exit_code, run_id, text, tool_calls, approvals, ...}.
Without a message on a terminal: an interactive session. The message can also come on stdin.
A message whose first word is a subcommand name (wait, threads, reset, …) needs
\`ot convo send <message>\`.

Exit codes: 0 ok, 1 run error, 2 usage, 3 not logged in, 75 waiting for an approval or box
unreachable (retry), 124 timeout, 130 interrupted.

Examples:
  ot convo "what's on my calendar tomorrow?"
  ot convo --json --timeout 120 "summarise my unread email" | jq -r .text
  echo "draft a reply to Sam" | ot convo --thread 12 --json`,
  options: SEND_OPTIONS,
  run: runSend,
  subcommands: [
    {
      name: 'send',
      summary: 'send a message (same as `ot convo <message>`)',
      usage: '<message...>',
      options: SEND_OPTIONS,
      run: runSend,
    },
    {
      name: 'wait',
      summary: 'wait for a run started earlier (after --no-wait, a timeout or an approval)',
      usage: '<run-id>',
      description: `Waits until the run ends. A run that is paused on an approval keeps being waited on
while that approval is decided elsewhere (e.g. on the phone); the wait exits 75 only when the run
pauses on a new approval. --return-on-approval exits 75 as soon as the run is paused.`,
      maxPositionals: 1,
      options: {
        'return-on-approval': {
          type: 'boolean',
          description: 'exit 75 at once if the run is (or becomes) paused on an approval',
        },
        thread: SEND_OPTIONS.thread,
        timeout: SEND_OPTIONS.timeout,
        'interrupt-on-timeout': SEND_OPTIONS['interrupt-on-timeout'],
        thinking: SEND_OPTIONS.thinking,
        node: { type: 'string', value: '<id>', description: 'the user message node that started the run' },
      },
      async run(ctx, a) {
        const runId = requirePositional(a, 0, 'run id');
        const client = ctx.client();
        return followRun(ctx, client, {
          threadId: parseThreadId(str(a, 'thread')),
          runId,
          nodeId: intOption(a, 'node', { min: 1 }) ?? 0,
          timeoutMs: (intOption(a, 'timeout', { min: 1 }) ?? DEFAULT_TIMEOUT_S) * 1000,
          interruptOnTimeout: bool(a, 'interrupt-on-timeout'),
          thinking: bool(a, 'thinking'),
          json: ctx.json,
          started: ctx.deps.now(),
          ...(bool(a, 'return-on-approval') ? {} : { throughApprovals: true, expectApprovals: 'current' as const }),
        });
      },
    },
    {
      name: 'threads',
      summary: 'list threads',
      maxPositionals: 0,
      options: { all: { type: 'boolean', description: 'include hidden threads' } },
      async run(ctx, a) {
        await printThreads(ctx, ctx.client(), bool(a, 'all'));
        return EXIT.ok;
      },
    },
    {
      name: 'history',
      summary: "show a thread's recent messages",
      maxPositionals: 0,
      options: {
        thread: SEND_OPTIONS.thread,
        limit: { type: 'string', value: '<n>', description: 'number of messages (default 20)' },
      },
      async run(ctx, a) {
        await printHistory(
          ctx,
          ctx.client(),
          parseThreadId(str(a, 'thread')),
          intOption(a, 'limit', { min: 1, max: 200 }) ?? 20,
        );
        return EXIT.ok;
      },
    },
    {
      name: 'new',
      summary: 'start a side chat and print its thread id',
      usage: '[<title...>]',
      async run(ctx, a) {
        const title = a.positionals.join(' ').trim();
        const { thread } = await ctx.client().call('POST /threads', {
          body: { kind: 'side', ...(title ? { title } : {}) },
        });
        if (ctx.json) ctx.printJson({ thread });
        else ctx.out(String(thread.id));
        return EXIT.ok;
      },
    },
    {
      name: 'rename',
      summary: 'rename a thread',
      usage: '<thread> <title...>',
      description: `Examples:
  ot convo rename 12 Trip to Lisbon
  ot convo rename main "Everything"`,
      async run(ctx, a) {
        const threadId = parseThreadId(requirePositional(a, 0, 'thread id'));
        const thread = await renameThread(ctx.client(), threadId, a.positionals.slice(1).join(' '));
        if (ctx.json) ctx.printJson({ ok: true, thread });
        else ctx.out(`${threadLabel(thread.id)}: ${thread.title}`);
        return EXIT.ok;
      },
    },
    ...(['hide', 'restore'] as const).map(
      (action): Command => ({
        name: action,
        summary:
          action === 'hide'
            ? 'hide a side chat from the thread list (nothing is deleted)'
            : 'bring back a hidden thread (`ot convo threads --all` lists them)',
        usage: '<thread>',
        maxPositionals: 1,
        async run(ctx, a) {
          const threadId = parseThreadId(requirePositional(a, 0, 'thread id'));
          const thread = await setThreadHidden(ctx.client(), threadId, action === 'hide');
          if (ctx.json) ctx.printJson({ ok: true, thread });
          else ctx.out(`${threadLabel(thread.id)} ${action === 'hide' ? 'hidden' : 'restored'}`);
          return EXIT.ok;
        },
      }),
    ),
    {
      name: 'reset',
      summary: "reset a thread's context (--hard also deletes its history)",
      maxPositionals: 0,
      options: {
        thread: SEND_OPTIONS.thread,
        hard: { type: 'boolean', description: "delete the thread's nodes, runs and their search index" },
        yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation (--hard)' },
      },
      async run(ctx, a) {
        const threadId = parseThreadId(str(a, 'thread'));
        const hard = bool(a, 'hard');
        if (hard && !bool(a, 'yes')) {
          const answer = await ctx.io.prompt(`Delete the history of thread ${threadLabel(threadId)} for good? [y/N] `);
          if (answer === null) throw new UsageError('--hard deletes history: confirm with --yes');
          if (!/^y(es)?$/i.test(answer.trim())) {
            if (ctx.json) {
              ctx.printJson({
                ok: false,
                exit_code: EXIT.error,
                cancelled: true,
                error: { code: 'cancelled', message: 'cancelled' },
              });
            } else {
              ctx.err('cancelled');
            }
            return EXIT.error;
          }
        }
        const { thread } = await ctx
          .client()
          .call('POST /threads/:id/reset', { params: { id: threadId }, body: { hard } });
        if (ctx.json) ctx.printJson({ ok: true, thread });
        else
          ctx.out(
            hard
              ? `thread ${threadLabel(threadId)} reset; history deleted`
              : `thread ${threadLabel(threadId)} context reset`,
          );
        return EXIT.ok;
      },
    },
    {
      name: 'interrupt',
      summary: "interrupt a thread's running answer",
      maxPositionals: 0,
      options: { thread: SEND_OPTIONS.thread },
      async run(ctx, a) {
        await ctx.client().call('POST /threads/:id/interrupt', { params: { id: parseThreadId(str(a, 'thread')) } });
        if (ctx.json) ctx.printJson({ ok: true });
        else ctx.out('interrupted');
        return EXIT.ok;
      },
    },
    {
      name: 'search',
      summary: 'full-text search across conversations',
      usage: '<query...>',
      options: {
        thread: { type: 'string', value: '<id>', description: 'only this thread' },
        limit: { type: 'string', value: '<n>', description: 'maximum hits (default 20)' },
      },
      async run(ctx, a) {
        const q = a.positionals.join(' ').trim();
        if (!q) throw new UsageError('missing search query');
        const thread = str(a, 'thread');
        const { hits } = await ctx.client().call('GET /search', {
          query: {
            q,
            ...(thread !== undefined ? { thread: parseThreadId(thread) } : {}),
            limit: intOption(a, 'limit', { min: 1, max: 200 }) ?? 20,
          },
        });
        if (ctx.json) ctx.printJson({ hits });
        else
          ctx.out(
            table(
              hits.map((h) => [h.thread_id, h.node_id, h.role, truncate(stripMarks(h.snippet), 90)]),
              ['THREAD', 'NODE', 'ROLE', 'SNIPPET'],
            ),
          );
        return EXIT.ok;
      },
    },
  ],
};

const approvalsListCommand: Command = {
  name: 'list',
  summary: 'tool calls waiting for you (or decided ones, with --state)',
  maxPositionals: 0,
  options: {
    state: {
      type: 'string',
      value: '<state>',
      description: `${ApprovalState.options.join(', ')} or all (default pending)`,
    },
    thread: { type: 'string', value: '<id>', description: 'only this thread (an id, main, bulletin or system)' },
    run: { type: 'string', value: '<run-id>', description: 'only this run' },
    limit: { type: 'string', value: '<n>', description: 'at most this many (default 50, max 500)' },
  },
  async run(ctx, a) {
    const stateRaw = (str(a, 'state') ?? 'pending').toLowerCase();
    let state: Approval['state'] | undefined;
    if (stateRaw !== 'all') {
      const p = ApprovalState.safeParse(stateRaw);
      if (!p.success) throw new UsageError(`unknown state "${stateRaw}" (${ApprovalState.options.join(', ')} or all)`);
      state = p.data;
    }
    const threadRaw = str(a, 'thread');
    const runId = str(a, 'run');
    const limit = intOption(a, 'limit', { min: 1, max: 500 }) ?? 50;
    const client = ctx.client();
    const { approvals } = await client.call('GET /approvals', {
      query: {
        limit,
        ...(state ? { state } : {}),
        ...(threadRaw !== undefined ? { thread_id: parseThreadId(threadRaw) } : {}),
        ...(runId ? { run_id: runId } : {}),
      },
    });
    if (ctx.json) {
      ctx.printJson({ approvals });
      return EXIT.ok;
    }
    if (!approvals.length) {
      ctx.out(state === 'pending' ? 'nothing is waiting for approval' : 'no approvals');
      return EXIT.ok;
    }
    ctx.out(
      table(
        approvals.map((x) => [
          x.id,
          x.state,
          x.tool,
          x.thread_id ?? '-',
          formatTime(x.created_at),
          truncate(x.reason ?? '', 60),
        ]),
        ['ID', 'STATE', 'TOOL', 'THREAD', 'ASKED', 'REASON'],
      ),
    );
    if (state === 'pending')
      ctx.out('\ndecide with: ot approvals approve <id>  |  ot approvals reject <id> [--note …]');
    return EXIT.ok;
  },
};

export const approvalsCommand: Command = {
  name: 'approvals',
  summary: 'list, approve or reject tool calls waiting for you',
  subcommands: [
    approvalsListCommand,
    ...(['approve', 'reject'] as const).map(
      (decision): Command => ({
        name: decision,
        summary: `${decision} a pending tool call (id from \`ot convo --json\` approvals[])`,
        usage: '<approval-id>',
        maxPositionals: 1,
        options: {
          note: { type: 'string', value: '<text>', description: 'note returned to the assistant' },
          wait: { type: 'boolean', description: 'then wait for the run to finish (like ot convo)' },
          timeout: SEND_OPTIONS.timeout,
          thinking: SEND_OPTIONS.thinking,
        },
        async run(ctx, a) {
          const id = requirePositional(a, 0, 'approval id');
          const client = ctx.client();
          const note = str(a, 'note');
          const { approval } = await decide(client, id, decision, note);
          if (bool(a, 'wait') && approval.run_id && approval.thread_id !== null) {
            return followRun(ctx, client, {
              threadId: approval.thread_id,
              runId: approval.run_id,
              nodeId: approval.node_id ?? 0,
              timeoutMs: (intOption(a, 'timeout', { min: 1 }) ?? DEFAULT_TIMEOUT_S) * 1000,
              interruptOnTimeout: false,
              thinking: bool(a, 'thinking'),
              json: ctx.json,
              started: ctx.deps.now(),
              // The run stays parked until core resumes it: wait through this approval only.
              throughApprovals: true,
              expectApprovals: [approval.id],
            });
          }
          if (ctx.json) ctx.printJson({ ok: true, approval });
          else ctx.out(`${approval.state} ${approval.id} (${approval.tool})`);
          return EXIT.ok;
        },
      }),
    ),
  ],
};
