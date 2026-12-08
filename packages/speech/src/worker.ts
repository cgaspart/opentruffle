/**
 * sherpa-onnx worker thread (§2.4: speech runs in-process, in worker threads). One worker hosts the
 * Parakeet-TDT recogniser plus the TEN-VAD instances (role `stt`); another hosts Kokoro (role `tts`),
 * so synthesis never queues behind transcription.
 *
 * Only `import type` from local modules: Node runs this file directly (strip-types) when the package
 * is used from source, and as `dist/worker.js` once built.
 */
import { createRequire } from 'node:module';
import { parentPort } from 'node:worker_threads';
import type { SherpaOfflineRecognizerConfig, SherpaTtsConfig, SherpaVadConfig } from './models.js';
import type { RawSttResult, RawTtsAudio, RawVadSegment, WorkerRequest, WorkerResponse } from './protocol.js';

interface SherpaWave {
  samples: Float32Array;
  sampleRate: number;
}
interface SherpaOfflineStream {
  acceptWaveform(w: SherpaWave): void;
}
interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decode(s: SherpaOfflineStream): void;
  getResult(s: SherpaOfflineStream): Partial<RawSttResult>;
}
interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  front(enableExternalBuffer?: boolean): { start: number; samples: Float32Array };
  pop(): void;
  flush(): void;
}
interface SherpaTts {
  numSpeakers: number;
  sampleRate: number;
  generate(req: { text: string; sid: number; speed: number; enableExternalBuffer?: boolean }): SherpaWave;
}
interface SherpaModule {
  OfflineRecognizer: new (c: SherpaOfflineRecognizerConfig) => SherpaOfflineRecognizer;
  Vad: new (c: SherpaVadConfig, bufferSizeInSeconds: number) => SherpaVad;
  OfflineTts: new (c: SherpaTtsConfig) => SherpaTts;
}

const port = parentPort;
if (!port) throw new Error('speech worker must run in a worker thread');

let sherpa: SherpaModule | null = null;
const loadSherpa = (): SherpaModule => {
  sherpa ??= createRequire(import.meta.url)('sherpa-onnx-node') as SherpaModule;
  return sherpa;
};

let recognizer: SherpaOfflineRecognizer | null = null;
let tts: SherpaTts | null = null;
const vads = new Map<number, SherpaVad>();

/** VAD ring buffer: comfortably above maxSpeechDuration so long segments are never truncated. */
const VAD_BUFFER_SECONDS = 120;

function drainVad(vad: SherpaVad): RawVadSegment[] {
  const out: RawVadSegment[] = [];
  while (!vad.isEmpty()) {
    // A JS-owned copy (no external buffer), so it survives pop() and can be transferred.
    const seg = vad.front(false);
    out.push({ start: Number(seg.start), samples: seg.samples });
    vad.pop();
  }
  return out;
}

function handle(req: WorkerRequest): { result: unknown; transfer: ArrayBuffer[] } {
  switch (req.op) {
    case 'init': {
      const s = loadSherpa();
      if (req.init.role === 'stt') recognizer = req.init.stt ? new s.OfflineRecognizer(req.init.stt) : null;
      else tts = new s.OfflineTts(req.init.tts);
      return { result: { ok: true }, transfer: [] };
    }
    case 'transcribe': {
      if (!recognizer) throw new Error('recogniser not initialised');
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples: req.samples, sampleRate: req.sampleRate });
      recognizer.decode(stream);
      const r = recognizer.getResult(stream);
      const result: RawSttResult = {
        text: r.text ?? '',
        tokens: r.tokens ?? [],
        timestamps: r.timestamps ?? [],
        durations: r.durations ?? [],
        lang: r.lang ?? '',
      };
      return { result, transfer: [] };
    }
    case 'vad.create': {
      const s = loadSherpa();
      vads.set(req.vad, new s.Vad(req.config, VAD_BUFFER_SECONDS));
      return { result: { ok: true }, transfer: [] };
    }
    case 'vad.accept':
    case 'vad.flush': {
      const vad = vads.get(req.vad);
      if (!vad) throw new Error(`unknown vad ${req.vad}`);
      if (req.op === 'vad.accept') vad.acceptWaveform(req.samples);
      else vad.flush();
      const segs = drainVad(vad);
      return { result: segs, transfer: segs.map((s) => s.samples.buffer as ArrayBuffer) };
    }
    case 'vad.free': {
      vads.delete(req.vad);
      return { result: { ok: true }, transfer: [] };
    }
    case 'tts': {
      if (!tts) throw new Error('tts not initialised');
      const audio = tts.generate({ text: req.text, sid: req.sid, speed: req.speed, enableExternalBuffer: false });
      const result: RawTtsAudio = { samples: audio.samples, sampleRate: audio.sampleRate };
      return { result, transfer: [audio.samples.buffer as ArrayBuffer] };
    }
    case 'tts.info': {
      if (!tts) throw new Error('tts not initialised');
      return { result: { numSpeakers: tts.numSpeakers, sampleRate: tts.sampleRate }, transfer: [] };
    }
  }
}

port.on('message', (req: WorkerRequest) => {
  let msg: WorkerResponse;
  let transfer: ArrayBuffer[] = [];
  try {
    const out = handle(req);
    msg = { id: req.id, ok: true, result: out.result };
    transfer = out.transfer;
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    msg = { id: req.id, ok: false, error: { name: e.name, message: e.message } };
  }
  try {
    port.postMessage(msg, transfer);
  } catch {
    // A buffer that cannot be transferred (e.g. external memory): fall back to a structured clone.
    port.postMessage(msg);
  }
});
