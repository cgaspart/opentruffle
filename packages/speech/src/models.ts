import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

// ---------------------------------------------------------------------------
// Speech model layout and sherpa-onnx configuration (§2.3, §2.4 Speech, §2.5).
//
// `models/` (the SpeechDeps.modelsDir) holds, as written by the inference model registry:
//   speech/parakeet-tdt-0.6b-v3-int8/{encoder,decoder,joiner}.int8.onnx, tokens.txt
//   speech/ten-vad.onnx
//   speech/kokoro-multi-lang-v1_0/{model.onnx, voices.bin, tokens.txt, lexicon-*.txt, espeak-ng-data/, dict/, *.fst}
// The upstream archive directory names (`sherpa-onnx-nemo-parakeet-…`) are accepted too, so a
// hand-extracted release works in development.
// ---------------------------------------------------------------------------

/** All speech audio is processed as 16 kHz mono float32 in [-1, 1]. */
export const SPEECH_SAMPLE_RATE = 16_000;

export const SPEECH_MODEL_FILES = {
  dir: 'speech',
  stt: {
    dirs: ['parakeet-tdt-0.6b-v3-int8', 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8'],
    encoder: 'encoder.int8.onnx',
    decoder: 'decoder.int8.onnx',
    joiner: 'joiner.int8.onnx',
    tokens: 'tokens.txt',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2',
  },
  vad: {
    file: 'ten-vad.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/ten-vad.onnx',
  },
  tts: {
    dirs: ['kokoro-multi-lang-v1_0'],
    model: 'model.onnx',
    voices: 'voices.bin',
    tokens: 'tokens.txt',
    dict: 'dict',
    /** Optional `{ "<voice name>": <sid> }` override of KOKORO_VOICES. */
    voiceMap: 'voices.json',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_0.tar.bz2',
  },
} as const;

/** Engine settings from §2.4. */
export const SPEECH_DEFAULTS = {
  sttThreads: 4,
  ttsThreads: 4,
  vadThreads: 1,
  defaultVoice: 'af_heart',
  /** Kokoro output rate. */
  ttsSampleRate: 24_000,
} as const;

/**
 * Speaker ids of `kokoro-multi-lang-v1_0` (54 voices), in sid order, as listed by sherpa-onnx for
 * that release. A `voices.json` next to the model overrides this table. sherpa-onnx ≥ 2.0 phonemises
 * Kokoro input through the bundled lexicons only (English and Chinese); other languages' voices
 * still work but read text with the English lexicon.
 */
export const KOKORO_VOICES: readonly string[] = [
  'af_alloy',
  'af_aoede',
  'af_bella',
  'af_heart',
  'af_jessica',
  'af_kore',
  'af_nicole',
  'af_nova',
  'af_river',
  'af_sarah',
  'af_sky',
  'am_adam',
  'am_echo',
  'am_eric',
  'am_fenrir',
  'am_liam',
  'am_michael',
  'am_onyx',
  'am_puck',
  'am_santa',
  'bf_alice',
  'bf_emma',
  'bf_isabella',
  'bf_lily',
  'bm_daniel',
  'bm_fable',
  'bm_george',
  'bm_lewis',
  'ef_dora',
  'em_alex',
  'ff_siwis',
  'hf_alpha',
  'hf_beta',
  'hm_omega',
  'hm_psi',
  'if_sara',
  'im_nicola',
  'jf_alpha',
  'jf_gongitsune',
  'jf_nezumi',
  'jf_tebukuro',
  'jm_kumo',
  'pf_dora',
  'pm_alex',
  'pm_santa',
  'zf_xiaobei',
  'zf_xiaoni',
  'zf_xiaoxiao',
  'zf_xiaoyi',
  'zm_yunjian',
  'zm_yunxi',
  'zm_yunxia',
  'zm_yunyang',
  'em_santa',
];

// ---------------------------------------------------------------------------
// sherpa-onnx config shapes (the subset we use; mirrors sherpa-onnx-node 2.0.3 types.js)
// ---------------------------------------------------------------------------

export interface SherpaOfflineRecognizerConfig {
  featConfig: { sampleRate: number; featureDim: number };
  modelConfig: {
    transducer: { encoder: string; decoder: string; joiner: string };
    tokens: string;
    numThreads: number;
    provider: 'cpu';
    debug: boolean;
    modelType: 'nemo_transducer';
  };
  decodingMethod: 'greedy_search';
}

export interface SherpaVadParams {
  threshold: number;
  /** Seconds of silence that close a segment. */
  minSilenceDuration: number;
  minSpeechDuration: number;
  /** TEN-VAD hop size in samples (256 at 16 kHz, §2.4). */
  windowSize: number;
  /** Longer speech is split; keeps every STT pass short. */
  maxSpeechDuration: number;
}

export interface SherpaVadConfig {
  tenVad: SherpaVadParams & { model: string };
  sampleRate: number;
  numThreads: number;
  provider: 'cpu';
  debug: boolean;
}

export interface SherpaTtsConfig {
  model: {
    kokoro: {
      model: string;
      voices: string;
      tokens: string;
      lexicon?: string;
      dictDir?: string;
      lengthScale: number;
    };
    numThreads: number;
    provider: 'cpu';
    debug: boolean;
  };
  ruleFsts?: string;
  maxNumSentences: number;
  silenceScale: number;
}

/** Defaults for meetings and long-form transcription. */
export const VAD_DEFAULTS: SherpaVadParams = {
  threshold: 0.5,
  minSilenceDuration: 0.5,
  minSpeechDuration: 0.25,
  windowSize: 256,
  maxSpeechDuration: 20,
};

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

export interface SttModelPaths {
  dir: string;
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
}

export interface TtsModelPaths {
  dir: string;
  model: string;
  voices: string;
  tokens: string;
  lexicons: string[];
  dict: string | null;
  ruleFsts: string[];
  /** Voice name → sid. */
  voiceMap: Record<string, number>;
}

export interface SpeechModelPaths {
  /** The `speech/` directory that was searched. */
  speechDir: string;
  stt: SttModelPaths | null;
  vad: string | null;
  tts: TtsModelPaths | null;
  /** Human-readable reasons for every missing model. */
  missing: string[];
}

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};
const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** `<modelsDir>/speech`, or modelsDir itself when it already is the speech directory. */
export function speechDirOf(modelsDir: string): string {
  const nested = join(modelsDir, SPEECH_MODEL_FILES.dir);
  if (isDir(nested)) return nested;
  if (basename(modelsDir) === SPEECH_MODEL_FILES.dir) return modelsDir;
  return nested;
}

function readVoiceMap(file: string): Record<string, number> | null {
  if (!isFile(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out[k] = v;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

/** Locate every speech model under `modelsDir` (never throws; missing models are reported). */
export function resolveSpeechModels(modelsDir: string): SpeechModelPaths {
  const speechDir = speechDirOf(modelsDir);
  const missing: string[] = [];

  let stt: SttModelPaths | null = null;
  const S = SPEECH_MODEL_FILES.stt;
  for (const d of S.dirs) {
    const dir = join(speechDir, d);
    const paths = {
      dir,
      encoder: join(dir, S.encoder),
      decoder: join(dir, S.decoder),
      joiner: join(dir, S.joiner),
      tokens: join(dir, S.tokens),
    };
    if ([paths.encoder, paths.decoder, paths.joiner, paths.tokens].every(isFile)) {
      stt = paths;
      break;
    }
  }
  if (!stt) missing.push(`stt: ${join(speechDir, S.dirs[0])}/{${S.encoder},${S.decoder},${S.joiner},${S.tokens}}`);

  const vadPath = join(speechDir, SPEECH_MODEL_FILES.vad.file);
  const vad = isFile(vadPath) ? vadPath : null;
  if (!vad) missing.push(`vad: ${vadPath}`);

  let tts: TtsModelPaths | null = null;
  const T = SPEECH_MODEL_FILES.tts;
  for (const d of T.dirs) {
    const dir = join(speechDir, d);
    const model = join(dir, T.model);
    const voices = join(dir, T.voices);
    const tokens = join(dir, T.tokens);
    if (![model, voices, tokens].every(isFile)) continue;
    let entries: string[] = [];
    try {
      entries = readdirSorted(dir);
    } catch {
      entries = [];
    }
    // The front end looks words up in order: US English, then British English, then the rest.
    const rank = (f: string): number => (f.includes('us-en') ? 0 : f.includes('en') ? 1 : 2);
    const lexicons = entries
      .filter((f) => /^lexicon.*\.txt$/.test(f))
      .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
      .map((f) => join(dir, f));
    const ruleFsts = entries.filter((f) => /\.fst$/.test(f)).map((f) => join(dir, f));
    const dict = join(dir, T.dict);
    const defaultVoices: Record<string, number> = Object.create(null) as Record<string, number>;
    for (let sid = 0; sid < KOKORO_VOICES.length; sid++) defaultVoices[KOKORO_VOICES[sid]!] = sid;
    const voiceMap = readVoiceMap(join(dir, T.voiceMap)) ?? defaultVoices;
    tts = {
      dir,
      model,
      voices,
      tokens,
      lexicons,
      dict: isDir(dict) ? dict : null,
      ruleFsts,
      voiceMap,
    };
    break;
  }
  if (!tts) missing.push(`tts: ${join(speechDir, T.dirs[0])}/{${T.model},${T.voices},${T.tokens}}`);

  return { speechDir, stt, vad, tts, missing };
}

const readdirSorted = (dir: string): string[] => readdirSync(dir).sort();

// ---------------------------------------------------------------------------
// sherpa configs
// ---------------------------------------------------------------------------

export function sttConfig(
  p: SttModelPaths,
  numThreads: number = SPEECH_DEFAULTS.sttThreads,
): SherpaOfflineRecognizerConfig {
  return {
    featConfig: { sampleRate: SPEECH_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      transducer: { encoder: p.encoder, decoder: p.decoder, joiner: p.joiner },
      tokens: p.tokens,
      numThreads,
      provider: 'cpu',
      debug: false,
      modelType: 'nemo_transducer',
    },
    decodingMethod: 'greedy_search',
  };
}

export function vadConfig(
  model: string,
  params: Partial<SherpaVadParams> = {},
  numThreads: number = SPEECH_DEFAULTS.vadThreads,
): SherpaVadConfig {
  return {
    tenVad: { model, ...VAD_DEFAULTS, ...params },
    sampleRate: SPEECH_SAMPLE_RATE,
    numThreads,
    provider: 'cpu',
    debug: false,
  };
}

export function ttsConfig(p: TtsModelPaths, numThreads: number = SPEECH_DEFAULTS.ttsThreads): SherpaTtsConfig {
  return {
    model: {
      kokoro: {
        model: p.model,
        voices: p.voices,
        tokens: p.tokens,
        ...(p.lexicons.length ? { lexicon: p.lexicons.join(',') } : {}),
        ...(p.dict ? { dictDir: p.dict } : {}),
        lengthScale: 1.0,
      },
      numThreads,
      provider: 'cpu',
      debug: false,
    },
    ...(p.ruleFsts.length ? { ruleFsts: p.ruleFsts.join(',') } : {}),
    maxNumSentences: 1,
    silenceScale: 0.2,
  };
}

/** True when a path exists (used by status reporting). */
export const exists = (p: string): boolean => existsSync(p);
