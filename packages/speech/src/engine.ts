import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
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

function workerUrl(): URL {
  const built = new URL('./worker.js', import.meta.url);
  if (existsSync(fileURLToPath(built))) return built;
  return new URL('./worker.ts', import.meta.url);
}

interface Pending {
  /** The worker the request was posted to. */
  worker: Worker;
  resolve(v: unknown): void;
  reject(e: unknown): void;
  cancelTimer(): void;
}

/**
 * One worker thread running `worker.ts`, started lazily and restarted after a crash. Requests run
 * one at a time inside the worker (sherpa calls are synchronous there).
 */
export class SherpaWorker {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  /** Bumped on every (re)start; handles created on an older worker are stale. */
  generation = 0;
  private closed = false;

  constructor(
    private readonly init: WorkerInit,
    private readonly log: Logger,
    private readonly requestTimeoutMs: number,
    /** Starts the worker thread (tests substitute a scripted worker). */
    private readonly spawn: () => Worker = () => new Worker(workerUrl()),
  ) {}

  /** Reject every request still waiting on `worker` (it stopped, or was replaced after a timeout). */
  private rejectPending(worker: Worker, why: string): void {
    for (const [id, p] of this.pending) {
      if (p.worker !== worker) continue;
      this.pending.delete(id);
      p.cancelTimer();
      p.reject(new WorkerCrashedError(`speech ${this.init.role} worker stopped: ${why}`));
    }
  }

  /** Start the worker and load the model (shared by concurrent callers). */
  start(): Promise<void> {
    if (this.closed) return Promise.reject(new Error('speech engine closed'));
    if (this.ready) return this.ready;
    const worker = this.spawn();
    worker.unref();
    this.worker = worker;
    this.generation++;
    const gen = this.generation;
    worker.on('message', (msg: WorkerResponse) => {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      p.cancelTimer();
      if (msg.ok) p.resolve(msg.result);
      else {
        const e = new Error(msg.error.message);
        e.name = msg.error.name;
        p.reject(e);
      }
    });
    const onDeath = (why: string) => {
      // Requests on this worker fail even if it was already replaced (e.g. after a timeout).
      this.rejectPending(worker, why);
      if (this.generation !== gen || this.worker !== worker) return;
      this.log.warn('speech worker stopped', { role: this.init.role, why });
      this.worker = null;
      this.ready = null;
    };
    worker.on('error', (err) => onDeath(err instanceof Error ? err.message : String(err)));
    worker.on('exit', (code) => onDeath(`exit code ${code}`));
    const t0 = Date.now();
    this.ready = this.call('init', { init: this.init }, 10 * 60_000).then(
      () => {
        this.log.info('speech model loaded', { role: this.init.role, ms: Date.now() - t0 });
      },
      (err: unknown) => {
        // A model that fails to load stays failed until the next attempt (e.g. after `ot models pull`).
        if (this.worker === worker) {
          this.worker = null;
          void worker.terminate();
        }
        this.ready = null;
        const msg = err instanceof Error ? err.message : String(err);
        throw new SpeechUnavailableError(`could not load the ${this.init.role} model: ${msg}`);
      },
    );
    return this.ready;
  }

  /** Start if needed, then run one request. */
  async request<K extends Exclude<keyof WorkerResults, 'init'>>(
    op: K,
    args: Omit<Extract<WorkerRequest, { op: K }>, 'id' | 'op'>,
    transfer: ArrayBuffer[] = [],
  ): Promise<WorkerResults[K]> {
    await this.start();
    return this.call(op, args, this.requestTimeoutMs, transfer);
  }

  private call<K extends keyof WorkerResults>(
    op: K,
    args: Record<string, unknown>,
    timeoutMs: number,
    transfer: ArrayBuffer[] = [],
  ): Promise<WorkerResults[K]> {
    const worker = this.worker;
    if (!worker) return Promise.reject(new WorkerCrashedError(`speech ${this.init.role} worker is not running`));
    const id = ++this.seq;
    return new Promise<WorkerResults[K]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new WorkerCrashedError(`speech ${this.init.role} request ${op} timed out after ${timeoutMs} ms`));
        // The worker is stuck in native code: replace it. Requests queued behind the stuck one
        // would never be answered, so they fail now rather than each waiting for its own timer.
        if (this.worker === worker) {
          this.log.warn('speech worker timed out; restarting', { role: this.init.role, op });
          this.worker = null;
          this.ready = null;
        }
        this.rejectPending(worker, `request ${op} timed out`);
        void worker.terminate();
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        worker,
        resolve: resolve as (v: unknown) => void,
        reject,
        cancelTimer: () => clearTimeout(timer),
      });
      worker.postMessage({ id, op, ...args } as WorkerRequest, transfer);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const w = this.worker;
    this.worker = null;
    this.ready = null;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.cancelTimer();
      p.reject(new WorkerCrashedError('speech engine closed'));
    }
    if (w) await w.terminate();
  }
}

export interface WorkerEngineOptions {
  models: SpeechModelPaths;
  log: Logger;
  sttThreads?: number;
  ttsThreads?: number;
  /** Per-request limit before a worker is considered stuck (default 10 min). */
  requestTimeoutMs?: number;
}

/** The production engine: sherpa-onnx in two worker threads (STT+VAD, TTS). */
export function createWorkerEngine(o: WorkerEngineOptions): SpeechEngine {
  const timeout = o.requestTimeoutMs ?? 10 * 60_000;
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
        )
      : null;
  const tts = models.tts
    ? new SherpaWorker(
        { role: 'tts', tts: ttsConfig(models.tts, o.ttsThreads ?? SPEECH_DEFAULTS.ttsThreads) },
        o.log,
        timeout,
      )
    : null;
  let vadSeq = 0;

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
    available: () => ({ stt: !!models.stt, vad: !!models.vad, tts: !!tts }),
    async transcribe(samples) {
      // Copy so the caller's buffer is not detached by the transfer.
      const copy = samples.slice();
      return needStt().request('transcribe', { samples: copy, sampleRate: SPEECH_SAMPLE_RATE }, [
        copy.buffer as ArrayBuffer,
      ]);
    },
    async createVad(params) {
      if (!stt || !models.vad) return new EnergyVad(params);
      const w = stt;
      const vad = ++vadSeq;
      await w.request('vad.create', { vad, config: vadConfig(models.vad, params) });
      const gen = w.generation;
      const check = () => {
        if (w.generation !== gen) throw new StaleVadError('speech worker restarted; VAD state lost');
      };
      return {
        async accept(samples) {
          check();
          const copy = samples.slice();
          return w.request('vad.accept', { vad, samples: copy }, [copy.buffer as ArrayBuffer]);
        },
        async flush() {
          check();
          return w.request('vad.flush', { vad });
        },
        async close() {
          if (w.generation !== gen) return;
          await w.request('vad.free', { vad }).catch(() => undefined);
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
