import { type ChildProcess, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import type { Logger } from '@opentruffle/shared';
import { createLinePump, lineSplitter } from './exec.js';
import {
  type AppRunner,
  type AppWorkload,
  type ForegroundHandle,
  type ForegroundSpec,
  RunnerError,
  type RunOptions,
  type RunOutcome,
  tailText,
  waitForPort,
} from './types.js';

// ---------------------------------------------------------------------------
// ProcessRunner: runs an app as plain child processes on the host (local apps, development,
// integration tests). No isolation beyond a scrubbed environment and a dedicated data dir.
// The MCP server binds 127.0.0.1 on a free port passed as OT_MCP_PORT.
// ---------------------------------------------------------------------------

export interface ProcessRunnerOptions {
  log?: Logger;
  /** Extra variables every app gets (e.g. PATH tweaks for uv/python in dev). */
  baseEnv?: Record<string, string>;
  /** How long to wait for the MCP port (default 20 s). */
  startTimeoutMs?: number;
}

/** Host variables an app process may inherit; everything else (credentials, tokens) is dropped. */
const INHERITED_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'SYSTEMROOT', 'UV_CACHE_DIR', 'UV_PYTHON'];

export function scrubbedEnv(extra: Record<string, string>, base: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of INHERITED_ENV) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, PYTHONUNBUFFERED: '1', ...base, ...extra };
}

/** Ask the OS for a free loopback port. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function killTree(child: ChildProcess, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    // Detached children lead their own process group: signal the whole group (uv → python).
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

export function createProcessRunner(o: ProcessRunnerOptions = {}): AppRunner {
  const log = o.log;

  const spawnApp = (spec: AppWorkload & { command: string[] }, extraEnv: Record<string, string>) => {
    if (!spec.command.length) throw new RunnerError('no command to run');
    mkdirSync(spec.dataDir, { recursive: true, mode: 0o700 });
    const [cmd, ...args] = spec.command;
    return spawn(cmd!, args, {
      cwd: spec.sourceDir ?? spec.dataDir,
      env: scrubbedEnv({ ...spec.env, OT_DATA_DIR: spec.dataDir, ...extraEnv }, o.baseEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
  };

  return {
    kind: 'process',

    async startForeground(spec: ForegroundSpec): Promise<ForegroundHandle> {
      if (!spec.command?.length) {
        throw new RunnerError(`${spec.appId}: no foreground command (set foreground.command in opentruffle.app.yaml)`);
      }
      const port = await freePort();
      const child = spawnApp(
        { ...spec, command: spec.command },
        { OT_MCP_HOST: '127.0.0.1', OT_MCP_PORT: String(port), OT_MCP_PATH: spec.path },
      );
      let stderr = '';
      let exited = false;
      const exitFns: ((i: { code: number | null; stderrTail: string }) => void)[] = [];
      let stopping = false;
      const errLines = lineSplitter((line) => {
        stderr = tailText(`${stderr}${line}\n`);
        log?.debug('app stderr', { app: spec.appId, connection: spec.connectionId, line });
      });
      child.stderr?.setEncoding('utf8');
      child.stdout?.setEncoding('utf8');
      child.stderr?.on('data', (d: string) => errLines.push(d));
      child.stdout?.on('data', (d: string) => {
        log?.trace('app stdout', { app: spec.appId, line: d.trimEnd() });
      });
      const exitedP = new Promise<void>((resolve) => {
        child.once('exit', (code) => {
          exited = true;
          errLines.end();
          if (!stopping) {
            log?.warn('app server exited', { app: spec.appId, connection: spec.connectionId, code });
            for (const fn of exitFns) fn({ code, stderrTail: stderr });
          }
          resolve();
        });
      });
      child.once('error', (err) => {
        stderr = tailText(`${stderr}${err.message}\n`);
        exited = true;
      });
      const stop = async () => {
        if (exited) return;
        stopping = true;
        killTree(child, 'SIGTERM');
        const t = setTimeout(() => killTree(child, 'SIGKILL'), 5000);
        t.unref();
        await exitedP;
        clearTimeout(t);
      };
      try {
        await waitForPort('127.0.0.1', port, { timeoutMs: o.startTimeoutMs ?? 20_000, isAlive: () => !exited });
      } catch (err) {
        await stop();
        throw new RunnerError(`${(err as Error).message}${stderr ? `\n${tailText(stderr, 1500)}` : ''}`);
      }
      log?.info('app server started', { app: spec.appId, connection: spec.connectionId, port });
      return {
        url: `http://127.0.0.1:${port}${spec.path}`,
        get alive() {
          return !exited;
        },
        stop,
        onExit(fn) {
          exitFns.push(fn);
        },
      };
    },

    run(spec, ro: RunOptions): Promise<RunOutcome> {
      return new Promise((resolve, reject) => {
        let child: ChildProcess;
        try {
          child = spawnApp(spec, {});
        } catch (err) {
          reject(err);
          return;
        }
        let stderr = '';
        let killed: RunOutcome['killed'];
        let killTimer: NodeJS.Timeout | undefined;
        const out = createLinePump(child.stdout, (l) => ro.onStdoutLine(l));
        const err = lineSplitter((l) => {
          stderr = tailText(`${stderr}${l}\n`);
          ro.onStderrLine?.(l);
        });
        child.stdout?.on('data', (d: Buffer) => out.push(d));
        child.stderr?.on('data', (d: Buffer) => err.push(d));
        const kill = (why: 'timeout' | 'abort') => {
          if (killed) return;
          killed = why;
          killTree(child, 'SIGTERM');
          killTimer = setTimeout(() => killTree(child, 'SIGKILL'), 5000);
          killTimer.unref();
        };
        const timer = ro.timeoutMs ? setTimeout(() => kill('timeout'), ro.timeoutMs) : undefined;
        timer?.unref();
        const onAbort = () => kill('abort');
        if (ro.signal?.aborted) onAbort();
        else ro.signal?.addEventListener('abort', onAbort, { once: true });
        child.once('error', (e) => {
          if (timer) clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          ro.signal?.removeEventListener('abort', onAbort);
          reject(new RunnerError(`cannot start ${spec.command[0]}: ${e.message}`));
        });
        child.once('close', (code, sig) => {
          if (timer) clearTimeout(timer);
          if (killTimer) clearTimeout(killTimer);
          ro.signal?.removeEventListener('abort', onAbort);
          err.end();
          void out.finish().then(() => {
            resolve({ code: code ?? (sig ? 128 : 1), stderrTail: stderr, ...(killed ? { killed } : {}) });
          });
        });
      });
    },
  };
}
