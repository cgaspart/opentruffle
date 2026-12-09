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
 * The stream starts with a snapshot of the run's current `run.status` (a frame without an id),
 * then relays its node and approval events until a terminal status. Reconnects resume with
 * Last-Event-ID; if the route is missing the wait falls back to polling the thread's nodes.
 *
 * A run whose engine was lost ends `fence_lost` and core retries it once under a new run id
 * (§4.1). `GET /runs/:id` reports the link (`retried_by`); against an older core without it the
 * wait discovers the retry from the thread: the first run with nodes after the lost run's, while
 * the thread reports `running`.
 */

export type WaitStatus = RunStatus | 'cli_timeout' | 'cli_interrupted';

export interface RunEvent {
  type: EventType;
  payload: unknown;
}

export interface WaitResult {
  status: WaitStatus;
  error: string | null;
  /** Approvals of the followed runs seen on the stream, by id (latest state). */
  approvals: Map<string, Approval>;
  via: 'sse' | 'poll';
  /** The run the outcome belongs to: core's retry when the original run was fence-lost. */
  runId: string;
  /** Fence-lost runs followed to their retry, oldest first (empty when there was no retry). */
  retriedFrom: string[];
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
  /**
   * Keep waiting while the run is parked on an approval that someone is expected to decide
   * (after `ot approvals approve --wait`, or `ot convo wait` while the user approves on their
   * phone). The wait then returns `interaction_required` only for a pending approval that is not
   * in `expectApprovals`. Without it, any park ends the wait (the initial `ot convo` send).
   */
  throughApprovals?: boolean;
  /**
   * With `throughApprovals`: approvals being decided elsewhere. `'current'` adds every approval
   * of the run that is pending when the wait starts.
   */
  expectApprovals?: string[] | 'current';
  /** Follow core's automatic retry of a fence-lost run (default true). */
  followRetry?: boolean;
}

const TIMEOUT = Symbol('timeout');
const INTERRUPT = Symbol('interrupt');
/** Fence-lost runs are retried once by core; a retry of a retry is not expected (agent follows ≤4). */
const MAX_RETRY_HOPS = 4;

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

const isTransient = (err: unknown): boolean =>
  err instanceof ConnectError || (err instanceof ApiCallError && err.exitCode === EXIT.tempfail);

/**
 * An approval node that still waits for the user. The agent stores approval nodes with node
 * status `ok` and keeps the approval's state in `data.state` and `pending_user_response`.
 */
export function isPendingApprovalNode(n: Node): boolean {
  if (n.kind !== 'approval') return false;
  const state = (n.data as { state?: unknown } | null)?.state;
  return state === 'pending' || (state === undefined && n.pending_user_response);
}

const approvalIdOf = (n: Node): string | null => {
  const id = (n.data as { approval_id?: unknown } | null)?.approval_id;
  return typeof id === 'string' ? id : null;
};

interface Ctl {
  signal: AbortSignal;
  approvals: Map<string, Approval>;
  via: WaitResult['via'];
}

interface Outcome {
  status: RunStatus;
  error: string | null;
}

export async function waitForRun(client: ApiClient, o: WaitOptions): Promise<WaitResult> {
  const ac = new AbortController();
  const onUserAbort = () => ac.abort(INTERRUPT);
  if (o.signal?.aborted) ac.abort(INTERRUPT);
  o.signal?.addEventListener('abort', onUserAbort, { once: true });
  const timer = setTimeout(() => ac.abort(TIMEOUT), Math.max(0, o.timeoutMs));
  const ctl: Ctl = { signal: ac.signal, approvals: new Map(), via: 'sse' };
  let runId = o.runId;
  const retriedFrom: string[] = [];
  const result = (status: WaitStatus, error: string | null = null): WaitResult => ({
    status,
    error,
    approvals: ctl.approvals,
    via: ctl.via,
    runId,
    retriedFrom,
  });

  try {
    for (let hop = 0; ; hop++) {
      const r = await waitOne(client, o, runId, ctl, hop === 0);
      if (r.status !== 'fence_lost' || o.followRetry === false || hop >= MAX_RETRY_HOPS) {
        return result(r.status, r.error);
      }
      const retry = await findRetryRun(client, o, runId, new Set([...retriedFrom, runId]), ac.signal);
      if (!retry) return result(r.status, r.error);
      retriedFrom.push(runId);
      runId = retry;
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

/** Wait for one run id to finish (or to park on an approval nobody is expected to decide). */
async function waitOne(client: ApiClient, o: WaitOptions, runId: string, ctl: Ctl, first: boolean): Promise<Outcome> {
  const signal = ctl.signal;
  let lastEventId: string | undefined;
  let backoff = 250;
  const pollState: PollState = {};
  // Approvals someone is deciding (keep waiting while they are pending).
  const expected = new Set<string>();
  if (o.throughApprovals) {
    if (first && Array.isArray(o.expectApprovals)) for (const id of o.expectApprovals) expected.add(id);
    if (first && o.expectApprovals === 'current') {
      for (;;) {
        try {
          for (const id of await pendingApprovalIds(client, o, runId, signal)) expected.add(id);
          break;
        } catch (err) {
          if (signal.aborted || !isTransient(err)) throw err;
          await o.sleep(backoff, signal);
          backoff = Math.min(backoff * 2, 5000);
        }
      }
      backoff = 250;
    }
  }
  /** Is the run parked on an approval nobody is expected to decide? */
  const unexpectedPark = async (): Promise<boolean> => {
    if (!o.throughApprovals) return true;
    for (const a of ctl.approvals.values()) {
      if (a.run_id === runId && a.state === 'pending' && !expected.has(a.id)) return true;
    }
    // A park whose approval we did not see (the snapshot, or a reconnect): ask core.
    try {
      const ids = await pendingApprovalIds(client, o, runId, signal, ctl.approvals);
      return ids.some((id) => !expected.has(id));
    } catch (err) {
      if (signal.aborted) throw err;
      return false;
    }
  };

  for (;;) {
    if (ctl.via === 'sse') {
      try {
        for await (const frame of client.sse(`/api/runs/${encodeURIComponent(runId)}/events`, {
          signal,
          ...(lastEventId ? { lastEventId } : {}),
        })) {
          if (frame.id) lastEventId = frame.id;
          const ev = parsePayload(frame.event, frame.data);
          if (!ev) continue;
          backoff = 250;
          o.onEvent?.(ev);
          if (ev.type === 'approval.created' || ev.type === 'approval.decided') {
            const a = (ev.payload as { approval: Approval }).approval;
            if (!a.run_id || a.run_id === runId) ctl.approvals.set(a.id, { ...a, run_id: a.run_id ?? runId });
          }
          if (ev.type === 'run.status') {
            const p = ev.payload as { run_id: string; status: RunStatus; error?: string | null };
            if (p.run_id !== runId) continue;
            if (TERMINAL_RUN_STATUSES.includes(p.status)) return { status: p.status, error: p.error ?? null };
            if (p.status === 'interaction_required' && (await unexpectedPark())) {
              return { status: p.status, error: p.error ?? null };
            }
          }
        }
        // Closed without a final status (core restarting?): reconnect; the snapshot resyncs us.
        await o.sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 5000);
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof ApiCallError && [404, 405, 501].includes(err.status)) {
          ctl.via = 'poll';
          continue;
        }
        if (isTransient(err)) {
          await o.sleep(backoff, signal);
          backoff = Math.min(backoff * 2, 5000);
          continue;
        }
        throw err;
      }
    } else {
      const r = await pollRun(client, o, runId, expected, pollState, signal);
      if (r) return r;
      await o.sleep(o.pollMs ?? 2000, signal);
    }
  }
}

/**
 * `GET /approvals?run_id=`: the run's approvals with their full args, reason and state, newest
 * first. Null from an older core without the route (callers then rebuild them from the run's
 * events and nodes).
 */
export async function fetchRunApprovals(
  client: ApiClient,
  runId: string,
  o: { state?: Approval['state']; signal?: AbortSignal } = {},
): Promise<Approval[] | null> {
  try {
    const r = await client.call('GET /approvals', {
      query: { run_id: runId, limit: 500, ...(o.state ? { state: o.state } : {}) },
      ...(o.signal ? { signal: o.signal } : {}),
    });
    return r.approvals;
  } catch (err) {
    if (o.signal?.aborted) throw err;
    if (err instanceof ApiCallError && [404, 405, 501].includes(err.status)) return null;
    throw err;
  }
}

/** Pending approvals of a run: from `GET /approvals`, else (older cores) from its nodes. */
async function pendingApprovalIds(
  client: ApiClient,
  o: WaitOptions,
  runId: string,
  signal: AbortSignal,
  into?: Map<string, Approval>,
): Promise<string[]> {
  const listed = await fetchRunApprovals(client, runId, { state: 'pending', signal });
  if (listed) {
    for (const a of listed) into?.set(a.id, a);
    return listed.map((a) => a.id);
  }
  const nodes = await fetchRunNodes(client, o.threadId, runId, o.sinceNodeId, signal);
  return nodes.filter(isPendingApprovalNode).flatMap((n) => approvalIdOf(n) ?? []);
}

/**
 * Before summarizing: approvals the run's nodes show as pending but the stream did not deliver
 * (a reconnect, a poll, a run decided elsewhere) are fetched with `GET /approvals?run_id=`, so
 * their args and reason are complete. Older cores keep what the events and nodes said.
 */
export async function completeRunApprovals(
  client: ApiClient,
  runId: string,
  nodes: Node[],
  approvals: Map<string, Approval>,
): Promise<void> {
  const missing = nodes
    .filter(isPendingApprovalNode)
    .map(approvalIdOf)
    .some((id) => id !== null && !approvals.has(id));
  if (!missing) return;
  const listed = await fetchRunApprovals(client, runId);
  for (const a of listed ?? []) approvals.set(a.id, a);
}

/**
 * Find core's retry of a fence-lost run: core links the retry before it marks the run lost, so
 * the thread reports `running` until the retry ends. The retry is the first other run with nodes
 * after the lost run's. Returns null once the thread is idle with no such run.
 */
async function findRetryRun(
  client: ApiClient,
  o: WaitOptions,
  lost: string,
  skip: Set<string>,
  signal: AbortSignal,
): Promise<string | null> {
  // Core links the retry before it marks the run lost, so the link is final once the run is.
  try {
    const r = await client.call('GET /runs/:id', { params: { id: lost }, signal });
    if (r.retried_by !== undefined) return r.retried_by !== null && !skip.has(r.retried_by) ? r.retried_by : null;
  } catch (err) {
    if (signal.aborted || !(err instanceof ApiCallError || isTransient(err))) throw err;
    // An older core (no route or no link field): scan the thread below.
  }
  let floor: number | undefined;
  let idle = 0;
  let unknown = 0;
  for (;;) {
    try {
      if (floor === undefined) {
        const lostNodes = await fetchRunNodes(client, o.threadId, lost, o.sinceNodeId, signal);
        const bound = Math.max(o.sinceNodeId ?? 0, ...lostNodes.map((n) => n.id));
        if (bound > 0) floor = bound;
      }
      const [{ nodes }, { threads }] = await Promise.all([
        client.call('GET /threads/:id/nodes', { params: { id: o.threadId }, query: { limit: 200 }, signal }),
        client.call('GET /threads', { query: { include_hidden: true }, signal }),
      ]);
      // Without a bound (lost run had no nodes, no user node known), only nodes from now on count.
      floor ??= nodes.reduce((m, n) => Math.max(m, n.id), 0);
      const next = nodes
        .filter((n) => n.id > floor! && n.run_id !== null && !skip.has(n.run_id))
        .sort((a, b) => a.id - b.id)[0];
      if (next?.run_id) return next.run_id;
      const running = threads.find((t) => t.id === o.threadId)?.running;
      if (running === false) {
        if (++idle >= 2) return null;
      } else if (running === undefined) {
        if (++unknown >= 5) return null;
      } else {
        idle = 0;
      }
    } catch (err) {
      if (signal.aborted || !isTransient(err)) throw err;
    }
    await o.sleep(o.pollMs ?? 1000, signal);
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
  runId: string,
  expected: Set<string>,
  state: PollState,
  signal: AbortSignal,
): Promise<Outcome | null> {
  let nodes: Node[];
  let running: boolean | undefined;
  try {
    nodes = await fetchRunNodes(client, o.threadId, runId, o.sinceNodeId, signal);
    const { threads } = await client.call('GET /threads', { query: { include_hidden: true }, signal });
    running = threads.find((t) => t.id === o.threadId)?.running;
  } catch (err) {
    if (isTransient(err)) return null;
    throw err;
  }
  const pending = nodes.filter(isPendingApprovalNode).map(approvalIdOf);
  if (pending.some((id) => !o.throughApprovals || id === null || !expected.has(id))) {
    return { status: 'interaction_required', error: null };
  }
  if (nodes.some((n) => n.status === 'streaming')) return null;
  const last = nodes.at(-1);
  // A fence-lost node is final for its run even while the thread runs core's retry.
  if (last?.status === 'fence_lost') return { status: 'fence_lost', error: last.content || null };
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
      // The agent stores `data.result: null` for tools without structured data: use the text.
      c.result = d.result ?? n.content;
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
    const id = approvalIdOf(n);
    if (id === null || !isPendingApprovalNode(n) || pending.has(id)) continue;
    const known = approvals.get(id);
    if (known && known.state !== 'pending') continue;
    const d = (n.data ?? {}) as { tool?: unknown; tool_call_id?: unknown };
    const call = typeof d.tool_call_id === 'string' ? calls.get(d.tool_call_id) : undefined;
    pending.set(id, {
      id,
      tool: typeof d.tool === 'string' ? d.tool : (call?.name ?? null),
      args: call?.args,
      reason: n.content || null,
      state: 'pending',
    });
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
