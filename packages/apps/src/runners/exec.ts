import { spawn } from 'node:child_process';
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
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Keep at most this many bytes of stdout/stderr (tail), default 1 MiB. */
  maxBuffer?: number;
  discardStdout?: boolean;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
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

/**
 * Line splitter for a byte stream; flushes the remainder on end. Bytes are decoded with a
 * streaming UTF-8 decoder, so a multi-byte character split across two reads stays intact.
 */
export function lineSplitter(onLine: (line: string) => void): { push(chunk: Buffer | string): void; end(): void } {
  let buf = '';
  const decoder = new StringDecoder('utf8');
  return {
    push(chunk) {
      buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let i = buf.indexOf('\n');
      while (i >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '');
        buf = buf.slice(i + 1);
        onLine(line);
        i = buf.indexOf('\n');
      }
    },
    end() {
      buf += decoder.end();
      if (buf.length) onLine(buf.replace(/\r$/, ''));
      buf = '';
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
    let killed: ExecResult['killed'];
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (why: 'timeout' | 'abort') => {
      if (child.exitCode !== null || killed) return;
      killed = why;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
      killTimer.unref();
    };
    const outLines = o.onStdoutLine ? lineSplitter(o.onStdoutLine) : null;
    const errLines = o.onStderrLine ? lineSplitter(o.onStderrLine) : null;
    // Decode as UTF-8 streams so characters split across pipe reads are not mangled.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      outLines?.push(d);
      if (!o.discardStdout) stdout = tail(stdout + d, max);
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
      o.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code, sig) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      o.signal?.removeEventListener('abort', onAbort);
      outLines?.end();
      errLines?.end();
      resolve({ code: code ?? (sig ? 128 : 1), stdout, stderr, ...(killed ? { killed } : {}) });
    });
    child.stdin.on('error', () => {
      // The child may exit before reading stdin (EPIPE); its exit code tells the story.
    });
    if (o.input !== undefined) child.stdin.end(o.input);
    else child.stdin.end();
  });
