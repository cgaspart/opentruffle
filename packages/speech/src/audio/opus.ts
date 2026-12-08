import { randomInt } from 'node:crypto';
import OpusScript from 'opusscript';
import { AudioDecodeError, UnsupportedAudioError } from './errors.js';
import { OggMuxer } from './ogg.js';
import { floatToInt16 } from './wav.js';

/** Opus (RFC 6716) via libopus compiled to WebAssembly (opusscript), plus Ogg Opus (RFC 7845) framing. */

type OpusRate = 8000 | 12000 | 16000 | 24000 | 48000;
const OPUS_RATES: readonly number[] = [8000, 12000, 16000, 24000, 48000];
export const isOpusRate = (r: number): r is OpusRate => OPUS_RATES.includes(r);

export interface OpusHead {
  version: number;
  channels: number;
  /** Samples at 48 kHz to discard from the start of the decoded stream. */
  preSkip: number;
  inputSampleRate: number;
  /** Q7.8 dB. */
  outputGain: number;
  mappingFamily: number;
}

const OPUS_HEAD = 'OpusHead';
const OPUS_TAGS = 'OpusTags';

const startsWith = (b: Uint8Array, magic: string): boolean =>
  b.length >= magic.length && String.fromCharCode(...b.subarray(0, magic.length)) === magic;

export const isOpusHead = (b: Uint8Array): boolean => startsWith(b, OPUS_HEAD);
export const isOpusTags = (b: Uint8Array): boolean => startsWith(b, OPUS_TAGS);

export function parseOpusHead(b: Uint8Array): OpusHead {
  if (!isOpusHead(b) || b.length < 19) throw new AudioDecodeError('invalid OpusHead');
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return {
    version: b[8]!,
    channels: b[9]!,
    preSkip: v.getUint16(10, true),
    inputSampleRate: v.getUint32(12, true),
    outputGain: v.getInt16(16, true),
    mappingFamily: b[18]!,
  };
}

export function buildOpusHead(h: Pick<OpusHead, 'channels' | 'preSkip' | 'inputSampleRate'>): Uint8Array {
  const b = new Uint8Array(19);
  const v = new DataView(b.buffer);
  b.set(Buffer.from(OPUS_HEAD, 'ascii'), 0);
  b[8] = 1;
  b[9] = h.channels;
  v.setUint16(10, h.preSkip, true);
  v.setUint32(12, h.inputSampleRate, true);
  v.setInt16(16, 0, true);
  b[18] = 0;
  return b;
}

function buildOpusTags(vendor: string): Uint8Array {
  const vend = Buffer.from(vendor, 'utf8');
  const b = Buffer.alloc(8 + 4 + vend.length + 4);
  b.write(OPUS_TAGS, 0, 'ascii');
  b.writeUInt32LE(vend.length, 8);
  vend.copy(b, 12);
  b.writeUInt32LE(0, 12 + vend.length);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

/**
 * Decodes an Opus stream to mono float at `outputRate` (libopus downmixes stereo). Applies the
 * OpusHead pre-skip and output gain. Packets that fail to decode are dropped (counted in `errors`).
 */
export class OpusStreamDecoder {
  private opus: OpusScript | null;
  private skip: number;
  private readonly gain: number;
  errors = 0;

  constructor(
    head: OpusHead,
    readonly outputRate: OpusRate = 16_000,
  ) {
    if (head.mappingFamily !== 0 && head.channels > 2) {
      throw new UnsupportedAudioError(`multichannel Opus (${head.channels} channels) is not supported`);
    }
    if (head.channels < 1 || head.channels > 2) throw new AudioDecodeError('invalid Opus channel count');
    this.opus = new OpusScript(outputRate, 1);
    this.skip = Math.round((head.preSkip * outputRate) / 48_000);
    this.gain = head.outputGain ? 10 ** (head.outputGain / 256 / 20) : 1;
  }

  decode(packet: Uint8Array): Float32Array {
    if (!this.opus) throw new Error('decoder closed');
    if (!packet.length) return new Float32Array(0);
    let pcm: Buffer;
    try {
      pcm = this.opus.decode(Buffer.from(packet.buffer, packet.byteOffset, packet.byteLength));
    } catch {
      this.errors++;
      return new Float32Array(0);
    }
    const ints = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength >> 1);
    let start = 0;
    if (this.skip > 0) {
      start = Math.min(this.skip, ints.length);
      this.skip -= start;
    }
    const out = new Float32Array(ints.length - start);
    const k = this.gain / 32768;
    for (let i = start; i < ints.length; i++) {
      const v = ints[i]! * k;
      out[i - start] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
    }
    return out;
  }

  close(): void {
    this.opus?.delete();
    this.opus = null;
  }
}

/** Synthesise an OpusHead for a WebM track without CodecPrivate. */
export function opusHeadFromTrack(channels: number, codecDelayNs: number): OpusHead {
  return {
    version: 1,
    channels,
    preSkip: Math.round((codecDelayNs * 48_000) / 1e9),
    inputSampleRate: 48_000,
    outputGain: 0,
    mappingFamily: 0,
  };
}

export interface OggOpusEncoderOptions {
  /** Input sample rate; must be an Opus rate (8/12/16/24/48 kHz). */
  sampleRate: number;
  bitrate?: number;
  application?: 'voip' | 'audio';
  /** Packets per Ogg page (default 50 = one second at 20 ms frames). */
  packetsPerPage?: number;
  vendor?: string;
}

/** Encoder lookahead at 48 kHz for the VOIP/AUDIO applications (2.5 ms + 4 ms). */
const OPUS_LOOKAHEAD_48K = 312;

/**
 * Mono float → Ogg Opus (RFC 7845), 20 ms frames. Push samples as they come; `finish()` returns
 * the whole file. `takeBytes()` drains what has been produced so far (for streaming).
 */
export class OggOpusEncoder {
  private opus: OpusScript | null;
  private readonly mux: OggMuxer;
  private readonly frame: number;
  private readonly factor: number;
  private readonly packetsPerPage: number;
  private pending = new Float32Array(0);
  private pages: Uint8Array[] = [];
  private framesEncoded = 0;
  private samplesIn = 0;
  private finished = false;

  constructor(readonly o: OggOpusEncoderOptions) {
    if (!isOpusRate(o.sampleRate)) throw new RangeError(`Opus cannot encode at ${o.sampleRate} Hz`);
    const app = o.application === 'audio' ? OpusScript.Application.AUDIO : OpusScript.Application.VOIP;
    this.opus = new OpusScript(o.sampleRate, 1, app);
    this.opus.setBitrate(o.bitrate ?? 32_000);
    this.frame = o.sampleRate / 50;
    this.factor = 48_000 / o.sampleRate;
    this.packetsPerPage = o.packetsPerPage ?? 50;
    this.mux = new OggMuxer(randomInt(1, 0x7fffffff));
    const head = buildOpusHead({ channels: 1, preSkip: OPUS_LOOKAHEAD_48K, inputSampleRate: o.sampleRate });
    this.pages.push(...this.mux.packet(head, 0n), ...this.mux.flush());
    this.pages.push(...this.mux.packet(buildOpusTags(o.vendor ?? 'opentruffle'), 0n), ...this.mux.flush());
  }

  /** Total input samples accepted. */
  get samples(): number {
    return this.samplesIn;
  }

  push(samples: Float32Array): void {
    if (this.finished) throw new Error('encoder finished');
    this.samplesIn += samples.length;
    const all = new Float32Array(this.pending.length + samples.length);
    all.set(this.pending, 0);
    all.set(samples, this.pending.length);
    let off = 0;
    while (all.length - off >= this.frame) {
      this.encodeFrame(all.subarray(off, off + this.frame));
      off += this.frame;
    }
    this.pending = all.slice(off);
  }

  /** Bytes produced so far (complete pages only), removed from the encoder. */
  takeBytes(): Buffer {
    const out = Buffer.concat(this.pages);
    this.pages = [];
    return out;
  }

  /** Flush the tail (covering the encoder lookahead), write the end-of-stream page, return all remaining bytes. */
  finish(): Buffer {
    if (this.finished) return this.takeBytes();
    // Feed enough silence for the lookahead so the final granule never exceeds the decoded length.
    const lookahead = Math.ceil(OPUS_LOOKAHEAD_48K / this.factor);
    let tail = new Float32Array(this.pending.length + lookahead);
    tail.set(this.pending, 0);
    const rem = tail.length % this.frame;
    if (rem) {
      const padded = new Float32Array(tail.length + (this.frame - rem));
      padded.set(tail, 0);
      tail = padded;
    }
    this.pending = new Float32Array(0);
    for (let off = 0; off < tail.length; off += this.frame)
      this.encodeFrame(tail.subarray(off, off + this.frame), true);
    // End trimming: the last page's granule is pre-skip + real input length (RFC 7845 §4.4).
    const finalGranule = BigInt(OPUS_LOOKAHEAD_48K + Math.round(this.samplesIn * this.factor));
    this.pages.push(...this.mux.finish(finalGranule));
    this.finished = true;
    this.opus?.delete();
    this.opus = null;
    return this.takeBytes();
  }

  /** Release the encoder without producing output. */
  close(): void {
    this.opus?.delete();
    this.opus = null;
    this.finished = true;
  }

  private encodeFrame(frame: Float32Array, deferFlush = false): void {
    if (!this.opus) throw new Error('encoder closed');
    const pcm = floatToInt16(frame);
    const packet = this.opus.encode(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), this.frame);
    this.framesEncoded++;
    const granule = BigInt(this.framesEncoded * this.frame * this.factor);
    this.pages.push(...this.mux.packet(new Uint8Array(packet), granule));
    if (!deferFlush && this.mux.queuedPackets >= this.packetsPerPage) this.pages.push(...this.mux.flush());
  }
}
