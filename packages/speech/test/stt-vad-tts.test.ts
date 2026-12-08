import { createMemoryLogger, createSettings } from '@opentruffle/kernel';
import { describe, expect, it } from 'vitest';
import { dominantFrequency } from '../src/fake.js';
import {
  createFakeSpeechEngine,
  createStreamDecoder,
  EnergyVad,
  KOKORO_VOICES,
  PcmHistory,
  type RawSttResult,
  type SpeechEngine,
  StaleVadError,
  Synthesizer,
  segmentsFromResult,
  splitForTts,
  Transcriber,
  UnknownVoiceError,
  VadStream,
} from '../src/index.js';
import { concat, harness, silence, tone } from './helpers.js';

const { log } = createMemoryLogger('silent');

/** Real Parakeet-TDT output for test/fixtures/hello-16k.wav. */
const PARAKEET_HELLO: RawSttResult = {
  lang: '',
  text: 'Hello world, this is a test of the speech system.',
  timestamps: [0, 0.24, 0.48, 0.56, 0.8, 0.96, 1.12, 1.28, 1.44, 1.68, 1.84, 2, 2.16, 2.32, 2.48, 2.88],
  durations: [0.24, 0.24, 0.08, 0.16, 0.16, 0.16, 0.16, 0.16, 0.24, 0.16, 0.16, 0.16, 0.16, 0.16, 0.16, 0.08],
  tokens: [
    ' H',
    'ello',
    ' wor',
    'ld',
    ',',
    ' this',
    ' is',
    ' a',
    ' test',
    ' of',
    ' the',
    ' spe',
    'e',
    'ch',
    ' system',
    '.',
  ],
};

describe('segmentsFromResult', () => {
  it('builds one segment per sentence with token timing', () => {
    expect(segmentsFromResult(PARAKEET_HELLO, 1000, 3062)).toEqual([
      { start_ms: 1000, end_ms: 3960, text: 'Hello world, this is a test of the speech system.' },
    ]);
  });

  it('splits at sentence ends, long pauses and the length cap', () => {
    const raw: RawSttResult = {
      lang: 'en',
      text: 'Hi there. How are you doing',
      tokens: [' Hi', ' there', '.', ' How', ' are', ' you', ' doing'],
      timestamps: [0, 0.3, 0.6, 1.0, 1.2, 3.0, 3.3],
      durations: [0.2, 0.2, 0.05, 0.15, 0.15, 0.2, 0.3],
    };
    expect(segmentsFromResult(raw, 0, 4000).map((s) => [s.text, s.start_ms, s.end_ms])).toEqual([
      ['Hi there.', 0, 650],
      ['How are', 1000, 1350],
      ['you doing', 3000, 3600],
    ]);
    // A tiny cap closes after every word (but never between a word and its punctuation).
    const capped = segmentsFromResult(raw, 0, 4000, { maxSegmentSeconds: 0.1, pauseSeconds: 10 });
    expect(capped.map((s) => s.text)).toEqual(['Hi', 'there.', 'How', 'are', 'you', 'doing']);
  });

  it('does not split inside a word or after an abbreviation-like token mid-word', () => {
    const raw: RawSttResult = {
      lang: '',
      text: 'v1.2 works',
      tokens: [' v', '1', '.', '2', ' works'],
      timestamps: [0, 0.1, 0.2, 0.3, 0.5],
      durations: [0.1, 0.1, 0.1, 0.1, 0.3],
    };
    expect(segmentsFromResult(raw, 0, 1000).map((s) => s.text)).toEqual(['v1.2 works']);
  });

  it('falls back to one segment without token timestamps, and nothing for silence', () => {
    expect(segmentsFromResult({ ...PARAKEET_HELLO, tokens: [], timestamps: [] }, 500, 2000)).toEqual([
      { start_ms: 500, end_ms: 2500, text: PARAKEET_HELLO.text },
    ]);
    expect(segmentsFromResult({ lang: '', text: ' ', tokens: [], timestamps: [], durations: [] }, 0, 1000)).toEqual([]);
  });

  it('clamps timing to the clip', () => {
    const raw: RawSttResult = { lang: '', text: 'end', tokens: [' end'], timestamps: [0.9], durations: [0.5] };
    expect(segmentsFromResult(raw, 0, 1000)).toEqual([{ start_ms: 900, end_ms: 1000, text: 'end' }]);
  });
});

describe('EnergyVad', () => {
  it('finds speech bursts, drops blips and splits long speech', async () => {
    const vad = new EnergyVad({ minSilenceDuration: 0.3, minSpeechDuration: 0.25, maxSpeechDuration: 2 });
    const audio = concat(silence(0.5), tone(1, 440), silence(0.6), tone(0.1, 300), silence(0.6), tone(4.5, 600));
    const segs = [...(await vad.accept(audio.subarray(0, 12345))), ...(await vad.accept(audio.subarray(12345)))];
    segs.push(...(await vad.flush()));
    const spans = segs.map((s) => [Math.round(s.start / 160) / 100, Math.round(s.samples.length / 160) / 100]);
    expect(spans[0]![0]).toBeCloseTo(0.5, 1);
    expect(spans[0]![1]).toBeCloseTo(1, 1);
    // The 0.1 s blip is dropped; the 4.5 s tone is split at the 2 s maximum.
    expect(spans.slice(1).map((s) => s[1])).toEqual([2, 2, 0.5]);
    expect(spans[1]![0]).toBeCloseTo(0.5 + 1 + 0.6 + 0.1 + 0.6, 1);
  });
});

describe('PcmHistory', () => {
  it('serves absolute ranges and forgets old audio', () => {
    const h = new PcmHistory(10);
    h.append(Float32Array.from({ length: 8 }, (_, i) => i));
    h.append(Float32Array.from({ length: 8 }, (_, i) => 8 + i));
    expect(h.length).toBe(16);
    expect(Array.from(h.slice(6, 10).samples)).toEqual([6, 7, 8, 9]);
    h.append(Float32Array.from({ length: 8 }, (_, i) => 16 + i));
    const s = h.slice(0, 20);
    expect(s.start).toBe(8);
    expect(Array.from(s.samples)).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });
});

describe('VadStream', () => {
  it('pads segments without overlapping and waits for the trailing pad', async () => {
    const engine = createFakeSpeechEngine();
    const vad = new VadStream(engine, log, { minSilenceDuration: 0.3, maxSpeechDuration: 1 }, 200);
    const audio = concat(silence(1), tone(1.5, 440), silence(1));
    const out = [...(await vad.accept(audio.subarray(0, 40000))), ...(await vad.accept(audio.subarray(40000)))];
    out.push(...(await vad.flush()));
    expect(out.length).toBe(2);
    // First segment: 200 ms lead-in before the speech onset (VAD windows are 256 samples), 1 s of
    // speech (split at the maximum) plus a 200 ms trailing pad.
    expect(out[0]!.start).toBeGreaterThanOrEqual(16000 - 3200 - 256);
    expect(out[0]!.start).toBeLessThanOrEqual(16000 - 3200);
    expect(out[0]!.samples.length).toBe(3200 + Math.ceil(16000 / 256) * 256 + 3200);
    // Second segment starts where the first ended (no duplicated audio) and ends 200 ms after the speech.
    const end0 = out[0]!.start + out[0]!.samples.length;
    expect(out[1]!.start).toBe(end0);
    const end1 = out[1]!.start + out[1]!.samples.length;
    expect(end1).toBeGreaterThanOrEqual(16000 * 2.5 + 3200);
    expect(end1).toBeLessThanOrEqual(16000 * 2.5 + 3200 + 256);
  });

  it('recreates the VAD after a worker restart and keeps absolute positions', async () => {
    const base = createFakeSpeechEngine();
    let created = 0;
    const engine: SpeechEngine = {
      ...base,
      async createVad(p) {
        created++;
        const inner = await base.createVad(p);
        if (created === 1) {
          return {
            accept: async () => {
              throw new StaleVadError('worker restarted');
            },
            flush: inner.flush.bind(inner),
            close: inner.close.bind(inner),
          };
        }
        return inner;
      },
    };
    const vad = new VadStream(engine, log, { minSilenceDuration: 0.3 }, 0);
    const out = await vad.accept(concat(silence(2), tone(1, 500), silence(1)));
    expect(created).toBe(2);
    expect(out.length).toBe(1);
    expect(out[0]!.start).toBe(32000);
  });

  it('preserves leading 200 ms padding on flush() when speech ends near EOF (M36)', async () => {
    const engine = createFakeSpeechEngine();
    const vad = new VadStream(engine, log, { minSilenceDuration: 0.3, minSpeechDuration: 0.25 }, 200);
    // 1 s silence followed by 1 s speech ending right at EOF (no trailing 200 ms available).
    const audio = concat(silence(1), tone(1, 440));
    const mid = await vad.accept(audio);
    const tail = await vad.flush();
    const segs = [...mid, ...tail];
    expect(segs.length).toBe(1);
    // Leading 200 ms (3200 samples) before speech onset (~16000) is preserved.
    expect(segs[0]!.start).toBeLessThanOrEqual(16000 - 3200);
    expect(segs[0]!.start + segs[0]!.samples.length).toBe(audio.length);
  });
});

describe('Transcriber', () => {
  it('recognises short clips in one pass', async () => {
    const engine = createFakeSpeechEngine({ recognize: () => 'Hello there. Second sentence.' });
    const t = new Transcriber(engine, log);
    const r = await t.transcribe(concat(tone(2, 300), silence(1)));
    expect(engine.calls.transcribe.length).toBe(1);
    expect(r.text).toBe('Hello there. Second sentence.');
    expect(r.segments.map((s) => s.text)).toEqual(['Hello there.', 'Second sentence.']);
    expect(r.duration_ms).toBe(3000);
  });

  it('splits long recordings with the VAD and keeps absolute timestamps', async () => {
    const engine = createFakeSpeechEngine();
    const t = new Transcriber(engine, log, { singlePassSeconds: 5, padMs: 0, vad: { minSilenceDuration: 0.4 } });
    const audio = concat(silence(1), tone(2, 440), silence(3), tone(1.5, 880), silence(2), tone(1, 220), silence(1));
    const r = await t.transcribe(audio);
    expect(r.segments.map((s) => s.text)).toEqual(['tone 440 hertz.', 'tone 880 hertz.', 'tone 220 hertz.']);
    expect(r.segments[0]!.start_ms).toBeCloseTo(1000, -2);
    expect(r.segments[1]!.start_ms).toBeCloseTo(6000, -2);
    expect(r.segments[2]!.start_ms).toBeCloseTo(9500, -2);
    expect(r.duration_ms).toBe(11500);
    expect(r.text).toBe('tone 440 hertz. tone 880 hertz. tone 220 hertz.');
  });

  it('returns an empty transcript for silence', async () => {
    const engine = createFakeSpeechEngine({ recognize: () => '' });
    const r = await new Transcriber(engine, log).transcribe(silence(1));
    expect(r).toEqual({ text: '', segments: [], duration_ms: 1000 });
  });

  it('skips clips shorter than 160 samples without calling engine.transcribe (CR-11)', async () => {
    const engine = createFakeSpeechEngine({ recognize: () => 'should not run' });
    const t = new Transcriber(engine, log);
    expect(await t.segment(new Float32Array(1), 0)).toEqual({ segments: [], lang: '' });
    expect(await t.segment(new Float32Array(79), 0)).toEqual({ segments: [], lang: '' });
    expect(await t.segment(new Float32Array(159), 0)).toEqual({ segments: [], lang: '' });
    expect(engine.calls.transcribe.length).toBe(0);
  });
});

describe('splitForTts', () => {
  it('keeps short text whole and splits long text at sentences, then words', () => {
    expect(splitForTts('Hello there.  How are you?')).toEqual(['Hello there. How are you?']);
    const long = Array.from({ length: 30 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const parts = splitForTts(long, 100);
    expect(parts.length).toBeGreaterThan(5);
    expect(parts.every((p) => p.length <= 100 && /\.$/.test(p))).toBe(true);
    expect(parts.join(' ')).toBe(long);
    const run = 'word '.repeat(100).trim();
    const words = splitForTts(run, 50);
    expect(words.every((p) => p.length <= 50)).toBe(true);
    expect(words.join(' ')).toBe(run);
    expect(splitForTts('Para one.\n\nPara two.', 400)).toEqual(['Para one.', 'Para two.']);
    expect(splitForTts('   ')).toEqual([]);
  });

  it('splits oversized spaceless text on secondary punctuation and hard-splits at maxChars codepoints (M37)', () => {
    // Secondary punctuation split (Chinese commas).
    const clauses = Array.from({ length: 10 }, () => '这是一段很长的中文测试文本').join('，');
    const cjkParts = splitForTts(clauses, 40);
    expect(cjkParts.length).toBeGreaterThan(2);
    expect(cjkParts.every((p) => p.length <= 40)).toBe(true);
    expect(cjkParts.join('')).toBe(clauses);

    // Completely unpunctuated spaceless text + astral codepoints (never splits surrogate pairs).
    const unpunctuated = '汉'.repeat(250);
    const hard = splitForTts(unpunctuated, 100);
    expect(hard.map((p) => p.length)).toEqual([100, 100, 50]);

    const astral = '😀'.repeat(15); // 2 UTF-16 code units each
    const astralParts = splitForTts(astral, 11);
    expect(astralParts.every((p) => p.length <= 11 && p.length % 2 === 0)).toBe(true);
    expect(astralParts.join('')).toBe(astral);
  });
});

describe('Synthesizer', () => {
  it('rejects Object.prototype property names in resolveVoice (HI-28)', async () => {
    const h = harness();
    try {
      const s = new Synthesizer({ engine: createFakeSpeechEngine(), settings: h.settings });
      for (const bad of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
        await expect(s.resolveVoice(bad)).rejects.toThrow(UnknownVoiceError);
      }
    } finally {
      h.cleanup();
    }
  });
  it('resolves voices: names, settings default, numeric ids, unknown names', async () => {
    const h = harness();
    try {
      const engine = createFakeSpeechEngine();
      const s = new Synthesizer({ engine, settings: h.settings });
      expect(await s.resolveVoice('af_heart')).toBe(3);
      expect(await s.resolveVoice('em_santa')).toBe(53);
      expect(await s.resolveVoice('12')).toBe(12);
      await expect(s.resolveVoice('99')).rejects.toThrow(UnknownVoiceError);
      await expect(s.resolveVoice('nobody')).rejects.toThrow(UnknownVoiceError);
      expect(s.voices()).toEqual([...KOKORO_VOICES]);

      await s.synthesize('Hi.');
      expect(engine.calls.synthesize.at(-1)?.sid).toBe(3); // default af_heart
      h.settings.set('audio', { ...h.settings.get('audio'), voice: 'bm_george' });
      await s.synthesize('Hi.');
      expect(engine.calls.synthesize.at(-1)?.sid).toBe(26);
      // A stale settings voice falls back to the default instead of failing.
      h.settings.set('audio', { ...h.settings.get('audio'), voice: 'retired_voice' });
      await s.synthesize('Hi.');
      expect(engine.calls.synthesize.at(-1)?.sid).toBe(3);
      await expect(s.synthesize('Hi.', { voice: 'retired_voice' })).rejects.toThrow(UnknownVoiceError);

      const custom = new Synthesizer({
        engine: createFakeSpeechEngine({ voiceMap: { narrator: 7 } }),
        settings: h.settings,
      });
      expect(await custom.resolveVoice('narrator')).toBe(7);
      expect(custom.voices()).toEqual(['narrator']);
    } finally {
      h.cleanup();
    }
  });

  it('produces Ogg Opus covering every chunk at the requested speed', async () => {
    const settings = createSettings({ db: harness().db, clock: { now: () => 0, setTimeout: () => () => {} } });
    const engine = createFakeSpeechEngine();
    const s = new Synthesizer({ engine, settings });
    const text = `${'This is a sentence. '.repeat(40)}`.trim();
    const ogg = await s.synthesize(text, { voice: 'af_bella', speed: 1.5 });
    expect(ogg.subarray(0, 4).toString('ascii')).toBe('OggS');
    expect(engine.calls.synthesize.length).toBe(splitForTts(text).length);
    expect(engine.calls.synthesize.every((c) => c.sid === 2 && c.speed === 1.5)).toBe(true);
    const expectedSeconds = engine.calls.synthesize.reduce((a, c) => a + (c.text.length * 0.06) / 1.5, 0);
    const dec = createStreamDecoder('ogg');
    const pcm = dec.push(ogg);
    dec.close();
    expect(pcm.length / 16000).toBeCloseTo(expectedSeconds, 0);
    expect(dominantFrequency(pcm.subarray(8000, 24000))).toBeCloseTo(220, -1);
  });
});
