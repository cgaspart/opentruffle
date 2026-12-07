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

/** Preferred container: Opus in WebM (Chromium, Firefox), then MP4/AAC (Safari). */
export function pickRecorderMime(isTypeSupported: (t: string) => boolean): string {
  for (const t of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']) {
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
  /** Milliseconds since start. */
  elapsed(): number;
  stop(): Promise<Blob>;
  cancel(): void;
}

export interface RecordOptions {
  deviceId?: string | null;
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

export async function startRecording(o: RecordOptions = {}): Promise<Recording> {
  if (!micSupported()) throw new MicError('unsupported', 'Voice input is not available in this browser.');
  const gum = o.getUserMedia ?? ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
  let stream: MediaStream;
  try {
    stream = await gum({
      audio: {
        ...(o.deviceId ? { deviceId: { exact: o.deviceId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        channelCount: 1,
      },
    });
  } catch (e) {
    const name = (e as DOMException)?.name;
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      throw new MicError('denied', 'Microphone access is blocked. Allow it in your browser settings to dictate.');
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      throw new MicError('no_device', 'No microphone was found.');
    }
    throw new MicError('failed', 'The microphone could not be started.');
  }

  const mime = pickRecorderMime((t) => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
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

  const started = performance.now();
  recorder.start(o.timeslice ?? 250);

  const teardown = () => {
    cancelAnimationFrame(raf);
    for (const tr of stream.getTracks()) tr.stop();
    void ctx?.close().catch(() => {});
  };

  return {
    levels: () => history.slice(),
    elapsed: () => performance.now() - started,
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
      if (recorder.state !== 'inactive') recorder.stop();
      teardown();
    },
  };
}
