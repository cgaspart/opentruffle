import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

// ---------------------------------------------------------------------------
// Injectable command execution (podman CLI, systemd-creds, git, bash steps).
// Tests replace `Exec` with a fake; production uses `nodeExec`.
// ---------------------------------------------------------------------------

export interface ExecOptions {
  /** Written to stdin, then stdin is closed. */
  input?: string | Buffer;
  cwd?: string;
  /** Full environment for the child (default: the parent's). */
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
  /** Kill the child (SIGTERM, then SIGKILL after 5 s) when it runs longer. */
  timeoutMs?: number;
  /** Called per complete stdout line (stdout is still collected unless `discardStdout`). */
  onStdoutLine?: (line: string) => void | Promise<void>;
  onStderrLine?: (line: string) => void;
  /** Keep at most this many bytes of stdout/stderr (tail), default 1 MiB. */
  maxBuffer?: number;
  discardStdout?: boolean;
  /** Collect raw binary stdout into `ExecResult.stdoutBuffer` instead of UTF-8 text. */
  binaryStdout?: boolean;
  /** When `binaryStdout` is set, kill the child and set `overflow: true` if stdout exceeds `maxBuffer`. */
  failOnMaxBuffer?: boolean;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Raw stdout bytes when `binaryStdout` was requested. */
  stdoutBuffer?: Buffer;
  /** True when `failOnMaxBuffer` aborted stdout collection. */
  overflow?: boolean;
  /** Set when the child was killed by timeout or abort. */
  killed?: 'timeout' | 'abort';
}

export type Exec = (cmd: string, args: readonly string[], o?: ExecOptions) => Promise<ExecResult>;

export class ExecError extends Error {
  override name = 'ExecError';
  constructor(
    message: string,
    readonly result: ExecResult,
  ) {
    super(message);
  }
}

const tail = (s: string, max: number) => (s.length > max ? s.slice(s.length - max) : s);

/** Default maximum length of a single line buffered by `lineSplitter` (1 MiB). */
export const MAX_LINE_LENGTH = 1024 * 1024;
/** Marker emitted when an oversized line is discarded and no `onOverflow` callback is given. */
export const LINE_OVERFLOW_MARKER = '[opentruffle: line exceeded 1 MiB limit]';

/**
 * Line splitter for a byte stream; flushes the remainder on end. Uses a linear index cursor
 * (no O(n^2) re-slicing) and caps single-line memory to `maxLineLength` (default 1 MiB),
 * discarding any overflowing line until the next newline.
 */
export function lineSplitter(
  onLine: (line: string) => void,
  o: { maxLineLength?: number; onOverflow?: () => void } = {},
): { push(chunk: Buffer | string): void; end(): void } {
  const max = o.maxLineLength ?? MAX_LINE_LENGTH;
  let buf = '';
  let discarding = false;
  const decoder = new StringDecoder('utf8');
  const emitOverflow = () => {
    if (o.onOverflow) o.onOverflow();
    else onLine(LINE_OVERFLOW_MARKER);
  };
  const processText = (text: string) => {
    if (!text.length) return;
    let pos = 0;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos);
      if (discarding) {
        if (nl < 0) return;
        discarding = false;
        emitOverflow();
        pos = nl + 1;
        continue;
      }
      if (nl < 0) {
        const remaining = text.length - pos;
        if (buf.length + remaining > max) {
          buf = '';
          discarding = true;
          return;
        }
        buf += pos === 0 ? text : text.slice(pos);
        return;
      }
      const segLen = nl - pos;
      if (buf.length + segLen > max) {
        buf = '';
        emitOverflow();
        pos = nl + 1;
        continue;
      }
      let line = buf.length ? buf + text.slice(pos, nl) : text.slice(pos, nl);
      buf = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      onLine(line);
      pos = nl + 1;
    }
  };
  return {
    push(chunk) {
      processText(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    },
    end() {
      processText(decoder.end());
      if (discarding) {
        discarding = false;
        emitOverflow();
      } else if (buf.length) {
        const line = buf.endsWith('\r') ? buf.slice(0, -1) : buf;
        buf = '';
        onLine(line);
      }
    },
  };
}

const PUMP_HIGH_WATER = 64;
const PUMP_LOW_WATER = 16;

/**
 * Bounded, backpressure-aware line pump from a Readable stream to a sync or async consumer.
 * Pauses the underlying stream once queued lines reach `highWater` and resumes once drained
 * to `lowWater`, preventing a fast child process from exhausting core's heap.
 */
export function createLinePump(
  stream: Readable | null | undefined,
  onLine: (line: string) => void | Promise<void>,
  o: { maxLineLength?: number; highWater?: number; lowWater?: number } = {},
): { push(chunk: Buffer | string): void; finish(): Promise<void> } {
  const high = o.highWater ?? PUMP_HIGH_WATER;
  const low = o.lowWater ?? PUMP_LOW_WATER;
  const queue: string[] = [];
  let head = 0;
  let paused = false;
  let draining: Promise<void> | null = null;

  const pendingCount = () => queue.length - head;
  const maybeResume = () => {
    if (paused && pendingCount() <= low) {
      paused = false;
      stream?.resume();
    }
  };
  const drain = async () => {
    try {
      while (head < queue.length) {
        const line = queue[head++]!;
        if (head >= 64 && head * 2 >= queue.length) {
          queue.splice(0, head);
          head = 0;
        }
        maybeResume();
        await onLine(line);
      }
    } finally {
      queue.length = 0;
      head = 0;
      draining = null;
      maybeResume();
    }
  };
  const enqueue = (line: string) => {
    if (!draining && queue.length === head) {
      const res = onLine(line);
      if (res && typeof (res as Promise<void>).then === 'function') {
        const afterFirst = () => {
          if (head < queue.length) return drain();
          draining = null;
          maybeResume();
          return undefined;
        };
        draining = (res as Promise<void>).then(afterFirst, afterFirst);
      }
      return;
    }
    queue.push(line);
    if (!paused && pendingCount() >= high) {
      paused = true;
      stream?.pause();
    }
    draining ??= drain();
  };
  const splitter = lineSplitter(enqueue, o.maxLineLength !== undefined ? { maxLineLength: o.maxLineLength } : {});
  return {
    push(chunk) {
      splitter.push(chunk);
    },
    async finish() {
      splitter.end();
      while (draining) await draining;
    },
  };
}

/** spawn()-based Exec. Never throws for a non-zero exit; rejects only when the binary cannot start. */
export const nodeExec: Exec = (cmd, args, o = {}) =>
  new Promise((resolve, reject) => {
    const max = o.maxBuffer ?? 1024 * 1024;
    const child = spawn(cmd, [...args], {
      cwd: o.cwd,
      env: (o.env as NodeJS.ProcessEnv | undefined) ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let overflow = false;
    let killed: ExecResult['killed'];
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (why: 'timeout' | 'abort') => {
      if (child.exitCode !== null || killed) return;
      killed = why;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
      killTimer.unref();
    };
    const outPump = o.onStdoutLine ? createLinePump(child.stdout, o.onStdoutLine) : null;
    const errLines = o.onStderrLine ? lineSplitter(o.onStderrLine) : null;
    if (!o.binaryStdout) child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string | Buffer) => {
      if (o.binaryStdout) {
        if (overflow) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        if (stdoutBytes + buf.length > max) {
          if (o.failOnMaxBuffer) {
            overflow = true;
            stdoutChunks.length = 0;
            stdoutBytes = 0;
            child.kill('SIGKILL');
            return;
          }
          const combined = Buffer.concat([...stdoutChunks, buf]);
          const sliced = combined.subarray(combined.length - max);
          stdoutChunks.length = 0;
          stdoutChunks.push(Buffer.from(sliced));
          stdoutBytes = sliced.length;
        } else {
          stdoutChunks.push(buf);
          stdoutBytes += buf.length;
        }
        return;
      }
      const s = typeof d === 'string' ? d : d.toString('utf8');
      outPump?.push(s);
      if (!o.discardStdout) stdout = tail(stdout + s, max);
    });
    child.stderr.on('data', (d: string) => {
      errLines?.push(d);
      stderr = tail(stderr + d, max);
    });
    const timer = o.timeoutMs ? setTimeout(() => kill('timeout'), o.timeoutMs) : undefined;
    timer?.unref();
    const onAbort = () => kill('abort');
    if (o.signal) {
      if (o.signal.aborted) onAbort();
      else o.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      o.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code, sig) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      o.signal?.removeEventListener('abort', onAbort);
      errLines?.end();
      const finish = outPump ? outPump.finish() : Promise.resolve();
      void finish.then(() => {
        const stdoutBuffer = o.binaryStdout ? Buffer.concat(stdoutChunks) : undefined;
        resolve({
          code: code ?? (sig ? 128 : 1),
          stdout,
          stderr,
          ...(stdoutBuffer ? { stdoutBuffer } : {}),
          ...(overflow ? { overflow } : {}),
          ...(killed ? { killed } : {}),
        });
      });
    });
    child.stdin.on('error', () => {
      // The child may exit before reading stdin (EPIPE); its exit code tells the story.
    });
    if (o.input !== undefined) child.stdin.end(o.input);
    else child.stdin.end();
  });
