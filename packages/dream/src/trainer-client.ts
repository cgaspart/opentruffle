import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  type Logger,
  TrainerConfig,
  type TrainerConfigInput,
  TrainerEvalsFile,
  TrainerLine,
  TrainerMetricsFile,
} from '@opentruffle/shared';
import { CONTAINER, type DreamPaths, type TrainerRunner } from './context.js';
import { errorMessage } from './util.js';

/**
 * The trainer container (§4.7.3) and its file contract (shared/dream.ts):
 *   in:  dream/<night>/config.json (TrainerConfig), dream/<night>/dataset.jsonl (DatasetRecord)
 *   out: stdout TrainerLine JSONL, dream/<night>/evals.json, adapters/<id>/metrics.json (written last)
 *
 * Run (rootless podman), with the eval pack mounted read-only and the user's video/render groups
 * kept so /dev/kfd and /dev/dri are usable:
 *   podman run --rm --name ot-dream-trainer-<night> --device /dev/kfd --device /dev/dri
 *     --group-add keep-groups --memory 96g --network none -v <base>:/base:ro -v <data>/dream/<night>:/work
 *     -v <data>/adapters:/adapters -v <data>/evals:/evals:ro <image> ot-dream run --config /work/config.json
 */

export interface TrainerConfigOptions {
  night: string;
  outputAdapterId: string;
  /** Active adapter id (init + teacher + best); null on the first night (base model). */
  activeAdapterId: string | null;
  deadline: number;
  consolidation: boolean;
  seed?: number;
  /** Restrict the likelihood metrics (tests); default all 15. */
  metrics?: string[];
}

const adapterDir = (id: string | null) => (id ? `${CONTAINER.adapters}/${id}` : null);

export function buildTrainerConfig(o: TrainerConfigOptions): TrainerConfig {
  const input: TrainerConfigInput = {
    schema_version: 1,
    night: o.night,
    base_model_dir: CONTAINER.base,
    work_dir: CONTAINER.work,
    adapters_dir: CONTAINER.adapters,
    output_adapter_id: o.outputAdapterId,
    // Continual training starts from the active adapter; a consolidation night starts from the base.
    init_adapter_dir: o.consolidation ? null : adapterDir(o.activeAdapterId),
    teacher_adapter_dir: adapterDir(o.activeAdapterId),
    best_adapter_dir: adapterDir(o.activeAdapterId),
    deadline: Math.floor(o.deadline),
    consolidation: o.consolidation,
    seed: o.seed ?? 1234,
    evals: { pack_dir: CONTAINER.evals, ...(o.metrics ? { metrics: o.metrics } : {}) },
  };
  return TrainerConfig.parse(input);
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function writeTrainerConfig(nightDir: string, cfg: TrainerConfig): string {
  const path = join(nightDir, 'config.json');
  writeJsonAtomic(path, cfg);
  return path;
}

export interface TrainerOutputs {
  evals: TrainerEvalsFile | null;
  metrics: TrainerMetricsFile | null;
  problems: string[];
}

/** Read the authoritative output files (evals.json, metrics.json). Missing or invalid → null + a problem. */
export function readTrainerOutputs(nightDir: string, adapterHostDir: string): TrainerOutputs {
  const problems: string[] = [];
  const read = <T>(
    path: string,
    schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  ) => {
    if (!existsSync(path)) {
      problems.push(`${basename(path)} is missing`);
      return null;
    }
    try {
      const r = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      if (r.success) return r.data;
      problems.push(`${basename(path)} does not match the trainer contract`);
    } catch (e) {
      problems.push(`${basename(path)} is unreadable: ${errorMessage(e)}`);
    }
    return null;
  };
  return {
    evals: read(join(nightDir, 'evals.json'), TrainerEvalsFile),
    metrics: read(join(adapterHostDir, 'metrics.json'), TrainerMetricsFile),
    problems,
  };
}

/** Parse one stdout line of the trainer protocol (unknown shapes are returned as null). */
export function parseTrainerLine(line: unknown): TrainerLine | null {
  let v = line;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s.startsWith('{')) return null;
    try {
      v = JSON.parse(s);
    } catch {
      return null;
    }
  }
  const r = TrainerLine.safeParse(v);
  return r.success ? r.data : null;
}

// ---------------------------------------------------------------------------
// Container runner
// ---------------------------------------------------------------------------

export type SpawnFn = (cmd: string, args: string[]) => ChildProcess;

export interface ContainerTrainerOptions {
  image: string;
  paths: DreamPaths;
  log: Logger;
  /** Container CLI (default `podman`); `docker` drops the podman-only `keep-groups`. */
  bin?: string;
  /** Arguments placed before the subcommand (e.g. a wrapper script). */
  binArgs?: string[];
  /** Container runtime flavour (default: `docker` when the binary is named so, else `podman`). */
  runtime?: 'podman' | 'docker';
  memory?: string;
  devices?: string[];
  /** Seconds a stopped trainer gets to checkpoint before it is killed. */
  stopTimeoutS?: number;
  /** Extra `run` flags. The container gets `--network none` unless one of them names a network. */
  extraRunArgs?: string[];
  spawn?: SpawnFn;
}

export interface DoctorRunOptions {
  workDir: string;
  maxSeqLen?: number;
  steps?: number;
}

const MAX_STDOUT_LINE_BYTES = 256 * 1024;
const MAX_STDERR_LINE_BYTES = 16 * 1024;
const MAX_ORPHAN_LIST_BYTES = 64 * 1024;
const ORPHAN_NAME_RE = /^ot-dream-(?:trainer-.+|doctor)$/;

function validateMountPath(p: string, label: string): string {
  if (!p || /[:\0\r\n]/.test(p)) {
    throw new RangeError(`invalid trainer ${label} mount path: ${JSON.stringify(p)}`);
  }
  return p;
}

/** Stream lines with a hard per-line byte cap so an unruly container cannot OOM core. */
function readBoundedLines(stream: Readable, maxBytes: number, onLine: (line: string) => void): void {
  let chunks: Buffer[] = [];
  let len = 0;
  let overflow = false;
  const flush = () => {
    if (chunks.length > 0) {
      const text = Buffer.concat(chunks, len).toString('utf8').replace(/\r$/, '');
      chunks = [];
      len = 0;
      onLine(overflow ? `${text}…[truncated]` : text);
    } else if (overflow) {
      onLine('[truncated]');
    }
    overflow = false;
  };
  stream.on('data', (raw: Buffer | string) => {
    const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) {
        if (!overflow && i > start) {
          const take = Math.min(i - start, maxBytes - len);
          if (take > 0) {
            chunks.push(buf.subarray(start, start + take));
            len += take;
          }
          if (take < i - start) overflow = true;
        }
        flush();
        start = i + 1;
      }
    }
    if (!overflow && start < buf.length) {
      const take = Math.min(buf.length - start, maxBytes - len);
      if (take > 0) {
        chunks.push(buf.subarray(start, start + take));
        len += take;
      }
      if (take < buf.length - start) overflow = true;
    }
  });
  stream.on('end', () => {
    if (chunks.length > 0 || overflow) flush();
  });
}

export interface ContainerTrainer extends TrainerRunner {
  doctor(o: DoctorRunOptions, signal: AbortSignal, onLine: (line: unknown) => void): Promise<{ code: number }>;
  stopOrphans(): Promise<void>;
  /** The argv of `run` for a night (exposed for tests and `ot dream`). */
  runArgs(configPath: string): string[];
}

export function createContainerTrainer(o: ContainerTrainerOptions): ContainerTrainer {
  const bin = o.bin ?? 'podman';
  const isDocker = o.runtime ? o.runtime === 'docker' : basename(bin).includes('docker');
  const doSpawn: SpawnFn = o.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
  const stopTimeoutS = o.stopTimeoutS ?? 45;
  const log = o.log;

  const namesNetwork = (o.extraRunArgs ?? []).some((a) => /^--(?:network|net)(?:=|$)/.test(a));

  const common = (name: string, work: string, adapters: string, includeEvals = true): string[] => {
    const baseSrc = validateMountPath(o.paths.baseModel, 'base');
    const workSrc = validateMountPath(work, 'work');
    const adaptersSrc = validateMountPath(adapters, 'adapters');
    const evalsMount = includeEvals ? ['-v', `${validateMountPath(o.paths.evals, 'evals')}:${CONTAINER.evals}:ro`] : [];
    return [
      'run',
      '--rm',
      '--name',
      name,
      ...(o.devices ?? ['/dev/kfd', '/dev/dri']).flatMap((d) => ['--device', d]),
      ...(isDocker ? [] : ['--group-add', 'keep-groups']),
      '--memory',
      o.memory ?? '96g',
      // The trainer reads the owner's conversations and may run model code shipped with the base
      // checkpoint; it needs no network (the smoke test's llama-server stays on the loopback).
      ...(namesNetwork ? [] : ['--network', 'none']),
      '-v',
      `${baseSrc}:${CONTAINER.base}:ro`,
      '-v',
      `${workSrc}:${CONTAINER.work}`,
      '-v',
      `${adaptersSrc}:${CONTAINER.adapters}`,
      ...evalsMount,
      ...(o.extraRunArgs ?? []),
      o.image,
    ];
  };

  const containerName = (work: string) =>
    `ot-dream-trainer-${basename(work).replace(/[^A-Za-z0-9_.-]/g, '_')}`.slice(0, 120);

  const runArgs = (configPath: string) => {
    const work = dirname(configPath);
    return [
      ...common(containerName(work), work, o.paths.adapters, true),
      'ot-dream',
      'run',
      '--config',
      `${CONTAINER.work}/config.json`,
    ];
  };

  async function exec(
    args: string[],
    name: string,
    signal: AbortSignal,
    onLine: (line: unknown) => void,
  ): Promise<{ code: number }> {
    if (signal.aborted) return { code: 143 };
    // A container left behind by a crashed core would block the name.
    await quick([...(o.binArgs ?? []), 'rm', '-f', name], 15_000);
    // A wake or shutdown that landed during the removal: never start the container.
    if (signal.aborted) return { code: 143 };
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = doSpawn(bin, [...(o.binArgs ?? []), ...args]);
      } catch (e) {
        log.error('dream: could not start the trainer container', { err: errorMessage(e) });
        onLine({ type: 'error', message: `could not start the trainer: ${errorMessage(e)}`, fatal: true });
        resolve({ code: 127 });
        return;
      }
      let killTimer: NodeJS.Timeout | undefined;
      let retryTimer: NodeJS.Timeout | undefined;
      let retryWake: (() => void) | undefined;
      let exited = false;
      let aborted = false;
      let settled = false;
      let stopPromise: Promise<void> | null = null;
      const stderrTail: string[] = [];

      const waitRetry = (ms: number) =>
        new Promise<void>((r) => {
          retryWake = r;
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            retryWake = undefined;
            r();
          }, ms);
          retryTimer.unref?.();
        });

      const stopContainer = async () => {
        const timeoutMs = (stopTimeoutS + 15) * 1000;
        for (let attempt = 0; attempt < 3; attempt++) {
          const rc = await quick([...(o.binArgs ?? []), 'stop', '-t', String(stopTimeoutS), name], timeoutMs);
          if (rc === 0 || exited) return;
          if (attempt < 2) await waitRetry(250);
          if (exited) return;
        }
      };

      const onAbort = () => {
        if (aborted) return;
        aborted = true;
        log.info('dream: stopping the trainer container', { name });
        try {
          child.kill('SIGTERM');
        } catch {
          // child may already be gone
        }
        stopPromise = stopContainer();
        killTimer = setTimeout(
          () => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            void quick([...(o.binArgs ?? []), 'rm', '-f', name], 15_000);
          },
          (stopTimeoutS + 15) * 1000,
        );
        killTimer.unref?.();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      // An abort between the check above and the listener would otherwise be lost.
      if (signal.aborted) {
        signal.removeEventListener('abort', onAbort);
        onAbort();
      }
      if (child.stdout) {
        readBoundedLines(child.stdout, MAX_STDOUT_LINE_BYTES, (line) => {
          const parsed = parseTrainerLine(line);
          try {
            onLine(parsed ?? line);
          } catch (e) {
            log.warn('dream: trainer line handler failed', { err: errorMessage(e) });
          }
        });
      }
      if (child.stderr) {
        readBoundedLines(child.stderr, MAX_STDERR_LINE_BYTES, (line) => {
          stderrTail.push(line);
          if (stderrTail.length > 40) stderrTail.shift();
          log.debug('dream-trainer', { line });
        });
      }
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        exited = true;
        signal.removeEventListener('abort', onAbort);
        if (killTimer) clearTimeout(killTimer);
        if (retryTimer) {
          clearTimeout(retryTimer);
          retryTimer = undefined;
          retryWake?.();
          retryWake = undefined;
        }
        const finalize = async () => {
          if (aborted || code !== 0) {
            if (stopPromise) await stopPromise;
            // Always confirm the container is gone before resolving so restoreEngines() never
            // reloads ot-llm-core while the trainer still holds GPU GTT.
            await quick([...(o.binArgs ?? []), 'rm', '-f', name], 15_000);
          }
          if (code !== 0 && code !== 143) log.warn('dream: trainer exited', { code, stderr: stderrTail.slice(-10) });
          resolve({ code });
        };
        void finalize();
      };
      child.on('error', (e) => {
        onLine({ type: 'error', message: `trainer process error: ${errorMessage(e)}`, fatal: true });
        finish(127);
      });
      child.on('close', (code, sig) => finish(code ?? (sig === 'SIGKILL' ? 137 : 143)));
    });
  }

  function quick(args: string[], timeoutMs = 30_000): Promise<number> {
    return new Promise((resolve) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (code: number) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(code);
      };
      try {
        const c = o.spawn ? o.spawn(bin, args) : spawn(bin, args, { stdio: 'ignore' });
        c.stdout?.resume();
        c.stderr?.resume();
        timer = setTimeout(() => {
          try {
            c.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(-1);
        }, timeoutMs);
        timer.unref?.();
        c.on('error', () => finish(-1));
        c.on('close', (code) => finish(code ?? -1));
      } catch {
        finish(-1);
      }
    });
  }

  function quickCapture(args: string[], timeoutMs = 15_000): Promise<{ code: number; stdout: string }> {
    return new Promise((resolve) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const chunks: Buffer[] = [];
      let total = 0;
      const finish = (code: number) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve({ code, stdout: Buffer.concat(chunks, total).toString('utf8') });
      };
      try {
        const c = o.spawn ? o.spawn(bin, args) : spawn(bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
        c.stderr?.resume();
        c.stdout?.on('data', (raw: Buffer | string) => {
          const buf = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : raw;
          const take = Math.min(buf.length, MAX_ORPHAN_LIST_BYTES - total);
          if (take > 0) {
            chunks.push(buf.subarray(0, take));
            total += take;
          }
        });
        timer = setTimeout(() => {
          try {
            c.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(-1);
        }, timeoutMs);
        timer.unref?.();
        c.on('error', () => finish(-1));
        c.on('close', (code) => finish(code ?? -1));
      } catch {
        finish(-1);
      }
    });
  }

  async function listOrphans(): Promise<string[]> {
    const res = await quickCapture([...(o.binArgs ?? []), 'ps', '-a', '--format', '{{.Names}}'], 15_000);
    if (res.code !== 0 || Buffer.byteLength(res.stdout) >= MAX_ORPHAN_LIST_BYTES) {
      throw new Error(`could not get a complete container list during orphan cleanup (exit ${res.code})`);
    }
    return res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => ORPHAN_NAME_RE.test(s));
  }

  async function stopOrphans(): Promise<void> {
    let verify = false;
    for (const name of await listOrphans()) {
      log.warn('dream: stopping orphaned trainer container', { name });
      await quick([...(o.binArgs ?? []), 'stop', '-t', '15', name], 30_000);
      // The container may already have disappeared because the trainer uses --rm.
      if ((await quick([...(o.binArgs ?? []), 'rm', '-f', name], 15_000)) !== 0) verify = true;
    }
    if (verify && (await listOrphans()).length) throw new Error('could not remove orphaned Dream containers');
  }

  return {
    runArgs,
    stopOrphans,
    run(configPath, signal, onLine) {
      try {
        mkdirSync(o.paths.adapters, { recursive: true });
      } catch (e) {
        if (!o.spawn) throw e;
      }
      const work = dirname(configPath);
      return exec(runArgs(configPath), containerName(work), signal, onLine);
    },
    doctor(d, signal, onLine) {
      mkdirSync(d.workDir, { recursive: true });
      const adaptersDir = join(d.workDir, 'adapters');
      mkdirSync(adaptersDir, { recursive: true });
      const args = [
        ...common(`ot-dream-doctor`, d.workDir, adaptersDir, existsSync(o.paths.evals)),
        'ot-dream',
        'doctor',
        '--base',
        CONTAINER.base,
        '--work',
        CONTAINER.work,
        ...(d.steps ? ['--steps', String(d.steps)] : []),
        ...(d.maxSeqLen ? ['--max-seq-len', String(d.maxSeqLen)] : []),
      ];
      return exec(args, 'ot-dream-doctor', signal, onLine);
    },
  };
}
