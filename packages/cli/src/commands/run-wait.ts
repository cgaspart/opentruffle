import {
  type Approval,
  type Citation,
  EVENT_PAYLOADS,
  type EventType,
  type Node,
  type RunStatus,
  TERMINAL_RUN_STATUSES,
} from '@opentruffle/shared';
import { ApiCallError, CliError, ConnectError, EXIT, isAbortError } from '../exit.js';
import type { ApiClient } from '../http/client.js';

/**
 * Waiting for an agent run (§3.4 `GET /runs/:id/events`, "SSE filtered to one run, for the CLI").
 * The stream starts with the run's current `run.status`, then relays its node and approval
 * events until a terminal status. Reconnects resume with Last-Event-ID; if the route is missing
 * the wait falls back to polling the thread's nodes.
 */

export type WaitStatus = RunStatus | 'cli_timeout' | 'cli_interrupted';

export interface RunEvent {
  type: EventType;
  payload: unknown;
}

export interface WaitResult {
  status: WaitStatus;
  error: string | null;
  /** Approvals of this run seen on the stream, by id (latest state). */
  approvals: Map<string, Approval>;
  via: 'sse' | 'poll';
}

export interface WaitOptions {
  threadId: number;
  runId: string;
  /** Aborted by Ctrl-C. */
  signal?: AbortSignal;
  timeoutMs: number;
  pollMs?: number;
  /** The id of the user message that started the run (bounds node paging). */
  sinceNodeId?: number;
  onEvent?: (e: RunEvent) => void;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const TIMEOUT = Symbol('timeout');
const INTERRUPT = Symbol('interrupt');

export const isFinished = (s: RunStatus): boolean => TERMINAL_RUN_STATUSES.includes(s) || s === 'interaction_required';

/** Exit code for a run outcome (§1.6 D9). */
export function exitCodeForRun(status: WaitStatus): number {
  switch (status) {
    case 'ok':
      return EXIT.ok;
    case 'interaction_required':
      return EXIT.tempfail;
    case 'timeout':
    case 'cli_timeout':
      return EXIT.timeout;
    case 'interrupted':
    case 'cli_interrupted':
      return EXIT.interrupted;
    default:
      return EXIT.error;
  }
}

function parsePayload(type: string, data: string): RunEvent | null {
  if (!(type in EVENT_PAYLOADS)) return null;
  try {
    const schema = EVENT_PAYLOADS[type as EventType];
    const r = schema.safeParse(JSON.parse(data));
    return r.success ? { type: type as EventType, payload: r.data } : null;
  } catch {
    return null;
  }
}

export async function waitForRun(client: ApiClient, o: WaitOptions): Promise<WaitResult> {
  const ac = new AbortController();
  const onUserAbort = () => ac.abort(INTERRUPT);
  if (o.signal?.aborted) ac.abort(INTERRUPT);
  o.signal?.addEventListener('abort', onUserAbort, { once: true });
  const timer = setTimeout(() => ac.abort(TIMEOUT), Math.max(0, o.timeoutMs));
  const approvals = new Map<string, Approval>();
  let via: WaitResult['via'] = 'sse';
  let lastEventId: string | undefined;
  let backoff = 250;
  const pollState: PollState = {};

  const result = (status: WaitStatus, error: string | null = null): WaitResult => ({ status, error, approvals, via });

  try {
    for (;;) {
      if (via === 'sse') {
        try {
          for await (const frame of client.sse(`/api/runs/${encodeURIComponent(o.runId)}/events`, {
            signal: ac.signal,
            ...(lastEventId ? { lastEventId } : {}),
          })) {
            if (frame.id) lastEventId = frame.id;
            const ev = parsePayload(frame.event, frame.data);
            if (!ev) continue;
            backoff = 250;
            o.onEvent?.(ev);
            if (ev.type === 'approval.created' || ev.type === 'approval.decided') {
              const a = (ev.payload as { approval: Approval }).approval;
              if (!a.run_id || a.run_id === o.runId) approvals.set(a.id, a);
            }
            if (ev.type === 'run.status') {
              const p = ev.payload as { run_id: string; status: RunStatus; error?: string | null };
              if (p.run_id === o.runId && isFinished(p.status)) return result(p.status, p.error ?? null);
            }
          }
          // Closed without a final status (core restarting?): reconnect; the snapshot resyncs us.
          await o.sleep(backoff, ac.signal);
          backoff = Math.min(backoff * 2, 5000);
        } catch (err) {
          if (ac.signal.aborted) throw err;
          if (err instanceof ApiCallError && [404, 405, 501].includes(err.status)) {
            via = 'poll';
            continue;
          }
          if (err instanceof ConnectError || (err instanceof ApiCallError && err.exitCode === EXIT.tempfail)) {
            await o.sleep(backoff, ac.signal);
            backoff = Math.min(backoff * 2, 5000);
            continue;
          }
          throw err;
        }
      } else {
        const r = await pollRun(client, o, pollState, ac.signal);
        if (r) return result(r.status, r.error);
        await o.sleep(o.pollMs ?? 2000, ac.signal);
      }
    }
  } catch (err) {
    // Any failure once the wait was cancelled is the cancellation surfacing (aborted request).
    if (ac.signal.aborted) return result(ac.signal.reason === TIMEOUT ? 'cli_timeout' : 'cli_interrupted');
    if (isAbortError(err)) return result('cli_interrupted');
    throw err;
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onUserAbort);
  }
}

interface PollState {
  lastSignature?: string;
}

const NODE_STATUS_TO_RUN: Partial<Record<Node['status'], RunStatus>> = {
  ok: 'ok',
  error: 'error',
  interrupted: 'interrupted',
  timeout: 'timeout',
  fence_lost: 'fence_lost',
};

/** Infer a run's outcome from its nodes when the event route is unavailable. */
async function pollRun(
  client: ApiClient,
  o: WaitOptions,
  state: PollState,
  signal: AbortSignal,
): Promise<{ status: RunStatus; error: string | null } | null> {
  let nodes: Node[];
  let running: boolean | undefined;
  try {
    nodes = await fetchRunNodes(client, o.threadId, o.runId, o.sinceNodeId, signal);
    const { threads } = await client.call('GET /threads', { query: { include_hidden: true }, signal });
    running = threads.find((t) => t.id === o.threadId)?.running;
  } catch (err) {
    if (err instanceof ConnectError || (err instanceof ApiCallError && err.exitCode === EXIT.tempfail)) return null;
    throw err;
  }
  if (nodes.some((n) => n.kind === 'approval' && n.status === 'pending')) {
    return { status: 'interaction_required', error: null };
  }
  if (nodes.some((n) => n.status === 'streaming')) return null;
  const last = nodes.at(-1);
  if (last?.role !== 'assistant' || last.kind !== 'message') {
    if (running === false && last && last.status !== 'ok' && NODE_STATUS_TO_RUN[last.status]) {
      return { status: NODE_STATUS_TO_RUN[last.status]!, error: last.content || null };
    }
    return null;
  }
  const status = NODE_STATUS_TO_RUN[last.status];
  if (!status) return null;
  if (running === false) return { status, error: status === 'ok' ? null : last.content || null };
  if (running === true) return null;
  // `running` unknown: accept once the run's last node is unchanged across two polls.
  const sig = `${last.id}:${last.status}:${nodes.length}`;
  if (state.lastSignature === sig) return { status, error: null };
  state.lastSignature = sig;
  return null;
}

/** The run's nodes, ascending, paging backwards until the run's first node (or `sinceNodeId`). */
export async function fetchRunNodes(
  client: ApiClient,
  threadId: number,
  runId: string,
  sinceNodeId?: number,
  signal?: AbortSignal,
): Promise<Node[]> {
  const out = new Map<number, Node>();
  let before: number | undefined;
  for (let page = 0; page < 20; page++) {
    const res = await client.call('GET /threads/:id/nodes', {
      params: { id: threadId },
      query: { limit: 200, ...(before !== undefined ? { before } : {}) },
      ...(signal ? { signal } : {}),
    });
    for (const n of res.nodes) if (n.run_id === runId || n.id === sinceNodeId) out.set(n.id, n);
    if (!res.has_more || res.nodes.length === 0) break;
    const oldest = Math.min(...res.nodes.map((n) => n.id));
    if (sinceNodeId !== undefined && oldest <= sinceNodeId) break;
    // Stop once we are past the run: a page with none of its nodes after we found some.
    if (out.size > 0 && !res.nodes.some((n) => n.run_id === runId)) break;
    before = oldest;
  }
  return [...out.values()].filter((n) => n.run_id === runId).sort((a, b) => a.id - b.id);
}

export interface ToolCallSummary {
  id: string;
  name: string;
  args: unknown;
  app_id?: string;
  result?: unknown;
  is_error?: boolean;
}

export interface ApprovalSummary {
  id: string;
  tool: string | null;
  args: unknown;
  reason: string | null;
  state: Approval['state'] | 'pending';
}

export interface RunOutput {
  text: string;
  answer_node_id: number | null;
  thinking: string;
  tool_calls: ToolCallSummary[];
  citations: Citation[];
  approvals: ApprovalSummary[];
}

/** Assemble the final answer, thinking, tool calls and pending approvals of a run. */
export function summarizeRun(nodes: Node[], approvals: Map<string, Approval>): RunOutput {
  const answers = nodes.filter((n) => n.role === 'assistant' && n.kind === 'message');
  const answer = answers.at(-1);
  const calls = new Map<string, ToolCallSummary>();
  for (const n of nodes) {
    const d = (n.data ?? {}) as Record<string, unknown>;
    if (n.kind === 'tool_call' && typeof d.tool_call_id === 'string') {
      calls.set(d.tool_call_id, {
        id: d.tool_call_id,
        name: typeof d.name === 'string' ? d.name : '',
        args: d.args,
        ...(typeof d.app_id === 'string' ? { app_id: d.app_id } : {}),
      });
    }
  }
  for (const n of nodes) {
    const d = (n.data ?? {}) as Record<string, unknown>;
    if (n.kind === 'tool_result' && typeof d.tool_call_id === 'string') {
      const c = calls.get(d.tool_call_id) ?? {
        id: d.tool_call_id,
        name: typeof d.name === 'string' ? d.name : '',
        args: undefined,
      };
      c.result = d.result !== undefined ? d.result : n.content;
      c.is_error = d.is_error === true;
      calls.set(d.tool_call_id, c);
    }
  }
  const pending = new Map<string, ApprovalSummary>();
  for (const a of approvals.values()) {
    if (a.state === 'pending') {
      pending.set(a.id, { id: a.id, tool: a.tool, args: a.args, reason: a.reason, state: a.state });
    }
  }
  for (const n of nodes) {
    const id = (n.data as { approval_id?: unknown } | null)?.approval_id;
    if (n.kind === 'approval' && typeof id === 'string' && n.status === 'pending' && !pending.has(id)) {
      const known = approvals.get(id);
      if (known && known.state !== 'pending') continue;
      pending.set(id, { id, tool: null, args: undefined, reason: n.content || null, state: 'pending' });
    }
  }
  const citations = ((answer?.data as { citations?: Citation[] } | null)?.citations ?? []) as Citation[];
  return {
    text: answer?.content ?? '',
    answer_node_id: answer?.id ?? null,
    thinking: nodes
      .filter((n) => n.kind === 'thinking')
      .map((n) => n.content)
      .join('\n'),
    tool_calls: [...calls.values()],
    citations,
    approvals: [...pending.values()],
  };
}

/** Parse `main`, `bulletin`, `system` or an integer thread id. */
export function parseThreadId(s: string | undefined, fallback = 0): number {
  if (s === undefined) return fallback;
  const v = s.trim().toLowerCase();
  if (v === 'main') return 0;
  if (v === 'bulletin') return -1;
  if (v === 'system') return -2;
  if (/^-?\d+$/.test(v)) return Number(v);
  throw new CliError(`invalid thread "${s}" (use an id, main, bulletin or system)`, EXIT.usage);
}
