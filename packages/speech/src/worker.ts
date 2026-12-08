/**
 * Isolated sherpa-onnx child process (IPC with `serialization: 'advanced'`). One child hosts the
 * Parakeet-TDT recogniser plus TEN-VAD instances (role `stt`); another hosts Kokoro (role `tts`),
 * so synthesis never queues behind transcription and any native SIGSEGV/SIGABRT only restarts the
 * speech worker instead of crashing `opentruffle-core`.
 *
 * Only `import type` from local modules: Node runs this file directly (strip-types) when the package
 * is used from source, and as `dist/worker.js` once built.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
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
  isDetected(): boolean;
  front(enableExternalBuffer?: boolean): { start: number; samples: Float32Array };
  pop(): void;
  flush(): void;
}
interface SherpaTts {
  numSpeakers: number;
  sampleRate: number;
  generate(req: { text: string; sid: number; speed: number; enableExternalBuffer?: boolean }): SherpaWave | null;
}
interface SherpaModule {
  OfflineRecognizer: new (c: SherpaOfflineRecognizerConfig) => SherpaOfflineRecognizer;
  Vad: new (c: SherpaVadConfig, bufferSizeInSeconds: number) => SherpaVad;
  OfflineTts: new (c: SherpaTtsConfig) => SherpaTts;
}

if (typeof process.send !== 'function') {
  throw new Error('speech worker must run as an IPC child process');
}

const sendResponse = process.send.bind(process);

// Never stay alive as an orphan if the parent process disappears.
process.on('disconnect', () => {
  process.exit(0);
});

let sherpa: SherpaModule | null = null;
const loadSherpa = (): SherpaModule => {
  sherpa ??= createRequire(import.meta.url)('sherpa-onnx-node') as SherpaModule;
  return sherpa;
};

let recognizer: SherpaOfflineRecognizer | null = null;
let tts: SherpaTts | null = null;
let ttsLexicon: Set<string> | null = null;
let ttsHasRuleFsts = false;
const vads = new Map<number, SherpaVad>();
const verifiedVadModels = new Set<string>();

/** VAD ring buffer: comfortably above maxSpeechDuration so long segments are never truncated. */
const VAD_BUFFER_SECONDS = 120;

/** Minimum sample count to transcribe at 16 kHz (10 ms); shorter clips return empty instead of aborting ONNX. */
const MIN_STT_SAMPLES_16K = 160;
/** Minimum Kaldi fbank window at 16 kHz (25 ms); clips between 10 ms and 25 ms are zero-padded to this length. */
const MIN_STT_WINDOW_16K = 400;

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'] as const;

/** Replace NaN/±Infinity with 0 and clamp into [-1, 1] before crossing into native C++. */
function sanitizeSamples(samples: Float32Array): Float32Array {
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

/** Load every lexicon entry from Kokoro's comma-separated lexicon files into a lookup set. */
function loadKokoroLexicon(lexiconSpec: string | undefined): Set<string> | null {
  if (!lexiconSpec) return null;
  const words = new Set<string>();
  for (const rawPath of lexiconSpec.split(',')) {
    const file = rawPath.trim();
    if (!file) continue;
    try {
      const content = readFileSync(file, 'utf8');
      let i = 0;
      const len = content.length;
      while (i < len) {
        let nl = content.indexOf('\n', i);
        if (nl < 0) nl = len;
        let end = i;
        while (end < nl) {
          const code = content.charCodeAt(end);
          if (code === 32 || code === 9 || code === 13) break;
          end++;
        }
        if (end > i) words.add(content.slice(i, end).toLowerCase());
        i = nl + 1;
      }
    } catch {
      // Missing/unreadable optional lexicon file: continue with any remaining files.
    }
  }
  return words.size > 0 ? words : null;
}

/** Resolve a Latin word to one or more in-lexicon words (handling accents, camelCase, possessives, compounds). */
function resolveLatinWord(raw: string, lex: Set<string>, depth = 0): string[] | null {
  const w = raw.replace(/\u2019/g, "'").replace(/^'+|'+$/g, '');
  if (!w) return null;
  const lower = w.toLowerCase();
  if (lex.has(lower)) return [w];

  // Try diacritic-stripped ASCII form (e.g. café -> cafe, résumé -> resume).
  const ascii = w.normalize('NFD').replace(/\p{M}/gu, '');
  if (ascii !== w && lex.has(ascii.toLowerCase())) return [ascii];

  if (depth >= 2) return null;

  // Possessive fallback (e.g. OpenTruffle's -> Open Truffle).
  if (lower.endsWith("'s") && w.length > 2) {
    const base = resolveLatinWord(w.slice(0, -2), lex, depth + 1);
    if (base && base.length > 0) {
      const last = base[base.length - 1]!;
      if (lex.has(`${last.toLowerCase()}'s`)) {
        return [...base.slice(0, -1), `${last}'s`];
      }
      return base;
    }
  }

  // CamelCase split (e.g. OpenTruffle -> Open Truffle).
  const camel = w.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
  if (camel.length > 1) {
    const resolved: string[] = [];
    for (const part of camel) {
      const sub = resolveLatinWord(part, lex, depth + 1);
      if (sub) resolved.push(...sub);
    }
    if (resolved.length > 0) return resolved;
  }

  // Two-part compound split for lowercase unknown words (e.g. opentruffle -> open truffle).
  const candidate = ascii.toLowerCase();
  if (/^[a-z]{4,40}$/.test(candidate)) {
    let bestSplit = -1;
    let bestScore = -1;
    for (let split = 2; split <= candidate.length - 2; split++) {
      const left = candidate.slice(0, split);
      const right = candidate.slice(split);
      if (lex.has(left) && lex.has(right)) {
        const score = Math.min(left.length, right.length);
        if (score > bestScore) {
          bestScore = score;
          bestSplit = split;
        }
      }
    }
    if (bestSplit > 0) {
      return [candidate.slice(0, bestSplit), candidate.slice(bestSplit)];
    }
  }

  return null;
}

/**
 * Sanitize text for Kokoro TTS so all-OOV/emoji/symbol chunks never reach `OfflineTts::Generate`
 * and trigger a null-pointer SIGSEGV in sherpa-onnx. Returns `null` when nothing speakable remains.
 */
function sanitizeKokoroText(text: string, lex: Set<string> | null, hasRuleFsts: boolean): string | null {
  // Strip control characters, emojis/pictographs, variation selectors, ZWJ, and regional flags.
  const stripped = text.replace(/\p{Cc}|\u200D|\uFE0E|\uFE0F|[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/gu, ' ');

  if (!lex || lex.size === 0) {
    const cleaned = stripped.replace(/\s+/g, ' ').trim();
    return cleaned && /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : null;
  }

  const tokenRe =
    /(\p{Script=Han}+)|(\d+)|([\p{L}]+(?:['\u2019][\p{L}]+)*)|([.,!?;:()\u2014\u2026"\u201C\u201D\u3002\uFF01\uFF1F\uFF0C\u3001\uFF1B\uFF1A]+)/gu;
  const parts: string[] = [];
  let inVocab = 0;

  for (const m of stripped.matchAll(tokenRe)) {
    const han = m[1];
    const digits = m[2];
    const word = m[3];
    const punct = m[4];

    if (han) {
      let kept = '';
      let idx = 0;
      while (idx < han.length) {
        let matched = '';
        const maxLen = Math.min(4, han.length - idx);
        for (let l = maxLen; l >= 1; l--) {
          const slice = han.slice(idx, idx + l);
          if (lex.has(slice)) {
            matched = slice;
            break;
          }
        }
        if (matched) {
          kept += matched;
          inVocab++;
          idx += matched.length;
        } else {
          idx++;
        }
      }
      if (kept) parts.push(kept);
    } else if (digits) {
      if (hasRuleFsts || lex.has(digits)) {
        parts.push(digits);
        inVocab++;
      } else {
        const spoken: string[] = [];
        for (const ch of digits) {
          const dw = DIGIT_WORDS[ch.charCodeAt(0) - 48];
          if (dw && lex.has(dw)) spoken.push(dw);
        }
        if (spoken.length) {
          parts.push(spoken.join(' '));
          inVocab += spoken.length;
        }
      }
    } else if (word) {
      const resolved = resolveLatinWord(word, lex);
      if (resolved && resolved.length > 0) {
        parts.push(resolved.join(' '));
        inVocab += resolved.length;
      }
    } else if (punct) {
      if (parts.length > 0) {
        parts[parts.length - 1] = `${parts[parts.length - 1]}${punct}`;
      }
    }
  }

  if (inVocab === 0) return null;
  const out = parts.join(' ').replace(/\s+/g, ' ').trim();
  return out || null;
}

/** Synthesize a short harmonic speech-like probe to verify TEN-VAD actually loaded (not a silent nullptr). */
function vadProbeSignal(): Float32Array {
  const samples = new Float32Array(8000);
  for (let i = 0; i < samples.length; i++) {
    const t = i / 16_000;
    samples[i] =
      0.25 *
      (Math.sin(2 * Math.PI * 140 * t) +
        0.7 * Math.sin(2 * Math.PI * 420 * t) +
        0.5 * Math.sin(2 * Math.PI * 1100 * t) +
        0.3 * Math.sin(2 * Math.PI * 2400 * t));
  }
  return samples;
}

function vadInitError(message: string): Error {
  const e = new Error(message);
  e.name = 'VadInitError';
  return e;
}

function verifyTenVad(s: SherpaModule, config: SherpaVadConfig): void {
  const thr = config.tenVad.threshold;
  if (!Number.isFinite(thr) || thr <= 0.01 || thr >= 1) {
    throw vadInitError(`invalid TEN-VAD threshold ${thr} (expected 0.01 < threshold < 1)`);
  }
  const model = config.tenVad.model;
  if (verifiedVadModels.has(model)) return;
  const probeCfg: SherpaVadConfig = {
    ...config,
    tenVad: {
      ...config.tenVad,
      threshold: 0.02,
      minSpeechDuration: 0.01,
      minSilenceDuration: 0.05,
      maxSpeechDuration: 5,
    },
  };
  const probe = new s.Vad(probeCfg, 10);
  probe.acceptWaveform(vadProbeSignal());
  const detected = probe.isDetected();
  probe.flush();
  const hasSeg = !probe.isEmpty();
  if (!detected && !hasSeg) {
    throw vadInitError(`TEN-VAD model failed to initialize (${model})`);
  }
  verifiedVadModels.add(model);
}

function drainVad(vad: SherpaVad): RawVadSegment[] {
  const out: RawVadSegment[] = [];
  while (!vad.isEmpty()) {
    // A JS-owned copy (no external buffer), so it survives pop() and serializes cleanly over IPC.
    const seg = vad.front(false);
    out.push({ start: Number(seg.start), samples: seg.samples });
    vad.pop();
  }
  return out;
}

function handle(req: WorkerRequest): unknown {
  switch (req.op) {
    case 'init': {
      const s = loadSherpa();
      if (req.init.role === 'stt') {
        recognizer = req.init.stt ? new s.OfflineRecognizer(req.init.stt) : null;
      } else {
        tts = new s.OfflineTts(req.init.tts);
        ttsLexicon = loadKokoroLexicon(req.init.tts.model.kokoro.lexicon);
        ttsHasRuleFsts = Boolean(req.init.tts.ruleFsts);
      }
      return { ok: true };
    }
    case 'transcribe': {
      if (!recognizer) throw new Error('recogniser not initialised');
      const sr = Number.isFinite(req.sampleRate) && req.sampleRate > 0 ? req.sampleRate : 16_000;
      const clean = sanitizeSamples(req.samples);
      const minSamples = Math.max(MIN_STT_SAMPLES_16K, Math.ceil(sr * 0.01));
      if (clean.length < minSamples) {
        const empty: RawSttResult = { text: '', tokens: [], timestamps: [], durations: [], lang: '' };
        return empty;
      }
      const minWindow = Math.max(MIN_STT_WINDOW_16K, Math.ceil(sr * 0.025));
      let samples = clean;
      if (clean.length < minWindow) {
        samples = new Float32Array(minWindow);
        samples.set(clean);
      }
      const stream = recognizer.createStream();
      stream.acceptWaveform({ samples, sampleRate: sr });
      recognizer.decode(stream);
      const r = recognizer.getResult(stream);
      const result: RawSttResult = {
        text: r.text ?? '',
        tokens: r.tokens ?? [],
        timestamps: r.timestamps ?? [],
        durations: r.durations ?? [],
        lang: r.lang ?? '',
      };
      return result;
    }
    case 'vad.create': {
      const s = loadSherpa();
      verifyTenVad(s, req.config);
      vads.set(req.vad, new s.Vad(req.config, VAD_BUFFER_SECONDS));
      return { ok: true };
    }
    case 'vad.accept':
    case 'vad.flush': {
      const vad = vads.get(req.vad);
      if (!vad) throw new Error(`unknown vad ${req.vad}`);
      if (req.op === 'vad.accept') vad.acceptWaveform(sanitizeSamples(req.samples));
      else vad.flush();
      return drainVad(vad);
    }
    case 'vad.free': {
      vads.delete(req.vad);
      return { ok: true };
    }
    case 'tts': {
      if (!tts) throw new Error('tts not initialised');
      const sanitized = sanitizeKokoroText(req.text, ttsLexicon, ttsHasRuleFsts);
      if (!sanitized) {
        const silent: RawTtsAudio = { samples: new Float32Array(0), sampleRate: tts.sampleRate };
        return silent;
      }
      const audio = tts.generate({ text: sanitized, sid: req.sid, speed: req.speed, enableExternalBuffer: false });
      if (!audio?.samples) {
        const silent: RawTtsAudio = { samples: new Float32Array(0), sampleRate: tts.sampleRate };
        return silent;
      }
      const result: RawTtsAudio = { samples: sanitizeSamples(audio.samples), sampleRate: audio.sampleRate };
      return result;
    }
    case 'tts.info': {
      if (!tts) throw new Error('tts not initialised');
      return { numSpeakers: tts.numSpeakers, sampleRate: tts.sampleRate };
    }
  }
}

process.on('message', (req: WorkerRequest) => {
  let msg: WorkerResponse;
  try {
    const result = handle(req);
    msg = { id: req.id, ok: true, result };
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    msg = { id: req.id, ok: false, error: { name: e.name, message: e.message } };
  }
  try {
    sendResponse(msg);
  } catch {
    // Parent disconnected before we could reply; exit cleanly.
    process.exit(0);
  }
});
