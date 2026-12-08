import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AudioDecodeError, AudioTooLongError, UnsupportedAudioError } from './errors.js';
import { isOgg, OggDemuxer } from './ogg.js';
import { isOpusHead, isOpusTags, OpusStreamDecoder, opusHeadFromTrack, parseOpusHead } from './opus.js';
import { concatFloat, StreamResampler } from './resample.js';
import { decodeWav, isWav } from './wav.js';
import { isWebm, WebmDemuxer } from './webm.js';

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

/** Incremental decoder for one continuous upload (a meeting's chunks). Output: 16 kHz mono. */
export interface AudioStreamDecoder {
  readonly container: StreamContainer;
  /** Decode the next bytes of the stream. */
  push(bytes: Uint8Array): Float32Array;
  /** Drain buffered samples at the end of the stream. */
  finish(): Float32Array;
  close(): void;
}

/** An Ogg Opus stream (one logical Opus stream; others are ignored). */
class OggOpusStreamDecoder implements AudioStreamDecoder {
  readonly container = 'ogg' as const;
  private readonly demux = new OggDemuxer();
  private serial: number | null = null;
  private decoder: OpusStreamDecoder | null = null;
  private headersSeen = 0;
  /** Saw a non-Opus logical stream. */
  private foreign = false;

  push(bytes: Uint8Array): Float32Array {
    const out: Float32Array[] = [];
    for (const p of this.demux.push(bytes)) {
      if (this.serial === null) {
        if (!isOpusHead(p.data)) {
          // Another stream's header (all BOS pages come first); data before any Opus header means none.
          if (p.bos) {
            this.foreign = true;
            continue;
          }
          throw new UnsupportedAudioError(NOT_OPUS);
        }
        this.serial = p.serial;
        this.decoder = new OpusStreamDecoder(parseOpusHead(p.data), DECODE_RATE);
        this.headersSeen = 1;
        continue;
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

/** A WebM stream with an Opus audio track (MediaRecorder `audio/webm;codecs=opus`). */
class WebmOpusStreamDecoder implements AudioStreamDecoder {
  readonly container = 'webm' as const;
  private readonly demux = new WebmDemuxer();
  private decoder: OpusStreamDecoder | null = null;

  push(bytes: Uint8Array): Float32Array {
    const frames = this.demux.push(bytes);
    const track = this.demux.track;
    if (track && !this.decoder) {
      if (track.codecId !== 'A_OPUS') {
        throw new UnsupportedAudioError(`WebM codec ${track.codecId || 'unknown'} is not decoded natively (only Opus)`);
      }
      const head =
        track.codecPrivate && isOpusHead(track.codecPrivate)
          ? parseOpusHead(track.codecPrivate)
          : opusHeadFromTrack(track.channels, track.codecDelayNs);
      this.decoder = new OpusStreamDecoder(head, DECODE_RATE);
    }
    if (!frames.length) return new Float32Array(0);
    if (!this.decoder) throw new AudioDecodeError('WebM audio arrived before its track header');
    return concatFloat(frames.map((f) => this.decoder!.decode(f)));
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
    return concatFloat(parts);
  }

  finish(): Float32Array {
    const tail = this.resampler?.flush() ?? new Float32Array(0);
    this.resampler = null;
    return tail;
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

/** Decodes audio the native decoders cannot (AAC in MP4, MP3, FLAC, Vorbis, ...) to 16 kHz mono. */
export type FallbackDecoder = (bytes: Uint8Array, mime: string, o: { maxSeconds: number }) => Promise<Float32Array>;

export interface DecodeOptions {
  /** Decoder for formats without a native path; null disables the fallback. */
  fallback?: FallbackDecoder | null;
  /** Reject audio longer than this (default 30 min). */
  maxSeconds?: number;
}

export const DEFAULT_MAX_DECODE_SECONDS = 30 * 60;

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
  const container = detectContainer(bytes, mime);
  const fallback = async (why: string): Promise<Float32Array> => {
    if (!o.fallback) throw new UnsupportedAudioError(`${why}; install ffmpeg to decode it`);
    return o.fallback(bytes, baseMime(mime) || 'application/octet-stream', { maxSeconds });
  };
  let samples: Float32Array;
  if (container === 'wav' || container === 'ogg' || container === 'webm') {
    const d = createStreamDecoder(container);
    try {
      samples = concatFloat([d.push(bytes), d.finish()]);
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
  if (samples.length > maxSeconds * DECODE_RATE) {
    throw new AudioTooLongError(`audio is longer than ${Math.round(maxSeconds / 60)} min`);
  }
  return samples;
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
            '-i',
            input,
            '-vn',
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
                const detail = Buffer.from(stderr).toString('utf8').trim().split('\n').slice(-2).join(' ');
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
      for (let i = 0; i < n; i++) samples[i] = out.readFloatLE(i * 4);
      return samples;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
