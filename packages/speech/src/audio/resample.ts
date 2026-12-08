/**
 * Band-limited sample-rate conversion: a Blackman-windowed sinc evaluated from a polyphase table
 * (PHASES fractional offsets, HALF_TAPS taps either side). Streaming, so a meeting's chunks resample
 * without seams; `resample()` is the one-shot form.
 */

const HALF_TAPS = 16;
const PHASES = 512;

interface Kernel {
  /** PHASES+1 rows of 2*HALF_TAPS taps, each row normalised to unit DC gain. */
  table: Float32Array;
}

const kernels = new Map<string, Kernel>();

function kernelFor(from: number, to: number): Kernel {
  const key = `${from}:${to}`;
  const hit = kernels.get(key);
  if (hit) return hit;
  // Low-pass at the lower Nyquist, with a little margin for the transition band.
  const fc = Math.min(1, to / from) * 0.94;
  const width = 2 * HALF_TAPS;
  const table = new Float32Array((PHASES + 1) * width);
  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    for (let k = 0; k < width; k++) {
      // Tap k sits at input offset (k - HALF_TAPS + 1) relative to floor(t); x is its distance from t.
      const x = k - HALF_TAPS + 1 - frac;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * fc * x) / (Math.PI * fc * x);
      const w = (x + HALF_TAPS) / (2 * HALF_TAPS); // 0..1 across the window
      const blackman = w <= 0 || w >= 1 ? 0 : 0.42 - 0.5 * Math.cos(2 * Math.PI * w) + 0.08 * Math.cos(4 * Math.PI * w);
      const v = sinc * blackman;
      table[p * width + k] = v;
      sum += v;
    }
    if (sum !== 0) for (let k = 0; k < width; k++) table[p * width + k]! /= sum;
  }
  const kernel = { table };
  kernels.set(key, kernel);
  return kernel;
}

export class StreamResampler {
  private readonly step: number;
  private readonly kernel: Kernel | null;
  /** Pending input; buf[0] is absolute input sample `bufStart`. */
  private buf = new Float32Array(0);
  private bufStart = 0;
  /** Absolute index of the next output sample. */
  private outIndex = 0;
  /** Input samples seen so far. */
  private inTotal = 0;

  constructor(
    readonly from: number,
    readonly to: number,
  ) {
    if (!(from > 0 && to > 0)) throw new RangeError(`invalid sample rates ${from} → ${to}`);
    this.step = from / to;
    this.kernel = from === to ? null : kernelFor(from, to);
    // Left history: HALF_TAPS-1 zeros so the first outputs have full support.
    this.buf = new Float32Array(HALF_TAPS - 1);
    this.bufStart = -(HALF_TAPS - 1);
  }

  /** Resample the next chunk; returns every output sample that is fully determined so far. */
  push(chunk: Float32Array): Float32Array {
    if (!this.kernel) return chunk.slice();
    this.append(chunk);
    return this.drain(false);
  }

  /** Emit the tail (zero right-padding); the resampler can be reused afterwards. */
  flush(): Float32Array {
    if (!this.kernel) return new Float32Array(0);
    this.append(new Float32Array(HALF_TAPS));
    this.inTotal -= HALF_TAPS;
    return this.drain(true);
  }

  private append(chunk: Float32Array): void {
    const merged = new Float32Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    this.inTotal += chunk.length;
  }

  private drain(final: boolean): Float32Array {
    const width = 2 * HALF_TAPS;
    const table = this.kernel!.table;
    const bufEnd = this.bufStart + this.buf.length;
    const out: number[] = [];
    for (;;) {
      const t = this.outIndex * this.step;
      const base = Math.floor(t);
      // Streaming: emit only outputs whose rightmost tap is buffered. Flush: the zero padding covers
      // every tap, so emit up to the end of the real input.
      if (final ? t >= this.inTotal : base + HALF_TAPS > bufEnd - 1) break;
      const frac = t - base;
      const phase = Math.round(frac * PHASES);
      const row = phase * width;
      const first = base - HALF_TAPS + 1 - this.bufStart;
      let acc = 0;
      for (let k = 0; k < width; k++) {
        const i = first + k;
        if (i >= 0 && i < this.buf.length) acc += this.buf[i]! * table[row + k]!;
      }
      out.push(acc);
      this.outIndex++;
    }
    // Drop input no future output needs.
    const nextBase = Math.floor(this.outIndex * this.step);
    const keepFrom = nextBase - HALF_TAPS + 1;
    const drop = Math.max(0, Math.min(this.buf.length, keepFrom - this.bufStart));
    if (drop > 0) {
      this.buf = this.buf.slice(drop);
      this.bufStart += drop;
    }
    if (final) {
      // Reset to a fresh stream state.
      this.buf = new Float32Array(HALF_TAPS - 1);
      this.bufStart = -(HALF_TAPS - 1);
      this.outIndex = 0;
      this.inTotal = 0;
    }
    return Float32Array.from(out);
  }
}

/** One-shot resample (returns the input itself when the rates match). */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const r = new StreamResampler(from, to);
  const a = r.push(samples);
  const b = r.flush();
  const out = new Float32Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Average interleaved channels to mono. */
export function deinterleaveToMono(interleaved: Float32Array, channels: number): Float32Array {
  if (channels === 1) return interleaved;
  const frames = Math.floor(interleaved.length / channels);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    for (let c = 0; c < channels; c++) acc += interleaved[i * channels + c]!;
    out[i] = acc / channels;
  }
  return out;
}

/** Concatenate float arrays. */
export function concatFloat(parts: Float32Array[]): Float32Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Float32Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
