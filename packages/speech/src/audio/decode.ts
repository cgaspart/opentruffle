import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { AudioDecodeError, AudioTooLongError, UnsupportedAudioError } from './errors.js';
import { isOgg, OggDemuxer } from './ogg.js';
import { isOpusHead, isOpusTags, OpusStreamDecoder, opusHeadFromTrack, parseOpusHead } from './opus.js';
import { concatFloat, StreamResampler } from './resample.js';
import { decodeWav, isWav, parseWav } from './wav.js';
import { isWebm, type WebmAudioTrack, WebmDemuxer } from './webm.js';

/** Every decoder in this module produces mono float32 at this rate. */
export const DECODE_RATE = 16_000;

export type Container = 'wav' | 'ogg' | 'webm' | 'mp4' | 'other';

/** Containers decoded natively (Opus in Ogg/WebM, PCM WAV); the rest go to ffmpeg. */
export type StreamContainer = 'wav' | 'ogg' | 'webm';

/** `audio/webm;codecs=opus` → `audio/webm`. */
export const baseMime = (mime: string | null | undefined): string => (mime ?? '').split(';')[0]!.trim().toLowerCase();

export function containerFromMime(mime: string | null | undefined): Container | null {
  switch (baseMime(mime)) {
    case 'audio/wav':
    case 'audio/wave':
    case 'audio/x-wav':
    case 'audio/vnd.wave':
      return 'wav';
    case 'audio/ogg':
    case 'application/ogg':
    case 'audio/opus':
      return 'ogg';
    case 'audio/webm':
    case 'video/webm':
      return 'webm';
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
    case 'audio/aac':
    case 'video/mp4':
      return 'mp4';
    case 'audio/mpeg':
    case 'audio/mp3':
    case 'audio/flac':
    case 'audio/x-flac':
      return 'other';
    default:
      return null;
  }
}

const isMp4 = (b: Uint8Array): boolean =>
  b.length >= 8 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70; // ....ftyp

/** Identify the container from magic bytes (null when unknown). */
export function sniffContainer(b: Uint8Array): Container | null {
  if (isWav(b)) return 'wav';
  if (isOgg(b)) return 'ogg';
  if (isWebm(b)) return 'webm';
  if (isMp4(b)) return 'mp4';
  return null;
}

/** Sniffed container first (clients mislabel), then the declared MIME type. */
export function detectContainer(b: Uint8Array, mime?: string | null): Container | null {
  return sniffContainer(b) ?? containerFromMime(mime);
}

/** Options for one push into an AudioStreamDecoder. */
export interface PushOptions {
  /**
   * The bytes start an upload chunk. A chunk that begins with a new stream header (the client
   * restarted its recorder) then starts a new stream even if the previous one was cut mid-element.
   */
  boundary?: boolean;
}

/** Incremental decoder for one continuous upload (a meeting's chunks). Output: 16 kHz mono. */
export interface AudioStreamDecoder {
  readonly container: StreamContainer;
  /** Decode the next bytes of the stream. */
  push(bytes: Uint8Array, o?: PushOptions): Float32Array;
  /**
   * The next bytes do not follow the previous ones (a lost or undecodable chunk): drop partly read
   * data and resume at the next point the container allows (Ogg page, WebM Cluster). Stream
   * headers already seen are kept.
   */
  resync(): void;
  /** Drain buffered samples at the end of the stream. */
  finish(): Float32Array;
  close(): void;
}

/**
 * An Ogg Opus stream. Chained streams (RFC 7845 §3: a new logical stream starting with its own
 * OpusHead after the previous one, as a restarted recorder produces) are followed; pages of other,
 * non-Opus logical streams are ignored.
 */
class OggOpusStreamDecoder implements AudioStreamDecoder {
  readonly container = 'ogg' as const;
  private readonly demux = new OggDemuxer();
  private serial: number | null = null;
  private decoder: OpusStreamDecoder | null = null;
  private headersSeen = 0;
  /** Saw a non-Opus logical stream. */
  private foreign = false;

  push(bytes: Uint8Array, o: PushOptions = {}): Float32Array {
    // A chunk that starts with a beginning-of-stream page: whatever was buffered was cut short.
    if (o.boundary && this.serial !== null && isOgg(bytes) && bytes.length > 5 && bytes[5]! & 0x02) {
      this.demux.reset();
    }
    const out: Float32Array[] = [];
    for (const p of this.demux.push(bytes)) {
      if (p.bos) {
        if (isOpusHead(p.data)) this.startStream(p.serial, p.data);
        else if (this.serial === null) this.foreign = true; // another stream's header: ignored
        continue;
      }
      if (this.serial === null) {
        if (this.foreign) throw new UnsupportedAudioError(NOT_OPUS);
        throw new AudioDecodeError('Ogg audio arrived before its Opus header');
      }
      if (p.serial !== this.serial) continue;
      if (this.headersSeen === 1 && isOpusTags(p.data)) {
        this.headersSeen = 2;
        continue;
      }
      out.push(this.decoder!.decode(p.data));
    }
    return concatFloat(out);
  }

  private startStream(serial: number, head: Uint8Array): void {
    const decoder = new OpusStreamDecoder(parseOpusHead(head), DECODE_RATE);
    this.decoder?.close();
    this.decoder = decoder;
    this.serial = serial;
    this.headersSeen = 1;
  }

  resync(): void {
    this.demux.reset();
  }

  finish(): Float32Array {
    if (this.serial === null && this.foreign) throw new UnsupportedAudioError(NOT_OPUS);
    return new Float32Array(0);
  }

  close(): void {
    this.decoder?.close();
    this.decoder = null;
  }
}

const NOT_OPUS = 'Ogg stream is not Opus (only Ogg Opus is decoded natively)';

/**
 * A WebM stream with an Opus audio track (MediaRecorder `audio/webm;codecs=opus`). A new EBML
 * header (a restarted recorder) starts a new stream with its own track and decoder.
 */
class WebmOpusStreamDecoder implements AudioStreamDecoder {
  readonly container = 'webm' as const;
  private readonly demux = new WebmDemuxer();
  private decoder: OpusStreamDecoder | null = null;
  /** The track `decoder` was created for. */
  private decoderTrack: WebmAudioTrack | null = null;

  push(bytes: Uint8Array, o: PushOptions = {}): Float32Array {
    if (o.boundary && isWebm(bytes)) this.demux.restart();
    const out: Float32Array[] = [];
    for (const f of this.demux.pushFrames(bytes)) {
      if (f.track !== this.decoderTrack) this.openTrack(f.track);
      out.push(this.decoder!.decode(f.data));
    }
    // Validate a new track's codec as soon as its header is read.
    const track = this.demux.track;
    if (track && track !== this.decoderTrack) this.openTrack(track);
    if (this.demux.orphanBlocks) {
      this.demux.orphanBlocks = 0;
      if (!out.length) {
        throw new AudioDecodeError('WebM audio arrived without its track header (the recorder must be restarted)');
      }
    }
    return concatFloat(out);
  }

  private openTrack(track: WebmAudioTrack): void {
    if (track.codecId !== 'A_OPUS') {
      throw new UnsupportedAudioError(`WebM codec ${track.codecId || 'unknown'} is not decoded natively (only Opus)`);
    }
    const head =
      track.codecPrivate && isOpusHead(track.codecPrivate)
        ? parseOpusHead(track.codecPrivate)
        : opusHeadFromTrack(track.channels, track.codecDelayNs);
    const decoder = new OpusStreamDecoder(head, DECODE_RATE);
    this.decoder?.close();
    this.decoder = decoder;
    this.decoderTrack = track;
  }

  resync(): void {
    this.demux.resync();
  }

  finish(): Float32Array {
    return new Float32Array(0);
  }

  close(): void {
    this.decoder?.close();
    this.decoder = null;
  }
}

/** A sequence of self-contained WAV files (each chunk a full RIFF file), resampled seamlessly. */
class WavChunkStreamDecoder implements AudioStreamDecoder {
  readonly container = 'wav' as const;
  private resampler: StreamResampler | null = null;

  push(bytes: Uint8Array): Float32Array {
    if (!bytes.length) return new Float32Array(0);
    const wav = decodeWav(bytes);
    if (wav.sampleRate === DECODE_RATE && !this.resampler) return wav.samples;
    const parts: Float32Array[] = [];
    if (this.resampler && this.resampler.from !== wav.sampleRate) {
      parts.push(this.resampler.flush());
      this.resampler = null;
    }
    if (wav.sampleRate === DECODE_RATE) {
      parts.push(wav.samples);
      return concatFloat(parts);
    }
    this.resampler ??= new StreamResampler(wav.sampleRate, DECODE_RATE);
    parts.push(this.resampler.push(wav.samples));
    return sanitizePcm(concatFloat(parts));
  }

  resync(): void {
    // Every chunk is a complete file: nothing carries over.
  }

  finish(): Float32Array {
    const tail = this.resampler?.flush() ?? new Float32Array(0);
    this.resampler = null;
    return sanitizePcm(tail);
  }

  close(): void {
    this.resampler = null;
  }
}

export function createStreamDecoder(container: StreamContainer): AudioStreamDecoder {
  switch (container) {
    case 'ogg':
      return new OggOpusStreamDecoder();
    case 'webm':
      return new WebmOpusStreamDecoder();
    case 'wav':
      return new WavChunkStreamDecoder();
  }
}

/** Bytes per push in decodeBounded: small enough that one slice cannot decode to much audio. */
const BOUNDED_SLICE = 16 * 1024;

const describeLimit = (seconds: number): string =>
  seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds)} s`;

/**
 * Push `bytes` into `d`, throwing AudioTooLongError as soon as the decoded audio exceeds
 * `maxSamples` (16 kHz), so a small, highly compressed upload cannot expand into gigabytes. WAV
 * duration is checked from the header before decoding; compressed streams are pushed in slices.
 */
export function decodeBounded(
  d: AudioStreamDecoder,
  bytes: Uint8Array,
  maxSamples: number,
  o: PushOptions = {},
): Float32Array {
  const tooLong = () => new AudioTooLongError(`audio is longer than ${describeLimit(maxSamples / DECODE_RATE)}`);
  if (d.container === 'wav') {
    if (bytes.length) {
      const { format, frames } = parseWav(bytes);
      if ((frames * DECODE_RATE) / format.sampleRate > maxSamples + 1) throw tooLong();
    }
    return d.push(bytes, o);
  }
  const parts: Float32Array[] = [];
  let n = 0;
  for (let off = 0; off < bytes.length; off += BOUNDED_SLICE) {
    const pcm = d.push(bytes.subarray(off, off + BOUNDED_SLICE), off === 0 ? o : {});
    n += pcm.length;
    if (n > maxSamples) throw tooLong();
    parts.push(pcm);
  }
  return concatFloat(parts);
}

/** Decodes audio the native decoders cannot (AAC in MP4, MP3, FLAC, Vorbis, ...) to 16 kHz mono. */
export type FallbackDecoder = (bytes: Uint8Array, mime: string, o: { maxSeconds: number }) => Promise<Float32Array>;

export interface DecodeOptions {
  /** Decoder for formats without a native path; null disables the fallback. */
  fallback?: FallbackDecoder | null;
  /** Reject audio longer than this (default 30 min). */
  maxSeconds?: number;
}

export const DEFAULT_MAX_DECODE_SECONDS = 30 * 60;

/** Clamp non-finite or out-of-range float PCM samples into [-1, 1] (no-op fast path when already clean). */
function sanitizePcm(samples: Float32Array): Float32Array {
  let clean = true;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!;
    if (!Number.isFinite(v) || v < -1 || v > 1) {
      clean = false;
      break;
    }
  }
  if (clean) return samples;
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i]!;
    out[i] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
  }
  return out;
}

/**
 * Decode a whole upload to 16 kHz mono float. WAV and Opus (Ogg/WebM) decode natively; everything
 * else, or a native decode that hits an unsupported codec, goes to the fallback (ffmpeg).
 */
export async function decodeAudio(
  bytes: Uint8Array,
  mime: string | null,
  o: DecodeOptions = {},
): Promise<Float32Array> {
  if (!bytes.length) throw new AudioDecodeError('empty audio body');
  const maxSeconds = o.maxSeconds ?? DEFAULT_MAX_DECODE_SECONDS;
  const maxSamples = maxSeconds * DECODE_RATE;
  const container = detectContainer(bytes, mime);
  const fallback = async (why: string): Promise<Float32Array> => {
    if (!o.fallback) throw new UnsupportedAudioError(`${why}; install ffmpeg to decode it`);
    return sanitizePcm(await o.fallback(bytes, baseMime(mime) || 'application/octet-stream', { maxSeconds }));
  };
  let samples: Float32Array;
  if (container === 'wav' || container === 'ogg' || container === 'webm') {
    const d = createStreamDecoder(container);
    try {
      samples = sanitizePcm(concatFloat([decodeBounded(d, bytes, maxSamples), d.finish()]));
    } catch (err) {
      if (err instanceof UnsupportedAudioError) samples = await fallback(err.message);
      else throw err;
    } finally {
      d.close();
    }
  } else if (container === null) {
    samples = await fallback(`unrecognised audio format${mime ? ` (${baseMime(mime)})` : ''}`);
  } else {
    samples = await fallback(`${baseMime(mime) || container} is not decoded natively`);
  }
  if (samples.length > maxSamples) {
    throw new AudioTooLongError(`audio is longer than ${describeLimit(maxSeconds)}`);
  }
  return samples;
}

/** The ffmpeg binary that `ffmpegDecoder` would run (an absolute path, or the first match on PATH); null when absent. */
export function findFfmpeg(bin = 'ffmpeg', path = process.env.PATH ?? ''): string | null {
  const executable = (file: string): boolean => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (bin.includes('/')) return executable(bin) ? bin : null;
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, bin);
    if (executable(file)) return file;
  }
  return null;
}

export interface FfmpegOptions {
  /** ffmpeg binary (default `ffmpeg` on PATH). */
  path?: string;
  /** Kill ffmpeg after this long (default 120 s). */
  timeoutMs?: number;
}

/**
 * Fallback decoder using ffmpeg. The input goes through a temp file rather than stdin because MP4
 * files with the `moov` atom at the end cannot be read from a pipe.
 */
export function ffmpegDecoder(o: FfmpegOptions = {}): FallbackDecoder {
  const bin = o.path ?? 'ffmpeg';
  return async (bytes, _mime, { maxSeconds }) => {
    const dir = await mkdtemp(join(tmpdir(), 'ot-speech-'));
    const input = join(dir, 'input');
    try {
      await writeFile(input, bytes);
      const maxBytes = (maxSeconds + 1) * DECODE_RATE * 4;
      const out = await new Promise<Buffer>((resolve, reject) => {
        execFile(
          bin,
          [
            '-hide_banner',
            '-nostdin',
            '-loglevel',
            'error',
            '-protocol_whitelist',
            'file,pipe',
            '-i',
            input,
            '-vn',
            '-sn',
            '-dn',
            '-ac',
            '1',
            '-ar',
            String(DECODE_RATE),
            '-t',
            String(maxSeconds + 1),
            '-f',
            'f32le',
            'pipe:1',
          ],
          { encoding: 'buffer', maxBuffer: maxBytes + 1024 * 1024, timeout: o.timeoutMs ?? 120_000 },
          (err, stdout, stderr) => {
            if (err) {
              if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                reject(new UnsupportedAudioError(`audio format needs ffmpeg, which is not installed (${bin})`));
              } else {
                const rawDetail = Buffer.from(stderr).toString('utf8').trim().split('\n').slice(-2).join(' ');
                const detail = rawDetail
                  .replaceAll(input, '<input>')
                  .replaceAll(dir, '<tmp>')
                  .replace(/(?:\/private)?(?:\/tmp|\/var\/folders)[^\s:'"]*/g, '<tmp>');
                reject(new AudioDecodeError(`ffmpeg could not decode the audio${detail ? `: ${detail}` : ''}`));
              }
              return;
            }
            resolve(Buffer.from(stdout));
          },
        );
      });
      const n = out.byteLength >> 2;
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const v = out.readFloatLE(i * 4);
        samples[i] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0;
      }
      return samples;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
