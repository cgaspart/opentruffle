import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { Logger } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// Sandbox runners (§4.10). A runner starts one sandbox process for one invocation and hands
// back its stdio; the bridge speaks the RPC protocol over it.
//
//  - ContainerRunner: `podman run --rm -i ot-sandbox` (or docker, for the container test tier)
//    with a 1 GB memory cap, a read-only rootfs, a read-only /tool mount, a writable /scratch
//    tmpfs, no capabilities, and `--network none` in air-gap mode.
//  - ProcessRunner: the same Python runner as a local process. No isolation at all: for
//    development and tests only.
// ---------------------------------------------------------------------------

/** The Python runtime shipped with this package (copied into the sandbox image at /opt/ot). */
export const PYTHON_DIR = fileURLToPath(new URL('../src/python/', import.meta.url));
export const RUNNER_SCRIPT = join(PYTHON_DIR, 'ot_runner.py');

/** Default sandbox image: the release image tagged locally by the installer (§6.1 step 8). */
export const DEFAULT_SANDBOX_IMAGE = 'localhost/opentruffle/sandbox:current';

export const SANDBOX_LIMITS = {
  timeoutMs: 60_000,
  memory: '1g',
  cpus: '1',
  pidsLimit: 256,
  scratchSize: '256m',
  /** Concurrent sandbox processes (each may use up to `memory`). */
  concurrency: 4,
} as const;

export interface SandboxSpec {
  /** Unique per invocation; used for the container name. */
  id: string;
  mode: 'run' | 'check';
  /** run mode: host folder holding tool.py, mounted read-only at /tool. */
  toolDir?: string;
  /** Persistent shared workspace host directory, mounted at /workspace (run mode only, never private chat). */
  workspaceDir?: string;
  /** false in air-gap mode: the container gets `--network none`. */
  network: boolean;
}

export interface SandboxExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface SandboxProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  /** Resolves when the process has exited (never rejects). */
  readonly exited: Promise<SandboxExit>;
  /** Resolves with an error when the process could not be started. */
  readonly spawnError: Promise<Error | null>;
  /** Stop the invocation, including its container. Idempotent. */
  kill(): Promise<void>;
}

export interface SandboxRunner {
  readonly kind: 'container' | 'process';
  start(spec: SandboxSpec): SandboxProcess;
}

export type SpawnFn = (cmd: string, args: readonly string[], o: SpawnOptions) => ChildProcess;

export class SandboxUnavailableError extends Error {
  override name = 'SandboxUnavailableError';
}

function killChild(child: ChildProcess, sig: NodeJS.Signals, processGroup: boolean): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (processGroup && child.pid) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // Fall back to direct child kill if the process group is already gone.
    }
  }
  try {
    child.kill(sig);
  } catch {
    // ignore
  }
}

function wrap(
  child: ChildProcess,
  onKill: () => Promise<void>,
  cleanup?: () => void,
  processGroup = false,
): SandboxProcess {
  let resolveSpawnError!: (e: Error | null) => void;
  const spawnError = new Promise<Error | null>((r) => {
    resolveSpawnError = r;
  });
  const exited = new Promise<SandboxExit>((resolve) => {
    let done = false;
    const finish = (x: SandboxExit) => {
      if (done) return;
      done = true;
      cleanup?.();
      resolve(x);
    };
    child.once('spawn', () => resolveSpawnError(null));
    child.once('error', (err) => {
      resolveSpawnError(err);
      finish({ code: null, signal: null });
    });
    child.once('close', (code, signal) => finish({ code, signal }));
  });
  // Writes after the process died must not crash core.
  child.stdin?.on('error', () => {});
  let killing: Promise<void> | null = null;
  return {
    stdin: child.stdin!,
    stdout: child.stdout!,
    stderr: child.stderr!,
    exited,
    spawnError,
    kill() {
      killing ??= (async () => {
        killChild(child, 'SIGTERM', processGroup);
        await onKill();
        const t = setTimeout(() => {
          killChild(child, 'SIGKILL', processGroup);
        }, 5000);
        t.unref();
        await exited;
        clearTimeout(t);
      })();
      return killing;
    },
  };
}

export interface ContainerRunnerOptions {
  /** `podman` (production) or `docker` (the container test tier on a dev machine). */
  engine?: 'podman' | 'docker';
  /** Binary to run (default: the engine name). */
  bin?: string;
  /** Podman libpod socket (`config.podman.socket`); passed as `--url unix://…`. */
  socket?: string;
  image?: string;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  scratchSize?: string;
  /** Relabel the /tool mount for SELinux (`:z`); default on for podman. */
  selinuxRelabel?: boolean;
  spawn?: SpawnFn;
  log?: Logger;
}

/** The engine argv for one sandbox invocation (exported for tests and `ot` diagnostics). */
export function containerArgs(spec: SandboxSpec, o: ContainerRunnerOptions = {}): string[] {
  const engine = o.engine ?? 'podman';
  const relabel = o.selinuxRelabel ?? engine === 'podman';
  const hasWorkspace = spec.mode === 'run' && Boolean(spec.workspaceDir);
  const args: string[] = [];
  if (o.socket && engine === 'podman') args.push('--url', `unix://${o.socket}`);
  args.push(
    'run',
    '--rm',
    '-i',
    '--name',
    containerName(spec.id),
    '--pull=never',
    '--init',
    '--read-only',
    '--no-hosts',
    '--memory',
    o.memory ?? SANDBOX_LIMITS.memory,
    '--memory-swap',
    o.memory ?? SANDBOX_LIMITS.memory,
    '--cpus',
    o.cpus ?? SANDBOX_LIMITS.cpus,
    '--pids-limit',
    String(o.pidsLimit ?? SANDBOX_LIMITS.pidsLimit),
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--tmpfs',
    `/scratch:rw,noexec,nosuid,nodev,size=${o.scratchSize ?? SANDBOX_LIMITS.scratchSize},mode=1777`,
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
    '--workdir',
    hasWorkspace ? '/workspace' : '/scratch',
    '--log-driver',
    'none',
    '--label',
    'dev.opentruffle.sandbox=1',
    '--env',
    'OT_SANDBOX=1',
  );
  if (hasWorkspace) {
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    if (engine === 'podman') {
      args.push('--userns', 'keep-id');
      if (uid !== undefined && gid !== undefined) {
        args.push('--user', `${uid}:${gid}`);
      }
      args.push('--volume', `${spec.workspaceDir}:/workspace:rw,noexec,nosuid,nodev${relabel ? ',z' : ''}`);
    } else {
      if (uid !== undefined && gid !== undefined) {
        args.push('--user', `${uid}:${gid}`);
      }
      args.push('--volume', `${spec.workspaceDir}:/workspace:rw${relabel ? ',z' : ''}`);
    }
    args.push('--env', 'OT_WORKSPACE=/workspace', '--env', 'HOME=/tmp');
  }
  if (!spec.network) args.push('--network', 'none');
  else if (engine === 'podman') args.push('--network=pasta:--no-map-gw');
  if (spec.mode === 'run') {
    if (!spec.toolDir) throw new Error('run mode needs toolDir');
    args.push('--volume', `${spec.toolDir}:/tool:ro${relabel ? ',z' : ''}`);
  }
  args.push(o.image ?? DEFAULT_SANDBOX_IMAGE);
  if (spec.mode === 'run') args.push('--tool', '/tool/tool.py');
  return args;
}

export const containerName = (id: string) => `ot-sandbox-${id.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 40)}`;

/** `podman run --rm -i ot-sandbox` per invocation (§4.10). */
export function createContainerRunner(o: ContainerRunnerOptions = {}): SandboxRunner {
  const engine = o.engine ?? 'podman';
  const bin = o.bin ?? engine;
  const spawn = o.spawn ?? (nodeSpawn as SpawnFn);
  const remove = (name: string) =>
    new Promise<void>((resolve) => {
      const args = [...(o.socket && engine === 'podman' ? ['--url', `unix://${o.socket}`] : []), 'rm', '-f', name];
      let child: ChildProcess;
      try {
        child = spawn(bin, args, { stdio: 'ignore' });
      } catch {
        resolve();
        return;
      }
      const t = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 15_000);
      t.unref();
      child.once('error', () => {
        clearTimeout(t);
        resolve();
      });
      child.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
  return {
    kind: 'container',
    start(spec) {
      const args = containerArgs(spec, o);
      const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      return wrap(child, () => remove(containerName(spec.id)));
    },
  };
}

export interface ProcessRunnerOptions {
  /** Python interpreter (default `python3`). */
  python?: string;
  spawn?: SpawnFn;
  log?: Logger;
}

/**
 * Runs the sandbox runner as a plain local process: no container, no resource limits, no network
 * isolation. Development and tests only.
 */
export function createProcessRunner(o: ProcessRunnerOptions = {}): SandboxRunner {
  const python = o.python ?? 'python3';
  const spawn = o.spawn ?? (nodeSpawn as SpawnFn);
  o.log?.warn('sandbox: using the process runner; self-authored tools run without isolation');
  return {
    kind: 'process',
    start(spec) {
      const scratch = mkdtempSync(join(tmpdir(), 'ot-sandbox-'));
      const workspaceDir = spec.mode === 'run' ? spec.workspaceDir : undefined;
      const args = ['-I', '-B', RUNNER_SCRIPT];
      if (spec.mode === 'run') {
        if (!spec.toolDir) throw new Error('run mode needs toolDir');
        args.push('--tool', join(spec.toolDir, 'tool.py'));
      }
      const processGroup = process.platform !== 'win32';
      const child = spawn(python, args, {
        cwd: workspaceDir ?? scratch,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: processGroup,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: scratch,
          TMPDIR: scratch,
          LANG: 'C.UTF-8',
          OT_SANDBOX: '1',
          ...(workspaceDir ? { OT_WORKSPACE: workspaceDir } : {}),
        },
      });
      return wrap(
        child,
        async () => {},
        () => rmSync(scratch, { recursive: true, force: true }),
        processGroup,
      );
    },
  };
}
