import { join } from 'node:path';
import { createMemoryLogger } from '@opentruffle/kernel';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeAudio } from '../src/audio/decode.js';
import {
  createSpeech,
  createStreamDecoder,
  createWorkerEngine,
  type RawVadSegment,
  resolveSpeechModels,
  type SpeechEngine,
  type SpeechModule,
  SpeechUnavailableError,
} from '../src/index.js';
import { FakeAgent, fixture, type Harness, harness, slices } from './helpers.js';
import { prepareTestModels, TEST_MODELS_DIR } from './models-setup.js';

/**
 * End-to-end tests against the real sherpa-onnx models (TEN-VAD, Parakeet-TDT, Kokoro) in worker
 * threads. Each group is skipped when its model is not available (see models-setup.ts).
 */
const models = await prepareTestModels();
for (const note of models.notes) console.warn(`[speech real-model tests] ${note}`);

const SLOW = 180_000;
const normalise = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ');

let shared: { h: Harness; speech: SpeechModule } | null = null;
/** One real speech module for the Parakeet/Kokoro tests (loading the models takes a few seconds). */
function realSpeech(): { h: Harness; speech: SpeechModule } {
  if (!shared) {
    const h = harness();
    const speech = createSpeech({
      ...h,
      modelsDir: TEST_MODELS_DIR,
      agent: new FakeAgent(h.clock),
      blobsDir: join(h.tmp, 'blobs'),
      sweepOnStart: false,
      sttThreads: 4,
      ttsThreads: 4,
    });
    shared = { h, speech };
  }
  return shared;
}

afterAll(async () => {
  if (shared) {
    await shared.speech.close();
    shared.h.cleanup();
  }
});

describe('speech engine without models', () => {
  it('reports every missing model and refuses work with 503 errors', async () => {
    const { log } = createMemoryLogger('debug');
    const empty = resolveSpeechModels(join(TEST_MODELS_DIR, 'definitely-not-here'));
    expect(empty.stt).toBeNull();
    expect(empty.missing.length).toBe(3);
    const engine = createWorkerEngine({ models: empty, log });
    try {
      expect(engine.available()).toEqual({ stt: false, vad: false, tts: false });
      await expect(engine.transcribe(new Float32Array(16000))).rejects.toThrow(SpeechUnavailableError);
      await expect(engine.synthesize('hi', 0, 1)).rejects.toThrow(SpeechUnavailableError);
      // VAD falls back to the energy detector.
      const vad = await engine.createVad();
      expect(await vad.flush()).toEqual([]);
      await vad.close();
    } finally {
      await engine.close();
    }
  });
});

describe.skipIf(!models.vad)('TEN-VAD (real model)', () => {
  it('finds the two utterances in the meeting fixture', { timeout: SLOW }, async () => {
    const { log } = createMemoryLogger('debug');
    const engine: SpeechEngine = createWorkerEngine({ models: { ...models, stt: null, tts: null }, log });
    try {
      expect(engine.available()).toEqual({ stt: false, vad: true, tts: false });
      const pcm = await decodeAudio(fixture('meeting.webm'), 'audio/webm');
      const vad = await engine.createVad();
      const segs: RawVadSegment[] = [];
      for (let off = 0; off < pcm.length; off += 4000) segs.push(...(await vad.accept(pcm.subarray(off, off + 4000))));
      segs.push(...(await vad.flush()));
      await vad.close();
      expect(segs.length).toBeGreaterThanOrEqual(2);
      expect(segs.length).toBeLessThanOrEqual(4);
      for (const s of segs) {
        expect(s.samples.length).toBeGreaterThan(0.3 * 16000);
        expect(s.start + s.samples.length).toBeLessThanOrEqual(pcm.length);
      }
      // There is a long pause between the speakers.
      const gaps = segs.slice(1).map((s, i) => s.start - (segs[i]!.start + segs[i]!.samples.length));
      expect(Math.max(...gaps)).toBeGreaterThan(0.5 * 16000);
    } finally {
      await engine.close();
    }
  });
});

describe.skipIf(!models.stt || !models.vad)('Parakeet-TDT speech recognition (real model)', () => {
  it('transcribes the WAV fixture', { timeout: SLOW }, async () => {
    const { speech } = realSpeech();
    expect(speech.status()).toMatchObject({ stt: true, vad: 'ten-vad' });
    const t = await speech.transcribeUpload(fixture('hello-16k.wav'), 'audio/wav');
    const text = normalise(t.text);
    expect(text).toContain('hello world');
    expect(text).toContain('test of the speech system');
    expect(t.segments.length).toBeGreaterThanOrEqual(1);
    expect(t.segments[0]!.start_ms).toBeLessThan(1000);
    expect(t.duration_ms).toBeGreaterThan(2000);
  });

  it('transcribes a MediaRecorder WebM upload', { timeout: SLOW }, async () => {
    const { speech } = realSpeech();
    const t = await speech.transcribeUpload(fixture('meeting.webm'), 'audio/webm;codecs=opus');
    const text = normalise(t.text);
    expect(text).toContain('friday');
    expect(text).toContain('email');
  });

  it('runs a live meeting from timesliced WebM chunks', { timeout: SLOW }, async () => {
    const { speech, h } = realSpeech();
    const m = speech.meetings.create({ title: 'Launch', mode: 'in_person' });
    for (const [seq, part] of slices(fixture('meeting.webm'), 7).entries()) {
      await speech.meetings.appendAudio(m.id, seq, part, 'audio/webm;codecs=opus');
    }
    h.clock.advance(10_000);
    const ended = await speech.meetings.end(m.id);
    const segs = speech.meetings.transcript(m.id).segments;
    expect(segs.length).toBeGreaterThanOrEqual(2);
    const text = normalise(segs.map((s) => s.text).join(' '));
    expect(text).toContain('launch');
    expect(text).toContain('friday');
    expect(text).toContain('email the team');
    // Segment times are in order and inside the recording.
    for (let i = 1; i < segs.length; i++) expect(segs[i]!.start_ms).toBeGreaterThanOrEqual(segs[i - 1]!.start_ms);
    expect(segs.at(-1)!.end_ms).toBeLessThanOrEqual(7600);
    expect(ended.meeting.audio_attachment_id).toMatch(/^[a-f0-9]{64}$/);
    expect(ended.summary_run_id).not.toBeNull();
  });
});

describe.skipIf(!models.tts)('Kokoro speech synthesis (real model)', () => {
  it('speaks Ogg Opus at 24 kHz quality with the requested voice', { timeout: SLOW }, async () => {
    const { speech } = realSpeech();
    expect(speech.voices()).toContain('af_heart');
    expect(speech.voices().length).toBe(54);
    const ogg = await speech.synthesizeWith({
      text: 'Hello there. Your meeting starts in ten minutes.',
      voice: 'bm_george',
    });
    expect(ogg.subarray(0, 4).toString('latin1')).toBe('OggS');
    const dec = createStreamDecoder('ogg');
    const pcm = dec.push(ogg);
    dec.close();
    expect(pcm.length / 16000).toBeGreaterThan(1.5);
    expect(pcm.length / 16000).toBeLessThan(8);
    const fast = await speech.synthesizeWith({ text: 'Hello there. Your meeting starts in ten minutes.', speed: 1.5 });
    const fastDec = createStreamDecoder('ogg');
    const fastPcm = fastDec.push(fast);
    fastDec.close();
    expect(fastPcm.length).toBeLessThan(pcm.length);

    if (models.stt) {
      // Round trip through the recogniser.
      const heard = normalise((await speech.transcribeUpload(ogg, 'audio/ogg')).text);
      expect(heard).toContain('hello');
      expect(heard).toContain('meeting');
    }
  });
});
