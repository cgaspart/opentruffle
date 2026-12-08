import type { Logger } from '@opentruffle/shared';
import type { SpeechEngine, VadHandle } from './engine.js';
import { type SherpaVadParams, SPEECH_SAMPLE_RATE, VAD_DEFAULTS } from './models.js';
import type { RawVadSegment } from './protocol.js';

/**
 * Energy-based voice-activity detection, used when `ten-vad.onnx` is absent (and by the fake
 * engine). Windows whose RMS reaches `threshold` count as speech; segments close after
 * `minSilenceDuration` of silence, shorter than `minSpeechDuration` are dropped, and longer than
 * `maxSpeechDuration` are split.
 */
export class EnergyVad implements VadHandle {
  private readonly p: SherpaVadParams & { rms: number };
  /** Absolute index of the next sample to be accepted. */
  private pos = 0;
  /** Samples of the open segment (from its first speech window up to now). */
  private open: Float32Array[] = [];
  private openLen = 0;
  private openStart = -1;
  /** Length of the open segment up to its last speech window. */
  private speechEnd = 0;
  private silence = 0;
  private window = new Float32Array(0);

  constructor(params: Partial<SherpaVadParams> & { rms?: number } = {}) {
    this.p = { ...VAD_DEFAULTS, rms: 0.01, ...params };
  }

  async accept(samples: Float32Array): Promise<RawVadSegment[]> {
    return this.acceptSync(samples);
  }

  async flush(): Promise<RawVadSegment[]> {
    const out: RawVadSegment[] = [];
    if (this.window.length) {
      this.consumeWindow(this.window, out);
      this.window = new Float32Array(0);
    }
    this.closeSegment(out);
    return out;
  }

  async close(): Promise<void> {
    this.open = [];
    this.openLen = 0;
    this.openStart = -1;
  }

  acceptSync(samples: Float32Array): RawVadSegment[] {
    const out: RawVadSegment[] = [];
    const ws = this.p.windowSize;
    let data = samples;
    if (this.window.length) {
      data = new Float32Array(this.window.length + samples.length);
      data.set(this.window, 0);
      data.set(samples, this.window.length);
    }
    let off = 0;
    for (; off + ws <= data.length; off += ws) this.consumeWindow(data.subarray(off, off + ws), out);
    this.window = data.slice(off);
    return out;
  }

  private consumeWindow(w: Float32Array, out: RawVadSegment[]): void {
    let acc = 0;
    for (let i = 0; i < w.length; i++) {
      const v = w[i]!;
      if (Number.isFinite(v)) acc += v * v;
    }
    const speech = Math.sqrt(acc / w.length) >= this.p.rms;
    const rate = SPEECH_SAMPLE_RATE;
    if (this.openStart < 0) {
      if (speech) {
        this.openStart = this.pos;
        this.open = [w.slice()];
        this.openLen = w.length;
        this.speechEnd = w.length;
        this.silence = 0;
      }
    } else {
      this.open.push(w.slice());
      this.openLen += w.length;
      if (speech) {
        this.speechEnd = this.openLen;
        this.silence = 0;
      } else {
        this.silence += w.length;
      }
      if (this.silence >= this.p.minSilenceDuration * rate) this.closeSegment(out);
      else if (this.openLen >= this.p.maxSpeechDuration * rate) {
        this.speechEnd = this.openLen;
        this.closeSegment(out);
      }
    }
    this.pos += w.length;
  }

  private closeSegment(out: RawVadSegment[]): void {
    if (this.openStart < 0) return;
    if (this.speechEnd >= this.p.minSpeechDuration * SPEECH_SAMPLE_RATE) {
      const all = new Float32Array(this.openLen);
      let o = 0;
      for (const part of this.open) {
        all.set(part, o);
        o += part.length;
      }
      out.push({ start: this.openStart, samples: all.slice(0, this.speechEnd) });
    }
    this.open = [];
    this.openLen = 0;
    this.openStart = -1;
    this.speechEnd = 0;
    this.silence = 0;
  }
}

/**
 * The most recent audio of a stream, addressed by absolute sample index, so speech segments can be
 * padded with the audio just before and after them (VADs clip soft word onsets and endings).
 */
export class PcmHistory {
  private parts: { start: number; data: Float32Array }[] = [];
  private end = 0;

  constructor(private readonly keepSamples: number) {}

  /** Absolute index one past the newest sample. */
  get length(): number {
    return this.end;
  }

  append(samples: Float32Array): void {
    if (!samples.length) return;
    this.parts.push({ start: this.end, data: samples });
    this.end += samples.length;
    const keepFrom = this.end - this.keepSamples;
    while (this.parts.length > 1 && this.parts[0]!.start + this.parts[0]!.data.length <= keepFrom) this.parts.shift();
  }

  /** Samples in [from, to) that are still held (clamped to what is available). */
  slice(from: number, to: number): { start: number; samples: Float32Array } {
    const first = this.parts[0];
    const lo = Math.max(from, first ? first.start : this.end);
    const hi = Math.min(to, this.end);
    if (hi <= lo) return { start: lo, samples: new Float32Array(0) };
    const out = new Float32Array(hi - lo);
    for (const p of this.parts) {
      const a = Math.max(lo, p.start);
      const b = Math.min(hi, p.start + p.data.length);
      if (b > a) out.set(p.data.subarray(a - p.start, b - p.start), a - lo);
    }
    return { start: lo, samples: out };
  }
}

export interface PaddedSegment {
  /** Absolute start sample at 16 kHz (after padding). */
  start: number;
  samples: Float32Array;
}

/**
 * A VAD over one continuous stream, with padding from a PcmHistory and transparent recovery when
 * the engine's worker restarts (the new VAD continues at the current stream position).
 */
export class VadStream {
  private handle: VadHandle | null = null;
  /** Stream position at which the current handle was created (its segment starts are relative to it). */
  private base = 0;
  private readonly history: PcmHistory;
  private readonly padSamples: number;
  private readonly pending: RawVadSegment[] = [];
  /** End of the last released (padded) segment. */
  private releasedUntil = 0;

  constructor(
    private readonly engine: SpeechEngine,
    private readonly log: Logger,
    private readonly params: Partial<SherpaVadParams> = {},
    padMs = 200,
  ) {
    this.padSamples = Math.round((padMs / 1000) * SPEECH_SAMPLE_RATE);
    const maxSpeech = params.maxSpeechDuration ?? VAD_DEFAULTS.maxSpeechDuration;
    const minSilence = params.minSilenceDuration ?? VAD_DEFAULTS.minSilenceDuration;
    this.history = new PcmHistory(Math.ceil((maxSpeech + minSilence + 5) * SPEECH_SAMPLE_RATE) + this.padSamples);
  }

  /** Total samples accepted. */
  get position(): number {
    return this.history.length;
  }

  async accept(samples: Float32Array): Promise<PaddedSegment[]> {
    if (!samples.length) return this.release(false);
    const startPos = this.history.length;
    this.history.append(samples);
    const segs = await this.run((h) => h.accept(samples), startPos);
    this.pending.push(...segs);
    return this.release(false);
  }

  async flush(): Promise<PaddedSegment[]> {
    const segs = await this.run((h) => h.flush(), this.history.length);
    this.pending.push(...segs);
    return this.release(true);
  }

  async close(): Promise<void> {
    const h = this.handle;
    this.handle = null;
    await h?.close();
  }

  private async run(op: (h: VadHandle) => Promise<RawVadSegment[]>, startPos: number): Promise<RawVadSegment[]> {
    for (let attempt = 0; ; attempt++) {
      if (!this.handle) {
        this.handle = await this.engine.createVad(this.params);
        this.base = startPos;
      }
      try {
        const segs = await op(this.handle);
        return segs.map((s) => ({ start: s.start + this.base, samples: s.samples }));
      } catch (err) {
        if (attempt >= 1) throw err;
        this.log.warn('VAD failed; recreating it', { error: err instanceof Error ? err.message : String(err) });
        this.handle = null;
      }
    }
  }

  /**
   * Padded segments. A segment's trailing pad needs audio that may not have arrived yet, so it is
   * held back until `padSamples` past its end are buffered (or the stream ends).
   */
  private release(final: boolean): PaddedSegment[] {
    const out: PaddedSegment[] = [];
    while (this.pending.length) {
      const s = this.pending[0]!;
      const end = s.start + s.samples.length;
      if (!final && this.history.length < end + this.padSamples) break;
      this.pending.shift();
      // Never overlap the previous segment (a VAD splits long speech into contiguous segments).
      const from = Math.max(0, s.start - this.padSamples, this.releasedUntil);
      const to = final
        ? Math.min(this.history.length, Math.max(from, end + this.padSamples))
        : Math.max(from, end + this.padSamples);
      const padded = this.history.slice(from, to);
      if (padded.start === from && padded.samples.length === to - from) {
        if (padded.samples.length > 0) out.push(padded);
        this.releasedUntil = to;
      } else {
        // History no longer holds the whole padded range (very long segment): use the VAD's samples.
        const cut = Math.min(s.samples.length, Math.max(0, this.releasedUntil - s.start));
        const tail = s.samples.subarray(cut);
        if (tail.length > 0) out.push({ start: s.start + cut, samples: tail });
        this.releasedUntil = Math.max(this.releasedUntil, end);
      }
    }
    return out;
  }
}
