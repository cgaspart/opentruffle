import { connect } from 'node:net';

// ---------------------------------------------------------------------------
// App runners (§4.9 Runtime): PodmanRunner (rootless containers) in production, ProcessRunner
// (plain child processes) for local apps, development and the integration tier (§7.1).
// ---------------------------------------------------------------------------

export interface AppWorkload {
  appId: string;
  /** Null for install-scope work (bash install steps). */
  connectionId: string | null;
  /** Container image (PodmanRunner). */
  image?: string;
  /** App source directory (ProcessRunner: the working directory). */
  sourceDir?: string;
  /** argv; for containers it overrides the image CMD. */
  command?: string[];
  /** Environment for the app (secrets included); never logged. */
  env: Record<string, string>;
  /** Host directory exposed to the app as /data (container) or `OT_DATA_DIR` (process). */
  dataDir: string;
  /** Allowed egress hosts from the manifest, or `'none'` to disable container networking (`--network none`). */
  egress?: string[] | 'none';
}

export interface ForegroundSpec extends AppWorkload {
  /** Port the MCP server listens on inside the container (manifest `foreground.mcp.port`). */
  port: number;
  /** MCP endpoint path (manifest `foreground.mcp.path`). */
  path: string;
}

export interface ForegroundHandle {
  /** Streamable HTTP endpoint of the app's MCP server (host-reachable). */
  readonly url: string;
  /** Container-network endpoint for peer containers on `ot-apps` (PodmanRunner only). */
  readonly internalUrl?: string;
  readonly alive: boolean;
  stop(): Promise<void>;
  /** Called once when the server exits on its own (crash, OOM). */
  onExit(fn: (info: { code: number | null; stderrTail: string }) => void): void;
}

export interface RunOptions {
  onStdoutLine(line: string): void | Promise<void>;
  onStderrLine?(line: string): void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RunOutcome {
  code: number;
  stderrTail: string;
  killed?: 'timeout' | 'abort';
}

export interface AppRunner {
  readonly kind: 'podman' | 'process';
  /** Start the foreground MCP server and wait until it accepts connections. */
  startForeground(spec: ForegroundSpec): Promise<ForegroundHandle>;
  /** Run a command to completion (background cycle, bash install step), streaming stdout lines. */
  run(spec: AppWorkload & { command: string[] }, o: RunOptions): Promise<RunOutcome>;
}

export class RunnerError extends Error {
  override name = 'RunnerError';
}

/** Wait until a TCP port accepts connections. */
export async function waitForPort(
  host: string,
  port: number,
  o: { timeoutMs?: number; signal?: AbortSignal; isAlive?: () => boolean } = {},
): Promise<void> {
  const deadline = Date.now() + (o.timeoutMs ?? 20_000);
  let delay = 25;
  for (;;) {
    if (o.signal?.aborted) throw new RunnerError('aborted while waiting for the app to start');
    if (o.isAlive && !o.isAlive()) throw new RunnerError('the app exited before it accepted connections');
    const ok = await new Promise<boolean>((resolve) => {
      const s = connect({ host, port });
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => {
        s.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    if (Date.now() > deadline) throw new RunnerError(`the app did not listen on ${host}:${port} in time`);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 250);
  }
}

/**
 * Wait until an HTTP server answers at `url` (any status counts). Used for published container
 * ports: the rootless port forwarder accepts TCP connections before the app listens, so a bare
 * TCP connect would report ready too early.
 */
export async function waitForHttp(
  url: string,
  o: { timeoutMs?: number; isAlive?: () => boolean; fetch?: typeof fetch } = {},
): Promise<void> {
  const f = o.fetch ?? globalThis.fetch;
  const u = new URL(url);
  const deadline = Date.now() + (o.timeoutMs ?? 20_000);
  let delay = 50;
  for (;;) {
    if (o.isAlive && !o.isAlive()) throw new RunnerError('the app exited before it accepted connections');
    const ok = await f(u, { method: 'GET', signal: AbortSignal.timeout(2000) }).then(
      async (res) => {
        await res.body?.cancel().catch(() => undefined);
        return true;
      },
      () => false,
    );
    if (ok) return;
    if (Date.now() > deadline) throw new RunnerError(`the app did not listen on ${u.host} in time`);
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 500);
  }
}

export const tailText = (s: string, max = 4000) => (s.length > max ? s.slice(s.length - max) : s);
