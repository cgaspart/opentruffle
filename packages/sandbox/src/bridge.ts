import { StringDecoder } from 'node:string_decoder';
import {
  type OutboundMessage,
  parseOutbound,
  type ResponseMessage,
  type SandboxErrorInfo,
  type StartMessage,
} from './protocol.js';
import type { SandboxExit, SandboxRunner, SandboxSpec } from './runner.js';

// ---------------------------------------------------------------------------
// The RPC bridge (§4.10): runs one sandbox invocation, answers the tool's `ot.*` requests through
// the handlers, enforces the deadline and output limits, and reports how the invocation ended.
// ---------------------------------------------------------------------------

/** A request the bridge refuses; the tool sees it as `ot.RpcError(message, code)`. */
export class RpcFault extends Error {
  override name = 'RpcFault';
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface RpcHandlers {
  /**
   * Answer one request; throw RpcFault (or any error) to fail it. `signal` fires when the
   * invocation ends (result, timeout, abort, crash): work started for the request must stop then.
   */
  request(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
  progress?(msg: string): void;
  log?(level: string, msg: string): void;
}

export type InvocationOutcome =
  | { kind: 'result'; value: unknown }
  | { kind: 'error'; error: SandboxErrorInfo }
  | { kind: 'timeout' }
  | { kind: 'aborted' }
  | { kind: 'crashed'; exit: SandboxExit; reason: string }
  | { kind: 'unavailable'; message: string };

export interface InvocationResult {
  outcome: InvocationOutcome;
  /** Tail of the tool's stderr (its prints and tracebacks). */
  stderr: string;
  durationMs: number;
  requests: number;
}

export interface InvokeOptions {
  runner: SandboxRunner;
  spec: SandboxSpec;
  start: StartMessage;
  handlers: RpcHandlers;
  /** How long the tool may run, from the start of `invoke` (unless `deadline` is given). */
  timeoutMs: number;
  /**
   * Epoch ms (`Date.now()`) when the invocation is cut off, instead of `timeoutMs` after `invoke`
   * starts. Pass the deadline nested runs are measured against (`ToolScope.deadline`), so a
   * parent never outlives the deadline its children were given (spawning the sandbox takes time).
   */
  deadline?: number;
  signal?: AbortSignal;
  /** Longest protocol line accepted from the sandbox (default 8 MiB). */
  maxLineBytes?: number;
  /** Most requests one invocation may make (default 500). */
  maxRequests?: number;
  /** stderr bytes kept (tail, default 16 KiB). */
  stderrTail?: number;
}

const DEFAULT_MAX_LINE = 8 * 1024 * 1024;

/** Limits on the chatter a tool can send besides requests. */
export const BRIDGE_LIMITS = {
  /** At most one progress update per this many ms (the latest one wins). */
  progressIntervalMs: 250,
  /** Progress updates relayed per invocation. */
  maxProgress: 500,
  /** Log lines relayed per invocation. */
  maxLogLines: 200,
  /** Log bytes relayed per invocation. */
  maxLogBytes: 64 * 1024,
  /** Response bytes core buffers for a tool that is not reading them before giving up. */
  maxPendingResponseBytes: 32 * 1024 * 1024,
} as const;

/** A line that did not parse but is shaped like a request: its id, so it can be answered. */
function requestIdOf(line: string): number | null {
  if (!/"type"\s*:\s*"request"/.test(line)) return null;
  const m = /"id"\s*:\s*(\d{1,15})\s*[,}]/.exec(line);
  return m ? Number(m[1]) : null;
}

export async function invoke(o: InvokeOptions): Promise<InvocationResult> {
  const started = Date.now();
  const deadline = o.deadline ?? started + o.timeoutMs;
  const maxLine = o.maxLineBytes ?? DEFAULT_MAX_LINE;
  const maxRequests = o.maxRequests ?? 500;
  const stderrMax = o.stderrTail ?? 16 * 1024;
  let stderr = '';
  let requests = 0;

  if (o.signal?.aborted) return { outcome: { kind: 'aborted' }, stderr, durationMs: 0, requests };

  let proc: ReturnType<SandboxRunner['start']>;
  try {
    proc = o.runner.start(o.spec);
  } catch (err) {
    return {
      outcome: { kind: 'unavailable', message: (err as Error).message },
      stderr,
      durationMs: Date.now() - started,
      requests,
    };
  }

  // Fires when the invocation ends, so work started for its requests (a nested tool_run, a
  // tool call waiting on the browser) stops with it.
  const invocation = new AbortController();
  let settled: InvocationOutcome | null = null;
  let resolveOutcome!: (x: InvocationOutcome) => void;
  const outcome = new Promise<InvocationOutcome>((r) => {
    resolveOutcome = r;
  });
  const settle = (x: InvocationOutcome) => {
    if (settled) return;
    // Whatever the tool reports at or after its deadline is too late, even when the deadline timer
    // has not run yet (a busy event loop, or a nested run cut off at this same deadline whose
    // error the tool caught and returned).
    if ((x.kind === 'result' || x.kind === 'error' || x.kind === 'crashed') && Date.now() >= deadline) {
      x = { kind: 'timeout' };
    }
    settled = x;
    resolveOutcome(x);
    invocation.abort(new Error(`the tool invocation ended (${x.kind})`));
  };
  const crash = (reason: string) => settle({ kind: 'crashed', exit: { code: null, signal: null }, reason });

  /** Write one message; resolves once the pipe can take more (backpressure). */
  const send = async (m: ResponseMessage | StartMessage): Promise<void> => {
    if (proc.stdin.writableEnded || proc.stdin.destroyed || settled) return;
    if (proc.stdin.write(`${JSON.stringify(m)}\n`)) return;
    if (proc.stdin.writableLength > BRIDGE_LIMITS.maxPendingResponseBytes) {
      crash('the tool is not reading the responses to its requests');
      return;
    }
    await new Promise<void>((r) => {
      const done = () => {
        proc.stdin.off('drain', done);
        proc.stdin.off('close', done);
        invocation.signal.removeEventListener('abort', done);
        r();
      };
      proc.stdin.once('drain', done);
      proc.stdin.once('close', done);
      invocation.signal.addEventListener('abort', done, { once: true });
    });
  };

  // Progress: at most one update per interval, the latest one wins; capped per invocation.
  let progressSent = 0;
  let lastProgressAt = 0;
  let pendingProgress: string | null = null;
  let progressTimer: ReturnType<typeof setTimeout> | null = null;
  const flushProgress = () => {
    progressTimer = null;
    if (pendingProgress === null || settled) return;
    const msg = pendingProgress;
    pendingProgress = null;
    lastProgressAt = Date.now();
    progressSent++;
    o.handlers.progress?.(msg);
  };
  const onProgress = (msg: string) => {
    if (progressSent >= BRIDGE_LIMITS.maxProgress) return;
    pendingProgress = msg;
    const wait = lastProgressAt + BRIDGE_LIMITS.progressIntervalMs - Date.now();
    if (wait <= 0) flushProgress();
    else progressTimer ??= setTimeout(flushProgress, wait);
  };

  // Logs: capped by lines and bytes; one note when the rest is dropped.
  let logLines = 0;
  let logBytes = 0;
  let logCapped = false;
  const onLog = (level: string, msg: string) => {
    if (logCapped) return;
    const bytes = Buffer.byteLength(msg);
    if (logLines >= BRIDGE_LIMITS.maxLogLines || logBytes + bytes > BRIDGE_LIMITS.maxLogBytes) {
      logCapped = true;
      o.handlers.log?.('warn', 'log limit reached; further log lines from this run are dropped');
      return;
    }
    logLines++;
    logBytes += bytes;
    o.handlers.log?.(level, msg);
  };

  // Requests are answered in order, one at a time.
  let chain: Promise<void> = Promise.resolve();
  const answer = (work: () => Promise<ResponseMessage>) => {
    chain = chain.then(async () => {
      if (settled) return;
      const response = await work();
      if (settled) return;
      await send(response);
    });
  };
  const onMessage = (m: OutboundMessage) => {
    switch (m.type) {
      case 'progress':
        onProgress(m.msg);
        return;
      case 'log':
        onLog(m.level ?? 'info', m.msg);
        return;
      case 'result':
        settle(m.ok ? { kind: 'result', value: m.value } : { kind: 'error', error: m.error });
        return;
      case 'request': {
        requests++;
        if (requests > maxRequests) {
          crash(`the tool made too many requests (limit ${maxRequests})`);
          return;
        }
        const { id, method, params } = m;
        answer(async () => {
          try {
            const result = await o.handlers.request(method, params, invocation.signal);
            return { type: 'response', id, ok: true, result: result ?? null };
          } catch (err) {
            const code = err instanceof RpcFault ? err.code : 'internal';
            return { type: 'response', id, ok: false, error: { code, message: (err as Error).message } };
          }
        });
        return;
      }
    }
  };

  /** One protocol line. A line that is not valid JSON is answered or reported, never dropped. */
  const onLine = (line: string) => {
    if (!line.trim()) return;
    const msg = parseOutbound(line);
    if (msg) {
      onMessage(msg);
      return;
    }
    const id = requestIdOf(line);
    if (id !== null) {
      requests++;
      if (requests > maxRequests) {
        crash(`the tool made too many requests (limit ${maxRequests})`);
        return;
      }
      answer(async () => ({
        type: 'response',
        id,
        ok: false,
        error: {
          code: 'invalid_message',
          message: 'the request is not valid JSON (NaN, Infinity and lone surrogates cannot be sent)',
        },
      }));
      return;
    }
    if (/"type"\s*:\s*"result"/.test(line)) crash('the tool returned a result that is not valid JSON');
  };

  // stdout: protocol lines. Pending text is kept in parts so long lines cost linear time.
  const decoder = new StringDecoder('utf8');
  let parts: string[] = [];
  let pendingBytes = 0;
  proc.stdout.on('data', (chunk: Buffer) => {
    if (settled) return;
    const text = decoder.write(chunk);
    let start = 0;
    let i = text.indexOf('\n');
    while (i >= 0) {
      const piece = text.slice(start, i);
      const line = parts.length ? parts.join('') + piece : piece;
      parts = [];
      pendingBytes = 0;
      onLine(line);
      if (settled) return;
      start = i + 1;
      i = text.indexOf('\n', start);
    }
    if (start < text.length) {
      const rest = text.slice(start);
      parts.push(rest);
      pendingBytes += Buffer.byteLength(rest);
    }
    if (pendingBytes > maxLine) crash(`the tool sent a message larger than ${maxLine} bytes`);
  });
  proc.stdout.on('error', () => {});
  proc.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    if (stderr.length > stderrMax * 2) stderr = stderr.slice(-stderrMax);
  });
  proc.stderr.on('error', () => {});

  // Timers can fire a little before `Date.now()` reaches the deadline; re-arm until it has.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onDeadline = () => {
    const left = deadline - Date.now();
    if (left > 0) timer = setTimeout(onDeadline, left);
    else settle({ kind: 'timeout' });
  };
  onDeadline();
  const onAbort = () => settle({ kind: 'aborted' });
  o.signal?.addEventListener('abort', onAbort, { once: true });

  void proc.spawnError.then((err) => {
    if (err) settle({ kind: 'unavailable', message: err.message });
  });
  void proc.exited.then(async (exit) => {
    // Let the last stdout chunk and queued responses drain before judging the exit.
    await new Promise((r) => setImmediate(r));
    if (!settled) {
      const tail = (parts.join('') + decoder.end()).trim();
      parts = [];
      if (tail) onLine(tail);
    }
    settle({
      kind: 'crashed',
      exit,
      reason:
        exit.code === 125 || exit.code === 126 || exit.code === 127
          ? `the sandbox could not start (exit ${exit.code})`
          : `the tool exited without a result (exit ${exit.code ?? exit.signal ?? 'unknown'})`,
    });
  });

  void send(o.start);

  const result = await outcome;
  clearTimeout(timer);
  if (progressTimer) clearTimeout(progressTimer);
  o.signal?.removeEventListener('abort', onAbort);

  if (result.kind === 'result' || result.kind === 'error') {
    // The runner exits right after its result; give it a moment, then make sure it is gone.
    proc.stdin.end();
    const exitedInTime = await Promise.race([
      proc.exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 3000).unref()),
    ]);
    if (!exitedInTime) await proc.kill();
  } else {
    await proc.kill();
  }

  // A container engine that failed to start the image reports it on stderr with exit 125.
  if (result.kind === 'crashed' && (result.exit.code === 125 || result.exit.code === 127)) {
    const why = stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500);
    return {
      outcome: { kind: 'unavailable', message: why || result.reason },
      stderr,
      durationMs: Date.now() - started,
      requests,
    };
  }
  return { outcome: result, stderr: stderr.slice(-stderrMax), durationMs: Date.now() - started, requests };
}
