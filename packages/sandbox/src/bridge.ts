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
  /** Answer one request; throw RpcFault (or any error) to fail it. */
  request(method: string, params: unknown): Promise<unknown>;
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
  timeoutMs: number;
  signal?: AbortSignal;
  /** Longest protocol line accepted from the sandbox (default 8 MiB). */
  maxLineBytes?: number;
  /** Most requests one invocation may make (default 500). */
  maxRequests?: number;
  /** stderr bytes kept (tail, default 16 KiB). */
  stderrTail?: number;
}

const DEFAULT_MAX_LINE = 8 * 1024 * 1024;

export async function invoke(o: InvokeOptions): Promise<InvocationResult> {
  const started = Date.now();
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

  let settled: InvocationOutcome | null = null;
  let resolveOutcome!: (x: InvocationOutcome) => void;
  const outcome = new Promise<InvocationOutcome>((r) => {
    resolveOutcome = r;
  });
  const settle = (x: InvocationOutcome) => {
    if (settled) return;
    settled = x;
    resolveOutcome(x);
  };

  const send = (m: ResponseMessage | StartMessage) => {
    if (proc.stdin.writableEnded || proc.stdin.destroyed) return;
    proc.stdin.write(`${JSON.stringify(m)}\n`);
  };

  // Requests are answered in order, one at a time.
  let chain: Promise<void> = Promise.resolve();
  const onMessage = (m: OutboundMessage) => {
    switch (m.type) {
      case 'progress':
        o.handlers.progress?.(m.msg);
        return;
      case 'log':
        o.handlers.log?.(m.level ?? 'info', m.msg);
        return;
      case 'result':
        settle(m.ok ? { kind: 'result', value: m.value } : { kind: 'error', error: m.error });
        return;
      case 'request': {
        requests++;
        const { id, method, params } = m;
        chain = chain.then(async () => {
          if (settled) return;
          if (requests > maxRequests) {
            send({
              type: 'response',
              id,
              ok: false,
              error: { code: 'limit', message: `too many requests (limit ${maxRequests})` },
            });
            return;
          }
          try {
            const result = await o.handlers.request(method, params);
            send({ type: 'response', id, ok: true, result: result ?? null });
          } catch (err) {
            const code = err instanceof RpcFault ? err.code : 'internal';
            send({ type: 'response', id, ok: false, error: { code, message: (err as Error).message } });
          }
        });
        return;
      }
    }
  };

  // stdout: protocol lines.
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let bufBytes = 0;
  proc.stdout.on('data', (chunk: Buffer) => {
    if (settled) return;
    bufBytes += chunk.length;
    buf += decoder.write(chunk);
    let i = buf.indexOf('\n');
    while (i >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      bufBytes = Buffer.byteLength(buf);
      if (line.trim()) {
        const msg = parseOutbound(line);
        if (msg) onMessage(msg);
      }
      i = buf.indexOf('\n');
    }
    if (bufBytes > maxLine) {
      settle({
        kind: 'crashed',
        exit: { code: null, signal: null },
        reason: `the tool sent a message larger than ${maxLine} bytes`,
      });
    }
  });
  proc.stdout.on('error', () => {});
  proc.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
    if (stderr.length > stderrMax * 2) stderr = stderr.slice(-stderrMax);
  });
  proc.stderr.on('error', () => {});

  const timer = setTimeout(() => settle({ kind: 'timeout' }), o.timeoutMs);
  const onAbort = () => settle({ kind: 'aborted' });
  o.signal?.addEventListener('abort', onAbort, { once: true });

  void proc.spawnError.then((err) => {
    if (err) settle({ kind: 'unavailable', message: err.message });
  });
  void proc.exited.then(async (exit) => {
    // Let the last stdout chunk and queued responses drain before judging the exit.
    await new Promise((r) => setImmediate(r));
    if (!settled) {
      const tail = buf.trim();
      if (tail) {
        const msg = parseOutbound(tail);
        if (msg) onMessage(msg);
      }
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

  send(o.start);

  const result = await outcome;
  clearTimeout(timer);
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
