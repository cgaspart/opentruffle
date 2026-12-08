import type { Logger, Transcript, TranscriptSegment } from '@opentruffle/shared';
import type { SpeechEngine } from './engine.js';
import { type SherpaVadParams, SPEECH_SAMPLE_RATE } from './models.js';
import type { RawSttResult } from './protocol.js';
import { VadStream } from './vad.js';

export interface SegmentationOptions {
  /** Start a new segment after a pause this long between tokens (seconds). */
  pauseSeconds?: number;
  /** Close a segment at the next word boundary once it is this long (seconds). */
  maxSegmentSeconds?: number;
}

const SENTENCE_END = /[.!?…。！？]["')\]»”’]*$/;

const ms = (samples: number): number => Math.round((samples * 1000) / SPEECH_SAMPLE_RATE);

/** SentencePiece word marker → space. */
const tokenText = (t: string): string => t.replace(/▁/g, ' ');

const tidy = (s: string): string => s.replace(/\s+/g, ' ').trim();

/**
 * Turn one recogniser pass into transcript segments: split at sentence ends, long pauses and an
 * upper length, using the per-token timestamps (Parakeet-TDT gives start and duration per token).
 */
export function segmentsFromResult(
  raw: RawSttResult,
  offsetMs: number,
  durationMs: number,
  o: SegmentationOptions = {},
): TranscriptSegment[] {
  const pause = o.pauseSeconds ?? 0.8;
  const maxLen = o.maxSegmentSeconds ?? 30;
  const endLimit = offsetMs + durationMs;
  const n = raw.tokens.length;
  if (!n || raw.timestamps.length !== n) {
    const text = tidy(raw.text);
    return text ? [{ start_ms: offsetMs, end_ms: Math.max(offsetMs, endLimit), text }] : [];
  }
  const tokEnd = (i: number): number => {
    const d = raw.durations[i];
    if (d !== undefined && d > 0) return raw.timestamps[i]! + d;
    const next = raw.timestamps[i + 1];
    return next !== undefined ? next : Math.min(raw.timestamps[i]! + 0.08, durationMs / 1000);
  };
  const out: TranscriptSegment[] = [];
  let first = 0;
  let text = '';
  const close = (last: number) => {
    const t = tidy(text);
    if (t) {
      const start = Math.min(endLimit, offsetMs + Math.floor(raw.timestamps[first]! * 1000));
      const end = Math.min(endLimit, Math.max(start, offsetMs + Math.ceil(tokEnd(last) * 1000)));
      out.push({ start_ms: start, end_ms: end, text: t });
    }
    text = '';
    first = last + 1;
  };
  for (let i = 0; i < n; i++) {
    text += tokenText(raw.tokens[i]!);
    if (i === n - 1) {
      close(i);
      break;
    }
    const next = tokenText(raw.tokens[i + 1]!);
    const nextStartsWord = next.startsWith(' ');
    const gap = raw.timestamps[i + 1]! - tokEnd(i);
    const length = tokEnd(i) - raw.timestamps[first]!;
    if ((nextStartsWord && SENTENCE_END.test(text.trimEnd())) || gap >= pause || (nextStartsWord && length >= maxLen)) {
      close(i);
    }
  }
  return out;
}

export interface TranscriberOptions {
  /** Audio up to this long is recognised in one pass (default 30 s); longer audio is split by the VAD. */
  singlePassSeconds?: number;
  vad?: Partial<SherpaVadParams>;
  /** Audio kept around each VAD segment (default 200 ms). */
  padMs?: number;
  segmentation?: SegmentationOptions;
}

/** Minimum sample count to transcribe at 16 kHz (10 ms); shorter clips cannot carry speech and abort ONNX fbank. */
const MIN_STT_SAMPLES = 160;

/** Speech-to-text over 16 kHz mono PCM. */
export class Transcriber {
  constructor(
    private readonly engine: SpeechEngine,
    private readonly log: Logger,
    private readonly o: TranscriberOptions = {},
  ) {}

  /** One recogniser pass over `samples`, which start at absolute sample `startSample`. */
  async segment(samples: Float32Array, startSample: number): Promise<{ segments: TranscriptSegment[]; lang: string }> {
    if (samples.length < MIN_STT_SAMPLES) return { segments: [], lang: '' };
    const raw = await this.engine.transcribe(samples);
    return {
      segments: segmentsFromResult(raw, ms(startSample), ms(samples.length), this.o.segmentation),
      lang: raw.lang.trim(),
    };
  }

  /** Transcribe a whole recording (dictation, uploads). */
  async transcribe(samples: Float32Array): Promise<Transcript> {
    const duration_ms = ms(samples.length);
    const single = (this.o.singlePassSeconds ?? 30) * SPEECH_SAMPLE_RATE;
    const segments: TranscriptSegment[] = [];
    let language = '';
    if (samples.length <= single) {
      const r = await this.segment(samples, 0);
      segments.push(...r.segments);
      language = r.lang;
    } else {
      const vad = new VadStream(this.engine, this.log, this.o.vad ?? {}, this.o.padMs ?? 200);
      try {
        const step = 10 * SPEECH_SAMPLE_RATE;
        const run = async (segs: { start: number; samples: Float32Array }[]) => {
          for (const s of segs) {
            const r = await this.segment(s.samples, s.start);
            segments.push(...r.segments);
            language ||= r.lang;
          }
        };
        for (let off = 0; off < samples.length; off += step)
          await run(await vad.accept(samples.subarray(off, off + step)));
        await run(await vad.flush());
      } finally {
        await vad.close();
      }
    }
    return {
      text: segments.map((s) => s.text).join(' '),
      segments,
      ...(language ? { language } : {}),
      duration_ms,
    };
  }
}
