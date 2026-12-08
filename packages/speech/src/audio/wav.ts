import { AudioDecodeError } from './errors.js';

/** Mono PCM in [-1, 1]. */
export interface PcmAudio {
  samples: Float32Array;
  sampleRate: number;
}

export interface WavFormat {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  encoding: 'pcm' | 'float';
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

const MIN_WAV_SAMPLE_RATE = 4_000;
const MAX_WAV_SAMPLE_RATE = 384_000;
const MAX_WAV_CHANNELS = 16;

const sanitizeFloat = (v: number): number => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0);

const ascii = (b: Uint8Array, at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n));

/** True when the bytes start with a RIFF/WAVE header. */
export const isWav = (b: Uint8Array): boolean =>
  b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WAVE';

/**
 * Read a RIFF/WAVE header: the format and the sample data. Supports integer PCM (8/16/24/32-bit),
 * IEEE float (32/64-bit) and WAVE_FORMAT_EXTENSIBLE with either sub-format. A `data` chunk whose
 * size is 0 or 0xFFFFFFFF (streaming writers) extends to the end of the buffer.
 */
export function parseWav(buf: Uint8Array): { format: WavFormat; data: Uint8Array; frames: number } {
  if (!isWav(buf)) throw new AudioDecodeError('not a RIFF/WAVE file');
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let format: WavFormat | null = null;
  let data: Uint8Array | null = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = ascii(buf, off, 4);
    let size = view.getUint32(off + 4, true);
    const body = off + 8;
    if (id === 'data' && (size === 0 || size === 0xffffffff || body + size > buf.length)) size = buf.length - body;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > buf.length) throw new AudioDecodeError('truncated fmt chunk');
      let tag = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      if (tag === WAVE_FORMAT_EXTENSIBLE) {
        if (size < 40 || body + 26 > buf.length) throw new AudioDecodeError('truncated WAVE_FORMAT_EXTENSIBLE header');
        tag = view.getUint16(body + 24, true); // first two bytes of the sub-format GUID
      }
      if (tag !== WAVE_FORMAT_PCM && tag !== WAVE_FORMAT_IEEE_FLOAT) {
        throw new AudioDecodeError(`unsupported WAV encoding (format tag ${tag})`);
      }
      const encoding = tag === WAVE_FORMAT_PCM ? 'pcm' : 'float';
      const okBits = encoding === 'pcm' ? [8, 16, 24, 32] : [32, 64];
      if (!okBits.includes(bitsPerSample)) {
        throw new AudioDecodeError(`unsupported WAV sample size ${bitsPerSample} bits (${encoding})`);
      }
      if (channels < 1 || channels > MAX_WAV_CHANNELS) {
        throw new AudioDecodeError(`invalid WAV channel count ${channels} (expected 1..${MAX_WAV_CHANNELS})`);
      }
      if (sampleRate < MIN_WAV_SAMPLE_RATE || sampleRate > MAX_WAV_SAMPLE_RATE) {
        throw new AudioDecodeError(
          `invalid WAV sample rate ${sampleRate} Hz (expected ${MIN_WAV_SAMPLE_RATE}..${MAX_WAV_SAMPLE_RATE})`,
        );
      }
      format = { sampleRate, channels, bitsPerSample, encoding };
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
      if (format) break;
    }
    off = body + size + (size & 1);
  }
  if (!format) throw new AudioDecodeError('WAV file has no fmt chunk');
  if (!data) throw new AudioDecodeError('WAV file has no data chunk');
  const frames = Math.floor(data.length / ((format.bitsPerSample / 8) * format.channels));
  return { format, data, frames };
}

/** Decode a RIFF/WAVE file (see parseWav) to mono float32, channels averaged. */
export function decodeWav(buf: Uint8Array): PcmAudio & { format: WavFormat } {
  const { format, data, frames } = parseWav(buf);
  const bytesPerSample = format.bitsPerSample / 8;
  const frameBytes = bytesPerSample * format.channels;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = new Float32Array(frames);
  const read = sampleReader(format, dv);
  const scale = 1 / format.channels;
  for (let i = 0; i < frames; i++) {
    let acc = 0;
    const base = i * frameBytes;
    for (let c = 0; c < format.channels; c++) acc += read(base + c * bytesPerSample);
    out[i] = format.channels === 1 ? acc : acc * scale;
  }
  return { samples: out, sampleRate: format.sampleRate, format };
}

function sampleReader(f: WavFormat, dv: DataView): (at: number) => number {
  if (f.encoding === 'float') {
    return f.bitsPerSample === 32
      ? (at) => sanitizeFloat(dv.getFloat32(at, true))
      : (at) => sanitizeFloat(dv.getFloat64(at, true));
  }
  switch (f.bitsPerSample) {
    case 8:
      return (at) => (dv.getUint8(at) - 128) / 128;
    case 16:
      return (at) => dv.getInt16(at, true) / 32768;
    case 24:
      return (at) => {
        const v = dv.getUint8(at) | (dv.getUint8(at + 1) << 8) | (dv.getInt8(at + 2) << 16);
        return v / 8388608;
      };
    default:
      return (at) => dv.getInt32(at, true) / 2147483648;
  }
}

/** Float [-1, 1] → clamped int16. */
export function floatToInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = sanitizeFloat(samples[i]!);
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

/** Encode mono float samples as a 16-bit PCM WAV file. */
export function encodeWav(samples: Float32Array, sampleRate: number): Buffer {
  const pcm = floatToInt16(samples);
  const out = Buffer.alloc(44 + pcm.length * 2);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + pcm.length * 2, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(WAVE_FORMAT_PCM, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(pcm.length * 2, 40);
  for (let i = 0; i < pcm.length; i++) out.writeInt16LE(pcm[i]!, 44 + i * 2);
  return out;
}
