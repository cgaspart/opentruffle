import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync } from 'node:fs';
import { NonRetryableError } from '@opentruffle/kernel';

/**
 * Video analysis for captions ("find a video from a vague description"): a few evenly spaced
 * keyframes (JPEG, for the vision model and the poster thumbnail) and the audio track (16 kHz mono
 * WAV, for speech-to-text). The default analyser runs ffmpeg/ffprobe from PATH; tests inject a
 * fake `VideoAnalyzer` or a fake process runner.
 */

export interface VideoAnalysis {
  /** Keyframes in playback order (JPEG). */
  frames: Buffer[];
  /** The audio track as 16 kHz mono WAV, or null when there is none. */
  audio: Buffer | null;
  durationMs: number | null;
}

export interface VideoAnalyzeOptions {
  /** Keyframes to extract (evenly spaced). */
  frames: number;
  /** Audio kept at most (seconds from the start). */
  maxAudioSeconds: number;
  /** Longest side of a keyframe in pixels. */
  frameSize?: number;
  signal?: AbortSignal;
}

export interface VideoAnalyzer {
  analyze(path: string, o: VideoAnalyzeOptions): Promise<VideoAnalysis>;
}

export interface ProcessResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  /** True when stdout exceeded `maxBytes` and the child was killed. */
  truncated?: boolean;
}

/** Allowed container demuxers (explicitly excludes hls, concat, sdp, dash, network/crypto protocols). */
export const ALLOWED_VIDEO_FORMATS = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,ogg,avi';

const MP4_BOX_TYPES = new Set(['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip', 'pnot']);

/** Identify an allowed video container from its leading magic bytes, or null if disallowed/unrecognized. */
export function detectVideoFormat(head: Buffer): string | null {
  if (head.length >= 8 && MP4_BOX_TYPES.has(head.subarray(4, 8).toString('latin1'))) {
    return 'mov,mp4,m4a,3gp,3g2,mj2';
  }
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return 'matroska,webm';
  }
  if (head.length >= 4 && head.subarray(0, 4).toString('latin1') === 'OggS') {
    return 'ogg';
  }
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'AVI '
  ) {
    return 'avi';
  }
  return null;
}

function readMagicHead(path: string): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(16);
    const n = readSync(fd, buf, 0, 16, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Runs a command and collects its output (at most `maxBytes` of stdout). */
export type ProcessRun = (
  cmd: string,
  args: readonly string[],
  o: { signal?: AbortSignal; maxBytes: number; timeoutMs: number },
) => Promise<ProcessResult>;

/** `child_process.spawn` without a shell; ENOENT surfaces as an error with `code: 'ENOENT'`. */
export const spawnRun: ProcessRun = (cmd, args, o) =>
  new Promise((resolve, reject) => {
    if (o.signal?.aborted) {
      reject(o.signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      return;
    }
    const child = spawn(cmd, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let truncated = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      o.signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already exited
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
      }, 2_000);
      killTimer.unref?.();
    };
    o.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }, o.timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (d: Buffer) => {
      if (truncated) return;
      if (size + d.length > o.maxBytes) {
        truncated = true;
        out.push(d.subarray(0, o.maxBytes - size));
        size = o.maxBytes;
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
        return;
      }
      out.push(d);
      size += d.length;
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 8000) stderr += d.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (o.signal?.aborted) {
        reject(o.signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        return;
      }
      resolve({
        code: truncated ? 1 : (code ?? 1),
        stdout: Buffer.concat(out),
        stderr,
        ...(truncated ? { truncated: true } : {}),
      });
    });
  });

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** 16 kHz × 2 bytes mono: about 32 KB a second, plus the header. */
const WAV_BYTES_PER_SECOND = 32_000;
const WAV_HEADER = 44;

/** Seconds from ffprobe's `format=duration` output, or from ffmpeg's "Duration: 00:01:02.50". */
export function parseDuration(text: string): number | null {
  const plain = /^\s*(\d+(?:\.\d+)?)\s*$/m.exec(text);
  if (plain) return Number(plain[1]);
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(text);
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** Evenly spaced timestamps inside a clip (never the very first or last instant). */
export function frameTimes(durationS: number | null, count: number): number[] {
  if (count <= 0) return [];
  if (!durationS || !Number.isFinite(durationS) || durationS <= 0) return [0];
  return Array.from({ length: count }, (_, i) => Math.round(((i + 0.5) / count) * durationS * 1000) / 1000);
}

export function ffmpegVideoAnalyzer(o: { ffmpeg?: string; ffprobe?: string; run?: ProcessRun } = {}): VideoAnalyzer {
  const ffmpeg = o.ffmpeg ?? 'ffmpeg';
  const ffprobe = o.ffprobe ?? 'ffprobe';
  const run = o.run ?? spawnRun;
  const missing = (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

  async function duration(path: string, formatWhitelist: string, signal?: AbortSignal): Promise<number | null> {
    try {
      const r = await run(
        ffprobe,
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-format_whitelist',
          formatWhitelist,
          '-show_entries',
          'format=duration',
          '-of',
          'default=noprint_wrappers=1:nokey=1',
          path,
        ],
        { ...(signal ? { signal } : {}), maxBytes: 4096, timeoutMs: 30_000 },
      );
      if (r.code === 0 && !r.truncated) return parseDuration(r.stdout.toString('utf8'));
    } catch (err) {
      if (!missing(err)) throw err;
    }
    // No ffprobe: ffmpeg prints the duration while complaining about the missing output.
    try {
      const r = await run(
        ffmpeg,
        [
          '-nostdin',
          '-hide_banner',
          '-protocol_whitelist',
          'file,pipe',
          '-format_whitelist',
          formatWhitelist,
          '-threads',
          '2',
          '-i',
          path,
        ],
        {
          ...(signal ? { signal } : {}),
          maxBytes: 4096,
          timeoutMs: 30_000,
        },
      );
      return parseDuration(r.stderr);
    } catch (err) {
      if (missing(err)) throw new NonRetryableError('ffmpeg not found: install ffmpeg to caption videos');
      throw err;
    }
  }

  return {
    async analyze(path, a) {
      if (!path || path.includes('\0') || path.startsWith('-') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)) {
        throw new NonRetryableError('invalid video file path');
      }
      let formatWhitelist = ALLOWED_VIDEO_FORMATS;
      if (existsSync(path)) {
        const detected = detectVideoFormat(readMagicHead(path));
        if (!detected) {
          throw new NonRetryableError('unsupported or invalid video container');
        }
        formatWhitelist = detected;
      } else if (!o.run) {
        throw new NonRetryableError(`video file not found: ${path}`);
      }
      const signal = a.signal;
      const secs = await duration(path, formatWhitelist, signal);
      const size = Math.max(64, Math.min(a.frameSize ?? 768, 2048));
      const frames: Buffer[] = [];
      for (const t of frameTimes(secs, a.frames)) {
        if (signal?.aborted) break;
        try {
          const r = await run(
            ffmpeg,
            [
              '-nostdin',
              '-v',
              'error',
              '-protocol_whitelist',
              'file,pipe',
              '-format_whitelist',
              formatWhitelist,
              '-threads',
              '2',
              '-ss',
              String(t),
              '-i',
              path,
              '-frames:v',
              '1',
              '-vf',
              `scale='min(${size},iw)':'min(${size},ih)':force_original_aspect_ratio=decrease`,
              '-f',
              'image2',
              '-c:v',
              'mjpeg',
              '-q:v',
              '4',
              'pipe:1',
            ],
            { ...(signal ? { signal } : {}), maxBytes: MAX_FRAME_BYTES, timeoutMs: 60_000 },
          );
          if (r.code === 0 && !r.truncated && r.stdout.length > 0) frames.push(r.stdout);
        } catch (err) {
          if (missing(err)) throw new NonRetryableError('ffmpeg not found: install ffmpeg to caption videos');
          throw err;
        }
      }
      let audio: Buffer | null = null;
      if (!signal?.aborted && a.maxAudioSeconds > 0) {
        const r = await run(
          ffmpeg,
          [
            '-nostdin',
            '-v',
            'error',
            '-protocol_whitelist',
            'file,pipe',
            '-format_whitelist',
            formatWhitelist,
            '-threads',
            '2',
            '-i',
            path,
            '-vn',
            '-ac',
            '1',
            '-ar',
            '16000',
            '-t',
            String(a.maxAudioSeconds),
            '-f',
            'wav',
            'pipe:1',
          ],
          {
            ...(signal ? { signal } : {}),
            maxBytes: WAV_HEADER + (a.maxAudioSeconds + 1) * WAV_BYTES_PER_SECOND,
            timeoutMs: 300_000,
          },
        );
        // No audio stream: ffmpeg fails ("does not contain any stream") or writes a bare header.
        if (r.code === 0 && !r.truncated && r.stdout.length > WAV_HEADER + WAV_BYTES_PER_SECOND / 4) audio = r.stdout;
      }
      return { frames, audio, durationMs: secs === null ? null : Math.round(secs * 1000) };
    },
  };
}
