import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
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
 *     --group-add keep-groups --memory 96g -v <base>:/base:ro -v <data>/dream/<night>:/work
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
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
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
  extraRunArgs?: string[];
  spawn?: SpawnFn;
}

export interface DoctorRunOptions {
  workDir: string;
  maxSeqLen?: number;
  steps?: number;
}

export interface ContainerTrainer extends TrainerRunner {
  doctor(o: DoctorRunOptions, signal: AbortSignal, onLine: (line: unknown) => void): Promise<{ code: number }>;
  /** The argv of `run` for a night (exposed for tests and `ot dream`). */
  runArgs(configPath: string): string[];
}

export function createContainerTrainer(o: ContainerTrainerOptions): ContainerTrainer {
  const bin = o.bin ?? 'podman';
  const isDocker = o.runtime ? o.runtime === 'docker' : basename(bin).includes('docker');
  const doSpawn: SpawnFn = o.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }));
  const stopTimeoutS = o.stopTimeoutS ?? 45;
  const log = o.log;

  const common = (name: string, work: string, adapters: string): string[] => [
    'run',
    '--rm',
    '--name',
    name,
    ...(o.devices ?? ['/dev/kfd', '/dev/dri']).flatMap((d) => ['--device', d]),
    ...(isDocker ? [] : ['--group-add', 'keep-groups']),
    '--memory',
    o.memory ?? '96g',
    '-v',
    `${o.paths.baseModel}:${CONTAINER.base}:ro`,
    '-v',
    `${work}:${CONTAINER.work}`,
    '-v',
    `${adapters}:${CONTAINER.adapters}`,
    '-v',
    `${o.paths.evals}:${CONTAINER.evals}:ro`,
    ...(o.extraRunArgs ?? []),
    o.image,
  ];

  const containerName = (work: string) =>
    `ot-dream-trainer-${basename(work).replace(/[^A-Za-z0-9_.-]/g, '_')}`.slice(0, 120);

  const runArgs = (configPath: string) => {
    const work = dirname(configPath);
    return [
      ...common(containerName(work), work, o.paths.adapters),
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
    await quick([...(o.binArgs ?? []), 'rm', '-f', name]);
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
      const stderrTail: string[] = [];
      const onAbort = () => {
        log.info('dream: stopping the trainer container', { name });
        void quick([...(o.binArgs ?? []), 'stop', '-t', String(stopTimeoutS), name]);
        killTimer = setTimeout(() => child.kill('SIGKILL'), (stopTimeoutS + 15) * 1000);
        killTimer.unref?.();
      };
      signal.addEventListener('abort', onAbort, { once: true });
      // An abort between the check above and the listener would otherwise be lost.
      if (signal.aborted) {
        signal.removeEventListener('abort', onAbort);
        onAbort();
      }
      if (child.stdout) {
        createInterface({ input: child.stdout }).on('line', (line) => {
          const parsed = parseTrainerLine(line);
          try {
            onLine(parsed ?? line);
          } catch (e) {
            log.warn('dream: trainer line handler failed', { err: errorMessage(e) });
          }
        });
      }
      if (child.stderr) {
        createInterface({ input: child.stderr }).on('line', (line) => {
          stderrTail.push(line);
          if (stderrTail.length > 40) stderrTail.shift();
          log.debug('dream-trainer', { line });
        });
      }
      const finish = (code: number) => {
        signal.removeEventListener('abort', onAbort);
        if (killTimer) clearTimeout(killTimer);
        if (code !== 0 && code !== 143) log.warn('dream: trainer exited', { code, stderr: stderrTail.slice(-10) });
        resolve({ code });
      };
      child.on('error', (e) => {
        onLine({ type: 'error', message: `trainer process error: ${errorMessage(e)}`, fatal: true });
        finish(127);
      });
      child.on('close', (code, sig) => finish(code ?? (sig === 'SIGKILL' ? 137 : 143)));
    });
  }

  function quick(args: string[]): Promise<number> {
    return new Promise((resolve) => {
      try {
        const c = doSpawn(bin, args);
        c.on('error', () => resolve(-1));
        c.on('close', (code) => resolve(code ?? -1));
      } catch {
        resolve(-1);
      }
    });
  }

  return {
    runArgs,
    run(configPath, signal, onLine) {
      const work = dirname(configPath);
      return exec(runArgs(configPath), containerName(work), signal, onLine);
    },
    doctor(d, signal, onLine) {
      mkdirSync(d.workDir, { recursive: true });
      const args = [
        ...common(`ot-dream-doctor`, d.workDir, join(d.workDir, 'adapters')),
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
