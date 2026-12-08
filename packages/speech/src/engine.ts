import { type ChildProcess, fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Logger } from '@opentruffle/shared';
import { SpeechUnavailableError } from './audio/errors.js';
import {
  type SherpaVadParams,
  SPEECH_DEFAULTS,
  SPEECH_SAMPLE_RATE,
  type SpeechModelPaths,
  sttConfig,
  ttsConfig,
  vadConfig,
} from './models.js';
import type {
  RawSttResult,
  RawTtsAudio,
  RawVadSegment,
  TtsInfo,
  WorkerInit,
  WorkerRequest,
  WorkerResponse,
  WorkerResults,
} from './protocol.js';
import { EnergyVad } from './vad.js';

/** A voice-activity detector instance (one per meeting / long-form transcription). */
export interface VadHandle {
  /** Feed 16 kHz mono samples; returns segments that closed. */
  accept(samples: Float32Array): Promise<RawVadSegment[]>;
  /** Close any open segment (end of stream). */
  flush(): Promise<RawVadSegment[]>;
  close(): Promise<void>;
}

/** What the speech module needs from sherpa-onnx; `createFakeSpeechEngine` implements it for tests. */
export interface SpeechEngine {
  /** Which models can be used (`vad: false` means the energy-based fallback VAD). */
  available(): { stt: boolean; vad: boolean; tts: boolean };
  /** Recognise 16 kHz mono audio in one pass. */
  transcribe(samples: Float32Array): Promise<RawSttResult>;
  createVad(params?: Partial<SherpaVadParams>): Promise<VadHandle>;
  synthesize(text: string, sid: number, speed: number): Promise<RawTtsAudio>;
  ttsInfo(): Promise<TtsInfo>;
  /** Voice name → speaker id, when the TTS model ships one. */
  voiceMap(): Record<string, number> | null;
  /** Load the STT (and VAD) model now instead of on first use. */
  preload(what?: { stt?: boolean; tts?: boolean }): Promise<void>;
  close(): Promise<void>;
}

/** Thrown for a VAD whose worker died; the caller recreates it. */
export class StaleVadError extends Error {
  override name = 'StaleVadError';
}

export class WorkerCrashedError extends Error {
  override name = 'WorkerCrashedError';
}

/** Minimal IPC handle implemented by `ChildProcess` (and compatible with `worker_threads.Worker` in custom tests). */
export interface WorkerProcess {
  readonly pid?: number;
  readonly connected?: boolean;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  send?(msg: WorkerRequest, callback?: (err: Error | null) => void): boolean;
  postMessage?(msg: WorkerRequest, transfer?: ArrayBuffer[]): void;
  on(event: 'message', listener: (msg: WorkerResponse) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'exit', listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown;
  once?(event: 'exit', listener: (code: number | null, signal?: NodeJS.Signals | null) => void): unknown;
  stderr?: NodeJS.ReadableStream | null;
  channel?: { ref?(): void; unref?(): void } | null;
  ref?(): unknown;
  unref?(): unknown;
  disconnect?(): void;
  kill?(signal?: NodeJS.Signals | number): boolean;
  terminate?(): Promise<number> | undefined;
}

const DEFAULT_MAX_QUEUE_SIZE = 32;
const DEFAULT_INIT_TIMEOUT_MS = 10 * 60_000;
const MAX_STDERR_TAIL = 1024;

function workerPath(): string {
  const built = new URL('./worker.js', import.meta.url);
  if (existsSync(fileURLToPath(built))) return fileURLToPath(built);
  return fileURLToPath(new URL('./worker.ts', import.meta.url));
}

function forkWorker(): ChildProcess {
  const script = workerPath();
  const execArgv = script.endsWith('.ts') ? ['--experimental-strip-types'] : [];
  return fork(script, [], {
    execArgv,
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
}

function stopProcess(w: WorkerProcess, awaitExit = false): Promise<void> {
  if (typeof w.terminate === 'function') {
    return Promise.resolve(w.terminate())
      .then(() => undefined)
      .catch(() => undefined);
  }
  if (typeof w.kill !== 'function') return Promise.resolve();
  if ((w.exitCode !== null && w.exitCode !== undefined) || (w.signalCode !== null && w.signalCode !== undefined)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(escalate);
      clearTimeout(giveUp);
      resolve();
    };
    if (typeof w.once === 'function') w.once('exit', done);
    else w.on('exit', done);

    const escalate = setTimeout(() => {
      try {
        w.kill?.('SIGKILL');
      } catch {
        // already dead
      }
    }, 500);
    if (!awaitExit) escalate.unref?.();

    const giveUp = setTimeout(done, 1500);
    if (!awaitExit) giveUp.unref?.();

    if (awaitExit) w.ref?.();

    try {
      if (w.connected) w.disconnect?.();
    } catch {
      // ignore disconnect errors
    }
    try {
      const sent = w.kill?.('SIGTERM');
      if (!sent) done();
    } catch {
      done();
    }
  });
}

interface Pending {
  /** The worker the request was posted to. */
  worker: WorkerProcess;
  isInit: boolean;
  resolve(v: unknown): void;
  reject(e: unknown): void;
  cancelTimer(): void;
}

interface QueuedRequest {
  worker: WorkerProcess;
  expectedGen: number | undefined;
  op: Exclude<keyof WorkerResults, 'init'>;
  args: Record<string, unknown>;
  transfer: ArrayBuffer[];
  resolve(v: { result: unknown; generation: number }): void;
  reject(e: unknown): void;
}

export interface SherpaWorkerOptions {
  /** Maximum requests allowed to wait in the queue while one is executing (default 32). */
  maxQueueSize?: number;
  /** Maximum time to wait for the model to load during `init` (default 10 min). */
  initTimeoutMs?: number;
}

/**
 * One isolated child process running `worker.ts`, started lazily and restarted after a crash.
 * Requests are serialized on the main thread (sherpa calls are synchronous in the child) and each
 * request's timeout is armed only when dispatched, preventing head-of-line timeout cascades.
 */
export class SherpaWorker {
  private worker: WorkerProcess | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly queue: QueuedRequest[] = [];
  private active: { id: number; worker: WorkerProcess } | null = null;
  private inFlight = 0;
  private readonly maxQueueSize: number;
  private readonly initTimeoutMs: number;
  /** Bumped on every start, death, timeout, init failure and close; handles created on older generations are stale. */
  generation = 0;
  private closed = false;

  constructor(
    private readonly init: WorkerInit,
    private readonly log: Logger,
    private readonly requestTimeoutMs: number,
    /** Starts the worker process (tests substitute a scripted process or worker). */
    private readonly spawn: () => WorkerProcess = forkWorker,
    opts: SherpaWorkerOptions = {},
  ) {
    this.maxQueueSize = opts.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.initTimeoutMs = opts.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
  }

  /** True when `gen` matches the currently live worker generation. */
  isLive(gen: number): boolean {
    return !this.closed && this.worker !== null && this.generation === gen;
  }

  private setChannelBusy(worker: WorkerProcess, busy: boolean): void {
    if (busy) worker.channel?.ref?.();
    else worker.channel?.unref?.();
  }

  /** Reject every in-flight and queued request tied to `worker`. */
  private rejectWorker(worker: WorkerProcess, why: string): void {
    const err = new WorkerCrashedError(`speech ${this.init.role} worker stopped: ${why}`);
    if (this.active?.worker === worker) this.active = null;
    for (const [id, p] of this.pending) {
      if (p.worker !== worker) continue;
      this.pending.delete(id);
      p.cancelTimer();
      p.reject(err);
    }
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i]!;
      if (q.worker !== worker) continue;
      this.queue.splice(i, 1);
      q.reject(err);
    }
    this.setChannelBusy(worker, false);
  }

  /** Start the child process and load the model (shared by concurrent callers). */
  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('speech engine closed'));
    if (this.ready) return this.ready;
    const worker = this.spawn();
    let stderrTail = '';
    if (worker.stderr) {
      worker.stderr.on('data', (chunk: Buffer | string) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-MAX_STDERR_TAIL);
      });
      (worker.stderr as { unref?: () => void }).unref?.();
    }
    worker.unref?.();
    worker.channel?.unref?.();
    this.worker = worker;
    this.generation++;
    const gen = this.generation;
    worker.on('message', (msg: WorkerResponse) => {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.cancelTimer();
      const wasActive = this.active?.id === msg.id;
      if (wasActive) this.active = null;
      if (!this.hasPendingOn(worker)) this.setChannelBusy(worker, false);
      if (msg.ok) p.resolve(msg.result);
      else {
        const e = new Error(msg.error.message);
        e.name = msg.error.name;
        p.reject(e);
      }
      if (wasActive) this.pump();
    });
    const onDeath = (why: string) => {
      const tail = stderrTail.trim().split('\n').slice(-1)[0]?.trim();
      const detail = tail ? `${why} (${tail})` : why;
      // Requests on this worker fail even if it was already replaced (e.g. after a timeout).
      this.rejectWorker(worker, detail);
      if (this.worker !== worker || this.generation !== gen) return;
      this.log.warn('speech worker stopped', { role: this.init.role, why: detail });
      this.generation++;
      this.worker = null;
      this.ready = null;
    };
    worker.on('error', (err) => onDeath(err instanceof Error ? err.message : String(err)));
    worker.on('exit', (code, signal) => onDeath(signal ? `signal ${signal}` : `exit code ${code}`));
    const t0 = Date.now();
    this.ready = this.dispatchOn(worker, 'init', { init: this.init }, this.initTimeoutMs, [], true).then(
      () => {
        this.log.info('speech model loaded', { role: this.init.role, ms: Date.now() - t0 });
      },
      (err: unknown) => {
        // Only clear `worker`/`ready` if this failed worker is still the current one; always stop it to avoid leaks.
        if (this.worker === worker) {
          this.generation++;
          this.worker = null;
          this.ready = null;
        }
        this.rejectWorker(worker, 'init failed');
        void stopProcess(worker);
        const msg = err instanceof Error ? err.message : String(err);
        throw new SpeechUnavailableError(`could not load the ${this.init.role} model: ${msg}`);
      },
    );
    return this.ready;
  }

  private hasPendingOn(worker: WorkerProcess): boolean {
    for (const p of this.pending.values()) {
      if (p.worker === worker) return true;
    }
    return false;
  }

  /** Start if needed, then run one serialized request. */
  async request<K extends Exclude<keyof WorkerResults, 'init'>>(
    op: K,
    args: Omit<Extract<WorkerRequest, { op: K }>, 'id' | 'op'>,
    transfer: ArrayBuffer[] = [],
  ): Promise<WorkerResults[K]> {
    const { result } = await this.requestWithGen(op, args, transfer);
    return result;
  }

  /** Start if needed, run one serialized request, and return the result alongside the worker generation that served it. */
  async requestWithGen<K extends Exclude<keyof WorkerResults, 'init'>>(
    op: K,
    args: Omit<Extract<WorkerRequest, { op: K }>, 'id' | 'op'>,
    transfer: ArrayBuffer[] = [],
  ): Promise<{ result: WorkerResults[K]; generation: number }> {
    if (this.closed) throw new Error('speech engine closed');
    if (this.inFlight >= this.maxQueueSize + 1) {
      throw new SpeechUnavailableError(`speech ${this.init.role} worker queue is full`);
    }
    this.inFlight++;
    try {
      await this.start();
      const worker = this.worker;
      if (!worker || this.closed) {
        throw new WorkerCrashedError(`speech ${this.init.role} worker is not running`);
      }
      return await this.enqueue<K>(worker, undefined, op, args, transfer);
    } finally {
      this.inFlight--;
    }
  }

  /** Run a request strictly on an already-live worker of generation `gen` (never respawns a dead worker). */
  async requestOn<K extends Exclude<keyof WorkerResults, 'init'>>(
    gen: number,
    op: K,
    args: Omit<Extract<WorkerRequest, { op: K }>, 'id' | 'op'>,
    transfer: ArrayBuffer[] = [],
  ): Promise<WorkerResults[K]> {
    if (!this.isLive(gen)) throw new StaleVadError('speech worker restarted; VAD state lost');
    const worker = this.worker;
    if (!worker) throw new StaleVadError('speech worker restarted; VAD state lost');
    if (op !== 'vad.free' && this.inFlight >= this.maxQueueSize + 1) {
      throw new SpeechUnavailableError(`speech ${this.init.role} worker queue is full`);
    }
    this.inFlight++;
    try {
      const { result } = await this.enqueue<K>(worker, gen, op, args, transfer);
      return result;
    } finally {
      this.inFlight--;
    }
  }

  private enqueue<K extends Exclude<keyof WorkerResults, 'init'>>(
    worker: WorkerProcess,
    expectedGen: number | undefined,
    op: K,
    args: Record<string, unknown>,
    transfer: ArrayBuffer[],
  ): Promise<{ result: WorkerResults[K]; generation: number }> {
    return new Promise<{ result: WorkerResults[K]; generation: number }>((resolve, reject) => {
      this.queue.push({
        worker,
        expectedGen,
        op,
        args,
        transfer,
        resolve: resolve as (v: { result: unknown; generation: number }) => void,
        reject,
      });
      this.pump();
    });
  }

  private pump(): void {
    if (this.active) return;
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      if (this.closed) {
        item.reject(new WorkerCrashedError('speech engine closed'));
        continue;
      }
      if (item.expectedGen !== undefined && !this.isLive(item.expectedGen)) {
        item.reject(new StaleVadError('speech worker restarted; VAD state lost'));
        continue;
      }
      if (this.worker !== item.worker) {
        item.reject(new WorkerCrashedError(`speech ${this.init.role} worker stopped`));
        continue;
      }
      const gen = this.generation;
      this.dispatchOn(item.worker, item.op, item.args, this.requestTimeoutMs, item.transfer, false).then(
        (result) => item.resolve({ result, generation: gen }),
        (err) => item.reject(err),
      );
      return;
    }
  }

  private dispatchOn<K extends keyof WorkerResults>(
    worker: WorkerProcess,
    op: K,
    args: Record<string, unknown>,
    timeoutMs: number,
    transfer: ArrayBuffer[],
    isInit: boolean,
  ): Promise<WorkerResults[K]> {
    if (this.closed || this.worker !== worker) {
      return Promise.reject(new WorkerCrashedError(`speech ${this.init.role} worker is not running`));
    }
    const id = ++this.seq;
    return new Promise<WorkerResults[K]>((resolve, reject) => {
      const failSend = (err: unknown) => {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        p.cancelTimer();
        const wasActive = this.active?.id === id;
        if (wasActive) this.active = null;
        if (!this.hasPendingOn(worker)) this.setChannelBusy(worker, false);
        p.reject(
          err instanceof Error ? err : new WorkerCrashedError(`speech ${this.init.role} send failed: ${String(err)}`),
        );
        if (wasActive) this.pump();
      };

      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        if (this.active?.id === id) this.active = null;
        reject(new WorkerCrashedError(`speech ${this.init.role} request ${op} timed out after ${timeoutMs} ms`));
        // The worker is stuck in native code: replace it. Requests queued behind the stuck one
        // would never be answered on this worker, so fail them now instead of letting each wait.
        if (this.worker === worker) {
          this.log.warn('speech worker timed out; restarting', { role: this.init.role, op });
          this.generation++;
          this.worker = null;
          this.ready = null;
        }
        this.rejectWorker(worker, `request ${op} timed out`);
        void stopProcess(worker);
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        worker,
        isInit,
        resolve: resolve as (v: unknown) => void,
        reject,
        cancelTimer: () => clearTimeout(timer),
      });
      if (!isInit) this.active = { id, worker };
      this.setChannelBusy(worker, true);

      const req = { id, op, ...args } as WorkerRequest;
      try {
        if (typeof worker.send === 'function') {
          const ok = worker.send(req, (err) => {
            if (err) failSend(new WorkerCrashedError(`speech ${this.init.role} IPC error: ${err.message}`));
          });
          if (!ok && worker.connected === false) {
            failSend(new WorkerCrashedError(`speech ${this.init.role} worker IPC channel closed`));
          }
        } else if (typeof worker.postMessage === 'function') {
          worker.postMessage(req, transfer);
        } else {
          failSend(new WorkerCrashedError(`speech ${this.init.role} worker has no IPC transport`));
        }
      } catch (err) {
        failSend(err);
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const w = this.worker;
    this.generation++;
    this.worker = null;
    this.ready = null;
    this.active = null;
    const err = new WorkerCrashedError('speech engine closed');
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.cancelTimer();
      p.reject(err);
    }
    while (this.queue.length > 0) {
      this.queue.shift()!.reject(err);
    }
    if (w) await stopProcess(w, true);
  }
}

export interface WorkerEngineOptions {
  models: SpeechModelPaths;
  log: Logger;
  sttThreads?: number;
  ttsThreads?: number;
  /** Per-request limit before a worker is considered stuck (default 10 min). */
  requestTimeoutMs?: number;
  /** Maximum queued requests per worker before rejecting with 503 (default 32). */
  maxQueueSize?: number;
  /** Maximum model load timeout during worker init (default 10 min). */
  initTimeoutMs?: number;
}

/** The production engine: sherpa-onnx in two isolated child processes (STT+VAD, TTS). */
export function createWorkerEngine(o: WorkerEngineOptions): SpeechEngine {
  const timeout = o.requestTimeoutMs ?? 10 * 60_000;
  const workerOpts: SherpaWorkerOptions = {
    ...(o.maxQueueSize !== undefined ? { maxQueueSize: o.maxQueueSize } : {}),
    ...(o.initTimeoutMs !== undefined ? { initTimeoutMs: o.initTimeoutMs } : {}),
  };
  const { models } = o;
  // The STT worker also hosts the VADs, so it runs when either model is installed.
  const stt =
    models.stt || models.vad
      ? new SherpaWorker(
          {
            role: 'stt',
            stt: models.stt ? sttConfig(models.stt, o.sttThreads ?? SPEECH_DEFAULTS.sttThreads) : null,
          },
          o.log,
          timeout,
          forkWorker,
          workerOpts,
        )
      : null;
  const tts = models.tts
    ? new SherpaWorker(
        { role: 'tts', tts: ttsConfig(models.tts, o.ttsThreads ?? SPEECH_DEFAULTS.ttsThreads) },
        o.log,
        timeout,
        forkWorker,
        workerOpts,
      )
    : null;
  let vadSeq = 0;
  let vadBroken = false;

  const needStt = (): SherpaWorker => {
    if (!stt || !models.stt) {
      throw new SpeechUnavailableError(`speech-to-text model missing (${models.missing.join('; ')})`);
    }
    return stt;
  };
  const needTts = (): SherpaWorker => {
    if (!tts) throw new SpeechUnavailableError(`text-to-speech model missing (${models.missing.join('; ')})`);
    return tts;
  };

  return {
    available: () => ({ stt: !!models.stt, vad: !!models.vad && !vadBroken, tts: !!tts }),
    async transcribe(samples) {
      return needStt().request('transcribe', { samples, sampleRate: SPEECH_SAMPLE_RATE });
    },
    async createVad(params) {
      if (!stt || !models.vad || vadBroken) return new EnergyVad(params);
      const w = stt;
      const vad = ++vadSeq;
      let gen: number;
      try {
        const res = await w.requestWithGen('vad.create', { vad, config: vadConfig(models.vad, params) });
        gen = res.generation;
      } catch (err) {
        if (err instanceof Error && err.name === 'VadInitError') {
          vadBroken = true;
          o.log.warn('TEN-VAD failed to initialize; falling back to EnergyVad', { error: err.message });
          return new EnergyVad(params);
        }
        throw err;
      }
      return {
        async accept(samples) {
          return w.requestOn(gen, 'vad.accept', { vad, samples });
        },
        async flush() {
          return w.requestOn(gen, 'vad.flush', { vad });
        },
        async close() {
          if (!w.isLive(gen)) return;
          await w.requestOn(gen, 'vad.free', { vad }).catch(() => undefined);
        },
      };
    },
    async synthesize(text, sid, speed) {
      return needTts().request('tts', { text, sid, speed });
    },
    async ttsInfo() {
      return needTts().request('tts.info', {});
    },
    voiceMap: () => models.tts?.voiceMap ?? null,
    async preload(what = { stt: true }) {
      const jobs: Promise<void>[] = [];
      if (what.stt !== false && stt) jobs.push(stt.start());
      if (what.tts && tts) jobs.push(tts.start());
      await Promise.all(jobs);
    },
    async close() {
      await Promise.all([stt?.close(), tts?.close()]);
    },
  };
}
