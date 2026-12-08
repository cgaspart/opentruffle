import type { SpeechEngine } from './engine.js';
import { KOKORO_VOICES, type SherpaVadParams, SPEECH_SAMPLE_RATE } from './models.js';
import type { RawSttResult, RawTtsAudio } from './protocol.js';
import { EnergyVad } from './vad.js';

/**
 * A deterministic stand-in for sherpa-onnx (§7.3 "other fakes"): for tests and for development on
 * machines without the speech models. Recognition describes the audio (by default the dominant
 * tone, e.g. "tone 440 hertz."); synthesis renders a tone whose length follows the text.
 */
export interface FakeSpeechEngineOptions {
  /** Text recognised for a clip (`index` counts transcribe calls from 0). */
  recognize?: (samples: Float32Array, index: number) => string;
  available?: Partial<{ stt: boolean; vad: boolean; tts: boolean }>;
  ttsSampleRate?: number;
  numSpeakers?: number;
  voiceMap?: Record<string, number> | null;
  /** Make a transcribe call fail (return an Error to throw). */
  failTranscribe?: (index: number) => Error | null;
  /** Make a createVad call fail (`index` counts createVad calls from 0). */
  failCreateVad?: (index: number) => Error | null;
  /** RMS threshold of the energy VAD (default 0.01). */
  vadRms?: number;
}

export interface FakeSpeechEngine extends SpeechEngine {
  calls: {
    transcribe: { samples: number }[];
    synthesize: { text: string; sid: number; speed: number }[];
    vads: number;
  };
}

/** Dominant frequency of a clip from its zero-crossing rate (fine for pure tones). */
export function dominantFrequency(samples: Float32Array, sampleRate = SPEECH_SAMPLE_RATE): number {
  // Count sign changes in loud stretches; the frequency is half-periods over the span they cover.
  let crossings = 0;
  let first = -1;
  let last = -1;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1]!;
    const b = samples[i]!;
    if (a < 0 !== b < 0 && Math.max(Math.abs(a), Math.abs(b)) > 0.002) {
      if (first < 0) first = i;
      last = i;
      crossings++;
    }
  }
  return crossings > 1 && last > first ? ((crossings - 1) / 2) * (sampleRate / (last - first)) : 0;
}

export const describeTone = (samples: Float32Array): string =>
  `tone ${Math.round(dominantFrequency(samples) / 10) * 10} hertz.`;

/** Spread `text`'s words evenly over the clip as tokens with timestamps (like Parakeet output). */
export function fakeRecognition(text: string, durationSec: number): RawSttResult {
  const words = text.split(/\s+/).filter(Boolean);
  const step = words.length ? durationSec / words.length : 0;
  return {
    text,
    tokens: words.map((w) => ` ${w}`),
    timestamps: words.map((_, i) => Math.round(i * step * 100) / 100),
    durations: words.map(() => Math.round(step * 0.8 * 100) / 100),
    lang: '',
  };
}

export function createFakeSpeechEngine(o: FakeSpeechEngineOptions = {}): FakeSpeechEngine {
  const avail = { stt: true, vad: true, tts: true, ...o.available };
  const rate = o.ttsSampleRate ?? 24_000;
  const calls: FakeSpeechEngine['calls'] = { transcribe: [], synthesize: [], vads: 0 };
  let closed = false;
  const live = () => {
    if (closed) throw new Error('speech engine closed');
  };
  return {
    calls,
    available: () => ({ ...avail }),
    async transcribe(samples) {
      live();
      if (!avail.stt) throw new Error('stt unavailable');
      const index = calls.transcribe.length;
      calls.transcribe.push({ samples: samples.length });
      const err = o.failTranscribe?.(index);
      if (err) throw err;
      const text = (o.recognize ?? describeTone)(samples, index);
      return fakeRecognition(text, samples.length / SPEECH_SAMPLE_RATE);
    },
    async createVad(params?: Partial<SherpaVadParams>) {
      live();
      const err = o.failCreateVad?.(calls.vads);
      calls.vads++;
      if (err) throw err;
      return new EnergyVad({ ...params, ...(o.vadRms !== undefined ? { rms: o.vadRms } : {}) });
    },
    async synthesize(text, sid, speed): Promise<RawTtsAudio> {
      live();
      if (!avail.tts) throw new Error('tts unavailable');
      calls.synthesize.push({ text, sid, speed });
      const n = Math.max(1, Math.round((text.length * 0.06 * rate) / speed));
      const samples = new Float32Array(n);
      const f = 200 + sid * 10;
      for (let i = 0; i < n; i++) samples[i] = 0.3 * Math.sin((2 * Math.PI * f * i) / rate);
      return { samples, sampleRate: rate };
    },
    async ttsInfo() {
      return { numSpeakers: o.numSpeakers ?? KOKORO_VOICES.length, sampleRate: rate };
    },
    voiceMap: () => (o.voiceMap === undefined ? null : o.voiceMap),
    async preload() {},
    async close() {
      closed = true;
    },
  };
}
