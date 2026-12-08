import type { SettingsRepo } from '@opentruffle/shared';
import { UnknownVoiceError } from './audio/errors.js';
import { isOpusRate, OggOpusEncoder } from './audio/opus.js';
import { resample } from './audio/resample.js';
import type { SpeechEngine } from './engine.js';
import { KOKORO_VOICES, SPEECH_DEFAULTS } from './models.js';

/** MIME type of synthesized speech (`POST /speech/tts`). */
export const TTS_MIME = 'audio/ogg; codecs=opus';

/**
 * Split text into synthesis chunks of at most `maxChars`, at paragraph and sentence boundaries
 * (falling back to word boundaries for very long sentences). Keeps every model call short.
 */
export function splitForTts(text: string, maxChars = 400): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    const t = s.replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
  };
  for (const para of text.split(/\n\s*\n/)) {
    const sentences = para.match(/[^.!?…。！？]+(?:[.!?…。！？]+["')\]»”’]*|$)\s*/g) ?? [para];
    let cur = '';
    for (const sentence of sentences) {
      if ((cur + sentence).length <= maxChars) {
        cur += sentence;
        continue;
      }
      push(cur);
      cur = '';
      if (sentence.length <= maxChars) {
        cur = sentence;
        continue;
      }
      // One very long sentence: break at word boundaries.
      let piece = '';
      for (const word of sentence.split(/(\s+)/)) {
        if ((piece + word).length > maxChars && piece.trim()) {
          push(piece);
          piece = '';
        }
        piece += word;
      }
      cur = piece;
    }
    push(cur);
  }
  return out;
}

export interface TtsRequestOptions {
  voice?: string;
  speed?: number;
}

export interface TtsDeps {
  engine: SpeechEngine;
  settings: SettingsRepo;
  /** Opus bitrate (default 32 kbps). */
  bitrate?: number;
}

/** Text-to-speech (Kokoro) → Ogg Opus. */
export class Synthesizer {
  constructor(private readonly deps: TtsDeps) {}

  /** Voice names this model knows (the default table when the model ships none). */
  voices(): string[] {
    return Object.keys(this.deps.engine.voiceMap() ?? Object.fromEntries(KOKORO_VOICES.map((v, i) => [v, i])));
  }

  /** The voice used when a request names none: Settings → Audio, else `af_heart`. */
  defaultVoice(): string {
    try {
      return this.deps.settings.get('audio').voice || SPEECH_DEFAULTS.defaultVoice;
    } catch {
      return SPEECH_DEFAULTS.defaultVoice;
    }
  }

  /** Voice name (or numeric speaker id) → speaker id. */
  async resolveVoice(voice: string): Promise<number> {
    const map = this.deps.engine.voiceMap() ?? Object.fromEntries(KOKORO_VOICES.map((v, i) => [v, i]));
    const named = map[voice] ?? map[voice.toLowerCase()];
    if (named !== undefined) return named;
    if (/^\d+$/.test(voice)) {
      const sid = Number(voice);
      const { numSpeakers } = await this.deps.engine.ttsInfo();
      if (sid < Math.max(1, numSpeakers)) return sid;
    }
    throw new UnknownVoiceError(voice);
  }

  /** Synthesize `text` and return an Ogg Opus file. */
  async synthesize(text: string, o: TtsRequestOptions = {}): Promise<Buffer> {
    const voice = o.voice?.trim() || this.defaultVoice();
    let sid: number;
    try {
      sid = await this.resolveVoice(voice);
    } catch (err) {
      // A stale settings value must not break speech: fall back to the default voice.
      if (o.voice?.trim() || voice === SPEECH_DEFAULTS.defaultVoice) throw err;
      sid = await this.resolveVoice(SPEECH_DEFAULTS.defaultVoice);
    }
    const speed = o.speed ?? 1;
    let encoder: OggOpusEncoder | null = null;
    let encRate = 0;
    try {
      for (const chunk of splitForTts(text)) {
        const audio = await this.deps.engine.synthesize(chunk, sid, speed);
        if (!encoder) {
          encRate = isOpusRate(audio.sampleRate) ? audio.sampleRate : 48_000;
          encoder = new OggOpusEncoder({ sampleRate: encRate, bitrate: this.deps.bitrate ?? 32_000 });
        }
        encoder.push(audio.sampleRate === encRate ? audio.samples : resample(audio.samples, audio.sampleRate, encRate));
      }
      encoder ??= new OggOpusEncoder({
        sampleRate: SPEECH_DEFAULTS.ttsSampleRate,
        bitrate: this.deps.bitrate ?? 32_000,
      });
      return encoder.finish();
    } catch (err) {
      encoder?.close();
      throw err;
    }
  }
}
