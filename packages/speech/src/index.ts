import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CreateSpeech,
  DATA_SUBDIRS,
  type EventBus,
  type SpeechApi,
  type SpeechDeps,
  type ToolProvider,
  type Transcript,
  type TtsRequest,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import {
  DEFAULT_MAX_DECODE_SECONDS,
  decodeAudio,
  type FallbackDecoder,
  ffmpegDecoder,
  findFfmpeg,
} from './audio/decode.js';
import { SpeechUnavailableError } from './audio/errors.js';
import { createWorkerEngine, type SpeechEngine } from './engine.js';
import { createSpeechHttp } from './http.js';
import { MEETING_SUMMARY_JOB, MeetingManager, type MeetingOptions, type MeetingSummaryJob } from './meeting.js';
import { resolveSpeechModels } from './models.js';
import { Transcriber, type TranscriberOptions } from './stt.js';
import { speechToolProvider } from './tools.js';
import { Synthesizer } from './tts.js';

export * from './audio/decode.js';
export * from './audio/errors.js';
export * from './audio/ogg.js';
export * from './audio/opus.js';
export * from './audio/resample.js';
export * from './audio/wav.js';
export * from './audio/webm.js';
export * from './engine.js';
export * from './fake.js';
export * from './http.js';
export * from './meeting.js';
export * from './models.js';
export type * from './protocol.js';
export * from './stt.js';
export * from './tools.js';
export * from './tts.js';
export * from './vad.js';

// ---------------------------------------------------------------------------
// Migrations (range 0900–0999, §8.1)
// ---------------------------------------------------------------------------

/** This package's migrations directory (works from both src/ and dist/). */
export const SPEECH_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
/** Migration source for `@opentruffle/db`'s `migrate(db, {sources})`. */
export const speechMigrationSource = (): { owner: 'speech'; dir: string } => ({
  owner: 'speech',
  dir: SPEECH_MIGRATIONS_DIR,
});

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

/** Optional extras alongside SpeechDeps (the contract's CreateSpeech takes SpeechDeps only). */
export interface SpeechOptions {
  /** Inject an engine (tests, dev without models); default: sherpa-onnx child processes. */
  engine?: SpeechEngine;
  /** Blob store for meeting recordings; default `<data_dir>/blobs/sha256`; null disables recordings. */
  blobsDir?: string | null;
  /** Decoder for formats without a native path (MP4/AAC, MP3, ...); default ffmpeg; null disables. */
  fallbackDecoder?: FallbackDecoder | null;
  /** ffmpeg binary for the default fallback decoder. */
  ffmpegPath?: string;
  /** Longest `POST /speech/transcribe` upload in seconds (default 30 min). */
  maxTranscribeSeconds?: number;
  sttThreads?: number;
  ttsThreads?: number;
  transcriber?: TranscriberOptions;
  meetings?: MeetingOptions;
  /** Load the STT model at startup instead of on first use (default false). */
  preload?: boolean;
  /** End meetings left idle by a restart (default true). */
  sweepOnStart?: boolean;
}

export type SpeechModuleDeps = SpeechDeps & SpeechOptions;

export interface SpeechStatus {
  stt: boolean;
  /** `ten-vad` when the model is installed, else the energy fallback. */
  vad: 'ten-vad' | 'energy';
  tts: boolean;
  /**
   * MP4/AAC uploads (Safari and iOS record dictation only as `audio/mp4`) can be decoded: they go
   * through ffmpeg, which must be on PATH (or `ffmpegPath`).
   */
  mp4: boolean;
  /** Missing model files and tools, for `ot doctor` / system status. */
  missing: string[];
}

/** status().missing entry when the default ffmpeg fallback has no binary. */
export const FFMPEG_MISSING =
  'ffmpeg not found: MP4/AAC audio (Safari/iOS dictation and voice input) cannot be decoded; install the ffmpeg package';

export interface SpeechModule extends SpeechApi {
  status(): SpeechStatus;
  /** `POST /speech/transcribe`: decode any supported upload and transcribe it. */
  transcribeUpload(audio: Uint8Array, mime: string | null): Promise<Transcript>;
  /** Transcribe 16 kHz mono PCM. */
  transcribePcm(samples: Float32Array): Promise<Transcript>;
  /** `POST /speech/tts` with voice and speed. Returns Ogg Opus. */
  synthesizeWith(req: TtsRequest): Promise<Buffer>;
  voices(): string[];
  meetings: MeetingManager;
  engine: SpeechEngine;
  preload(): Promise<void>;
  /** Stop workers and timers (open meetings resume after a restart). */
  close(): Promise<void>;
}

/** One speech module per bus: `createSpeech`, `http` and `tools` share it. */
const instances = new WeakMap<EventBus, SpeechModule>();

/**
 * Speech (§2.4, §3.2): Parakeet-TDT STT, TEN-VAD and Kokoro TTS on sherpa-onnx 2.0.3 in isolated
 * child processes, plus meeting sessions (A21) whose transcripts land in a meeting thread and whose
 * notes come from a summary run.
 */
export function createSpeech(deps: SpeechModuleDeps): SpeechModule {
  const existing = instances.get(deps.bus);
  if (existing) return existing;
  const log = deps.log.child({ mod: 'speech' });
  const models = resolveSpeechModels(deps.modelsDir);
  const engine =
    deps.engine ??
    createWorkerEngine({
      models,
      log,
      ...(deps.sttThreads !== undefined ? { sttThreads: deps.sttThreads } : {}),
      ...(deps.ttsThreads !== undefined ? { ttsThreads: deps.ttsThreads } : {}),
    });
  if (!deps.engine && models.missing.length) {
    log.warn('speech models missing (run `ot models pull`)', { missing: models.missing });
  }
  const transcriber = new Transcriber(engine, log, deps.transcriber ?? {});
  const synth = new Synthesizer({ engine, settings: deps.settings });
  const fallback =
    deps.fallbackDecoder === undefined
      ? ffmpegDecoder(deps.ffmpegPath ? { path: deps.ffmpegPath } : {})
      : deps.fallbackDecoder;
  /** Whether MP4/AAC can be decoded (probed on each call, so installing ffmpeg needs no restart). */
  const mp4Decodable = (): boolean =>
    deps.fallbackDecoder === undefined ? findFfmpeg(deps.ffmpegPath ?? 'ffmpeg') !== null : fallback !== null;
  const usesFfmpeg = deps.fallbackDecoder === undefined;
  if (usesFfmpeg && !mp4Decodable()) log.warn(FFMPEG_MISSING);
  const blobsDir = deps.blobsDir === undefined ? join(deps.config.data_dir, DATA_SUBDIRS.blobs) : deps.blobsDir;
  const meetings = new MeetingManager({
    db: deps.db,
    agent: deps.agent,
    jobs: deps.jobs,
    clock: deps.clock,
    log,
    settings: deps.settings,
    engine,
    transcriber,
    blobsDir,
    bus: deps.bus,
    ...(deps.attachments ? { attachments: deps.attachments } : {}),
    ...(deps.meetings ? { options: deps.meetings } : {}),
  });
  deps.jobs.register(
    MEETING_SUMMARY_JOB,
    (payload: MeetingSummaryJob, ctx) => meetings.handleSummaryJob(payload, ctx),
    {
      concurrency: 2,
    },
  );

  const needStt = () => {
    if (!engine.available().stt) {
      throw new SpeechUnavailableError('speech-to-text model is not installed (run `ot models pull`)');
    }
  };
  const needTts = () => {
    if (!engine.available().tts) {
      throw new SpeechUnavailableError('text-to-speech model is not installed (run `ot models pull`)');
    }
  };

  const transcribeUpload = async (audio: Uint8Array, mime: string | null): Promise<Transcript> => {
    needStt();
    const samples = await decodeAudio(audio, mime, {
      fallback,
      maxSeconds: deps.maxTranscribeSeconds ?? DEFAULT_MAX_DECODE_SECONDS,
    });
    return transcriber.transcribe(samples);
  };

  const mod: SpeechModule = {
    status() {
      const a = engine.available();
      const mp4 = mp4Decodable();
      return {
        stt: a.stt,
        vad: a.vad ? 'ten-vad' : 'energy',
        tts: a.tts,
        mp4,
        missing: [...(deps.engine ? [] : models.missing), ...(usesFfmpeg && !mp4 ? [FFMPEG_MISSING] : [])],
      };
    },
    transcribe: (audio, mime) => transcribeUpload(audio, mime),
    transcribeUpload,
    async transcribePcm(samples) {
      needStt();
      return transcriber.transcribe(samples);
    },
    async synthesize(text, voice) {
      needTts();
      return synth.synthesize(text, voice ? { voice } : {});
    },
    async synthesizeWith(req) {
      needTts();
      return synth.synthesize(req.text, {
        ...(req.voice ? { voice: req.voice } : {}),
        ...(req.speed !== undefined ? { speed: req.speed } : {}),
      });
    },
    voices: () => synth.voices(),
    meetings,
    engine,
    preload: () => engine.preload({ stt: true }),
    async close() {
      instances.delete(deps.bus);
      await meetings.close();
      await engine.close();
    },
  };
  instances.set(deps.bus, mod);

  if (deps.preload) {
    mod
      .preload()
      .catch((err: unknown) =>
        log.warn('speech preload failed', { error: err instanceof Error ? err.message : String(err) }),
      );
  }
  if (deps.sweepOnStart !== false) {
    meetings
      .sweep()
      .catch((err: unknown) =>
        log.error('meeting sweep failed', { error: err instanceof Error ? err.message : String(err) }),
      );
  }
  return mod;
}

createSpeech satisfies CreateSpeech;

/** Speech routes (`shared/api.ts` owner `speech`). */
export function http(deps: SpeechModuleDeps & { speech?: SpeechModule }): Hono {
  const speech = deps.speech ?? createSpeech(deps);
  return createSpeechHttp(speech, {
    log: deps.log,
    ...(deps.meetings?.maxChunkBytes !== undefined ? { maxChunkBytes: deps.meetings.maxChunkBytes } : {}),
  });
}

/** Meeting tools (`meetings_list`, `meeting_read`). */
export function tools(deps: SpeechModuleDeps & { speech?: SpeechModule }): ToolProvider {
  const speech = deps.speech ?? createSpeech(deps);
  return speechToolProvider(speech.meetings);
}
