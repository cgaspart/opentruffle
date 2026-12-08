import type { SherpaOfflineRecognizerConfig, SherpaTtsConfig, SherpaVadConfig } from './models.js';

/**
 * Messages between the speech module and its isolated sherpa-onnx child processes (`worker.ts`).
 * This file holds types only, so the worker can import it with `import type` and stay loadable by
 * Node without a build step.
 */

export type WorkerRole = 'stt' | 'tts';

export type WorkerInit =
  /** `stt: null` serves VADs only (no recogniser model installed). */
  { role: 'stt'; stt: SherpaOfflineRecognizerConfig | null } | { role: 'tts'; tts: SherpaTtsConfig };

/** Raw recogniser output (sherpa-onnx OfflineRecognizerResult subset). Timestamps are seconds. */
export interface RawSttResult {
  text: string;
  tokens: string[];
  timestamps: number[];
  durations: number[];
  lang: string;
}

/** A speech segment from the VAD: `start` is the absolute sample index at 16 kHz. */
export interface RawVadSegment {
  start: number;
  samples: Float32Array;
}

export interface RawTtsAudio {
  samples: Float32Array;
  sampleRate: number;
}

export interface TtsInfo {
  numSpeakers: number;
  sampleRate: number;
}

export type WorkerRequest =
  | { id: number; op: 'init'; init: WorkerInit }
  | { id: number; op: 'transcribe'; samples: Float32Array; sampleRate: number }
  | { id: number; op: 'vad.create'; vad: number; config: SherpaVadConfig }
  | { id: number; op: 'vad.accept'; vad: number; samples: Float32Array }
  | { id: number; op: 'vad.flush'; vad: number }
  | { id: number; op: 'vad.free'; vad: number }
  | { id: number; op: 'tts'; text: string; sid: number; speed: number }
  | { id: number; op: 'tts.info' };

export interface WorkerResults {
  init: { ok: true };
  transcribe: RawSttResult;
  'vad.create': { ok: true };
  'vad.accept': RawVadSegment[];
  'vad.flush': RawVadSegment[];
  'vad.free': { ok: true };
  tts: RawTtsAudio;
  'tts.info': TtsInfo;
}

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { name: string; message: string } };
