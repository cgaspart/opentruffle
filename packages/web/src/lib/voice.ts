/**
 * Microphone capture for dictation (§1.2 C7): MediaRecorder for the audio sent to
 * `/api/speech/transcribe`, and an AnalyserNode for the live waveform.
 */

export class MicError extends Error {
  readonly reason: 'unsupported' | 'denied' | 'no_device' | 'failed';
  constructor(reason: MicError['reason'], message: string) {
    super(message);
    this.name = 'MicError';
    this.reason = reason;
  }
}

/** Dictation containers: Opus in WebM (Chromium, Firefox), then MP4/AAC (Safari). */
export const DICTATION_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'] as const;

/** Preferred container among `candidates` (dictation's list by default); '' when none is supported. */
export function pickRecorderMime(
  isTypeSupported: (t: string) => boolean,
  candidates: readonly string[] = DICTATION_MIMES,
): string {
  for (const t of candidates) {
    try {
      if (isTypeSupported(t)) return t;
    } catch {
      // some engines throw for unknown types
    }
  }
  return '';
}

export interface Recording {
  /** Normalised 0..1 amplitude buckets for the waveform (most recent last). */
  levels(): number[];
  /** Milliseconds recorded (paused time excluded). */
  elapsed(): number;
  /** Pause the same recorder session (one container across pause/resume). Flushes pending audio. */
  pause(): void;
  resume(): void;
  readonly paused: boolean;
  stop(): Promise<Blob>;
  cancel(): void;
}

/** An already acquired audio source (meeting notes mix tab audio and the mic). */
export interface AudioSource {
  stream: MediaStream;
  /** Stops the underlying capture (tracks, mixing context). */
  release(): void;
}

export interface RecordOptions {
  deviceId?: string | null;
  /** Record this source instead of opening the microphone. Released when the recording ends. */
  source?: AudioSource;
  /** Containers to try, in order (see `pickRecorderMime`). */
  mimeCandidates?: readonly string[];
  buckets?: number;
  getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>;
  /** Long recordings (meeting notes): receive each timeslice as it is produced. */
  onChunk?: (chunk: Blob) => void;
  timeslice?: number;
}

export function micSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia &&
    typeof window !== 'undefined' &&
    typeof window.MediaRecorder === 'function'
  );
}

function micErrorFrom(e: unknown): MicError {
  const name = (e as DOMException)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new MicError('denied', 'Microphone access is blocked. Allow it in your browser settings to dictate.');
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return new MicError('no_device', 'No microphone was found.');
  }
  return new MicError('failed', 'The microphone could not be started.');
}

/** Open the microphone (echo-cancelled mono). */
export async function openMic(
  o: { deviceId?: string | null; getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream> } = {},
): Promise<AudioSource> {
  if (!micSupported()) throw new MicError('unsupported', 'Voice input is not available in this browser.');
  const gum = o.getUserMedia ?? ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
  try {
    const stream = await gum({
      audio: {
        ...(o.deviceId ? { deviceId: { exact: o.deviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        channelCount: 1,
      },
    });
    return { stream, release: () => stopTracks(stream) };
  } catch (e) {
    throw micErrorFrom(e);
  }
}

export function stopTracks(stream: MediaStream): void {
  for (const tr of stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      // already stopped
    }
  }
}

export async function startRecording(o: RecordOptions = {}): Promise<Recording> {
  if (!micSupported()) {
    o.source?.release();
    throw new MicError('unsupported', 'Voice input is not available in this browser.');
  }
  const source =
    o.source ??
    (await openMic({ deviceId: o.deviceId ?? null, ...(o.getUserMedia ? { getUserMedia: o.getUserMedia } : {}) }));
  const { stream } = source;

  const mime = pickRecorderMime((t) => MediaRecorder.isTypeSupported(t), o.mimeCandidates ?? DICTATION_MIMES);
  if (o.mimeCandidates && !mime) {
    source.release();
    throw new MicError('unsupported', 'This browser cannot record audio in a format the box accepts here.');
  }
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  } catch {
    source.release();
    throw new MicError('unsupported', 'This browser cannot record audio.');
  }
  const chunks: Blob[] = [];
  recorder.ondataavailable = (ev) => {
    if (ev.data.size === 0) return;
    if (o.onChunk) o.onChunk(ev.data);
    else chunks.push(ev.data);
  };

  const buckets = o.buckets ?? 48;
  const history: number[] = new Array(buckets).fill(0);
  let ctx: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let raf = 0;
  let tornDown = false;
  const teardown = () => {
    if (tornDown) return;
    tornDown = true;
    cancelAnimationFrame(raf);
    source.release();
    void ctx?.close().catch(() => {});
  };

  try {
    const AC =
      window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    ctx = new AC();
    void ctx.resume?.();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    let last = 0;
    const tick = (t: number) => {
      raf = requestAnimationFrame(tick);
      if (t - last < 50 || !analyser) return;
      last = t;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += ((v - 128) / 128) ** 2;
      const rms = Math.sqrt(sum / buf.length);
      history.push(Math.min(1, rms * 4));
      history.shift();
    };
    raf = requestAnimationFrame(tick);
  } catch {
    // the waveform is decorative; recording continues without it
  }

  try {
    recorder.start(o.timeslice ?? 250);
  } catch {
    teardown();
    throw new MicError('failed', 'Recording could not start.');
  }

  let recordedMs = 0;
  let segmentStart: number | null = performance.now();
  const elapsed = () => recordedMs + (segmentStart === null ? 0 : performance.now() - segmentStart);

  return {
    levels: () => history.slice(),
    elapsed,
    get paused() {
      return segmentStart === null;
    },
    pause: () => {
      if (segmentStart === null || recorder.state !== 'recording') return;
      recordedMs = elapsed();
      segmentStart = null;
      try {
        recorder.requestData();
      } catch {
        // nothing buffered
      }
      recorder.pause();
    },
    resume: () => {
      if (segmentStart !== null || recorder.state !== 'paused') return;
      segmentStart = performance.now();
      recorder.resume();
    },
    stop: () =>
      new Promise<Blob>((resolve, reject) => {
        if (recorder.state === 'inactive') {
          teardown();
          resolve(new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' }));
          return;
        }
        recorder.onstop = () => {
          teardown();
          resolve(new Blob(chunks, { type: recorder.mimeType || mime || 'audio/webm' }));
        };
        recorder.onerror = () => {
          teardown();
          reject(new MicError('failed', 'Recording failed.'));
        };
        recorder.stop();
      }),
    cancel: () => {
      recorder.onstop = null;
      recorder.ondataavailable = null;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // already stopping
        }
      }
      teardown();
    },
  };
}
