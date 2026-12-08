import { join } from 'node:path';
import { MeetingAudioAck, MeetingEndResponse, Meeting as MeetingSchema, Transcript } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { OggOpusEncoder } from '../src/audio/opus.js';
import { encodeWav } from '../src/audio/wav.js';
import {
  createFakeSpeechEngine,
  createSpeech,
  createSpeechHttp,
  createStreamDecoder,
  type FakeSpeechEngineOptions,
  http,
  type SpeechModule,
} from '../src/index.js';
import { concat, FakeAgent, fixture, type Harness, harness, silence, tone } from './helpers.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function setup(engine: FakeSpeechEngineOptions = {}): {
  h: Harness;
  speech: SpeechModule;
  app: ReturnType<typeof http>;
} {
  const h = harness();
  const deps = {
    ...h,
    modelsDir: join(h.tmp, 'models'),
    agent: new FakeAgent(h.clock),
    engine: createFakeSpeechEngine(engine),
    blobsDir: join(h.tmp, 'blobs'),
    sweepOnStart: false,
    fallbackDecoder: null,
  };
  const speech = createSpeech(deps);
  const app = http(deps);
  cleanups.push(async () => {
    await speech.close();
    h.cleanup();
  });
  return { h, speech, app };
}

const post = (
  app: { request: (p: string, i: RequestInit) => Response | Promise<Response> },
  path: string,
  init: RequestInit,
) => app.request(path, { method: 'POST', ...init });
const json = (body: unknown): RequestInit => ({
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json' },
});

const SPEECH = concat(silence(0.5), tone(1.2, 440), silence(1), tone(1, 660), silence(0.5));

describe('speech routes', () => {
  it('POST /speech/transcribe returns a Transcript for WAV, Ogg and WebM uploads', async () => {
    const { app } = setup({ recognize: () => 'Hello there, how are you?' });
    const wav = await post(app, '/speech/transcribe', {
      body: encodeWav(SPEECH, 16000),
      headers: { 'content-type': 'audio/wav' },
    });
    expect(wav.status).toBe(200);
    const t = Transcript.parse(await wav.json());
    // A short clip is recognised in one pass.
    expect(t.text).toBe('Hello there, how are you?');
    expect(t.segments[0]!.start_ms).toBe(0);
    expect(t.duration_ms).toBe(Math.round((SPEECH.length / 16000) * 1000));

    const enc = new OggOpusEncoder({ sampleRate: 16000 });
    enc.push(SPEECH);
    const ogg = await post(app, '/speech/transcribe', {
      body: enc.finish(),
      headers: { 'content-type': 'audio/ogg; codecs=opus' },
    });
    expect(ogg.status).toBe(200);
    expect(Transcript.parse(await ogg.json()).text).toBe('Hello there, how are you?');

    // Untyped bodies are sniffed.
    const webm = await post(app, '/speech/transcribe', { body: fixture('meeting.webm') });
    expect(webm.status).toBe(200);
    expect(Transcript.parse(await webm.json()).duration_ms).toBeGreaterThan(7000);
  });

  it('maps upload problems to 400, 413, 415 and 503', async () => {
    const { app, speech } = setup();
    const r415 = await post(app, '/speech/transcribe', { body: 'hello', headers: { 'content-type': 'text/plain' } });
    expect(r415.status).toBe(415);
    expect(await r415.json()).toMatchObject({ error: { code: 'unsupported_audio' } });

    // MP4 is accepted by the route, but without ffmpeg there is no decoder for it.
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(24)]);
    const noFfmpeg = await post(app, '/speech/transcribe', { body: mp4, headers: { 'content-type': 'audio/mp4' } });
    expect(noFfmpeg.status).toBe(415);

    const empty = await post(app, '/speech/transcribe', {
      body: new Uint8Array(0),
      headers: { 'content-type': 'audio/wav' },
    });
    expect(empty.status).toBe(400);
    const garbage = await post(app, '/speech/transcribe', {
      body: Buffer.from('RIFF\x10\0\0\0WAVEjunk'),
      headers: { 'content-type': 'audio/wav' },
    });
    expect(garbage.status).toBe(400);
    expect(await garbage.json()).toMatchObject({ error: { code: 'invalid_audio' } });

    const small = createSpeechHttp(speech, { maxTranscribeBytes: 1000 });
    const big = await post(small, '/speech/transcribe', {
      body: encodeWav(SPEECH, 16000),
      headers: { 'content-type': 'audio/wav' },
    });
    expect(big.status).toBe(413);

    const { app: noStt } = setup({ available: { stt: false } });
    const r503 = await post(noStt, '/speech/transcribe', {
      body: encodeWav(SPEECH, 16000),
      headers: { 'content-type': 'audio/wav' },
    });
    expect(r503.status).toBe(503);
    expect(await r503.json()).toMatchObject({ error: { code: 'speech_unavailable' } });
  });

  it('POST /speech/tts returns Ogg Opus speech and validates the request', async () => {
    const { app } = setup();
    const res = await post(
      app,
      '/speech/tts',
      json({ text: 'Good morning. Here is your day.', voice: 'am_adam', speed: 1.25 }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('audio/ogg; codecs=opus');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Buffer.from(bytes.subarray(0, 4)).toString('latin1')).toBe('OggS');
    const dec = createStreamDecoder('ogg');
    const pcm = dec.push(bytes);
    dec.close();
    expect(pcm.length).toBeGreaterThan(16000);

    expect((await post(app, '/speech/tts', json({ text: '' }))).status).toBe(400);
    expect((await post(app, '/speech/tts', json({ text: 'hi', speed: 3 }))).status).toBe(400);
    expect(
      (await post(app, '/speech/tts', { body: '{', headers: { 'content-type': 'application/json' } })).status,
    ).toBe(400);
    const unknown = await post(app, '/speech/tts', json({ text: 'hi', voice: 'nobody' }));
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: { code: 'unknown_voice' } });

    const { app: noTts } = setup({ available: { tts: false } });
    expect((await post(noTts, '/speech/tts', json({ text: 'hi' }))).status).toBe(503);
  });

  it('runs a meeting over HTTP', async () => {
    const { app, h } = setup();
    const created = await post(app, '/meetings', json({ title: 'Design review', mode: 'online' }));
    expect(created.status).toBe(201);
    const meeting = MeetingSchema.parse(await created.json());
    expect(meeting.thread_id).not.toBeNull();

    expect((await post(app, '/meetings', json({ mode: 'phone' }))).status).toBe(400);

    const wav = (pcm: Float32Array) => ({ body: encodeWav(pcm, 16000), headers: { 'content-type': 'audio/wav' } });
    const half = SPEECH.length / 2;
    const a0 = await post(app, `/meetings/${meeting.id}/audio?seq=0`, wav(SPEECH.subarray(0, half)));
    expect(a0.status).toBe(200);
    expect(MeetingAudioAck.parse(await a0.json()).seq).toBe(0);
    const a1 = await post(app, `/meetings/${meeting.id}/audio?seq=1`, wav(SPEECH.subarray(half)));
    expect(MeetingAudioAck.parse(await a1.json()).seq).toBe(1);

    expect((await post(app, `/meetings/${meeting.id}/audio`, wav(SPEECH))).status).toBe(400);
    expect((await post(app, `/meetings/${meeting.id}/audio?seq=-1`, wav(SPEECH))).status).toBe(400);
    // Far ahead of the out-of-order window: accepted, and the chunks in between are given up on
    // instead of stalling the meeting with 409s.
    const ahead = await post(app, `/meetings/${meeting.id}/audio?seq=40`, wav(SPEECH));
    expect(ahead.status).toBe(200);
    expect(MeetingAudioAck.parse(await ahead.json()).seq).toBe(40);
    const mp4 = await post(app, `/meetings/${meeting.id}/audio?seq=2`, {
      body: new Uint8Array(10),
      headers: { 'content-type': 'audio/mp4' },
    });
    expect(mp4.status).toBe(415);
    expect((await post(app, '/meetings/nope/audio?seq=0', wav(SPEECH))).status).toBe(404);

    h.clock.advance(5 * 60_000);
    const end = await post(app, `/meetings/${meeting.id}/end`, {});
    expect(end.status).toBe(200);
    const ended = MeetingEndResponse.parse(await end.json());
    expect(ended.meeting.ended_at).toBe(h.clock.now());
    expect(ended.summary_run_id).not.toBeNull();
    expect(ended.meeting.audio_attachment_id).not.toBeNull();

    const after = await post(app, `/meetings/${meeting.id}/audio?seq=2`, wav(SPEECH));
    expect(after.status).toBe(409);
    expect(await after.json()).toMatchObject({ error: { code: 'meeting_ended' } });
    expect((await post(app, '/meetings/nope/end', {})).status).toBe(404);
  });

  it('lists meetings, serves one and its transcript, and emits meeting events', async () => {
    const { app, h } = setup({ recognize: () => 'We agreed on the plan.' });
    const types: string[] = [];
    const transcripts: { seq: number; segments: unknown[]; final: boolean }[] = [];
    h.bus.on('*', (e) => {
      types.push(e.type);
      if (e.type === 'meeting.transcript') transcripts.push(e.payload as (typeof transcripts)[number]);
    });
    const meeting = MeetingSchema.parse(
      await (await post(app, '/meetings', json({ title: 'Planning', mode: 'in_person' }))).json(),
    );
    const wav = { body: encodeWav(SPEECH, 16000), headers: { 'content-type': 'audio/wav' } };
    expect((await post(app, `/meetings/${meeting.id}/audio?seq=0`, wav)).status).toBe(200);
    await post(app, `/meetings/${meeting.id}/end`, {});

    const list = await app.request('/meetings?limit=5');
    expect(list.status).toBe(200);
    const body = (await list.json()) as { meetings: { id: string }[] };
    expect(body.meetings.map((m) => m.id)).toEqual([meeting.id]);
    expect(((await (await app.request('/meetings?q=nothing-like-this')).json()) as { meetings: [] }).meetings).toEqual(
      [],
    );
    const one = await app.request(`/meetings/${meeting.id}`);
    expect(MeetingSchema.parse(await one.json()).ended_at).not.toBeNull();
    expect((await app.request('/meetings/nope')).status).toBe(404);
    const t = Transcript.parse(await (await app.request(`/meetings/${meeting.id}/transcript?from_ms=0`)).json());
    expect(t.text).toContain('We agreed on the plan.');

    expect(types.filter((x) => x === 'meeting.updated').length).toBeGreaterThanOrEqual(2);
    expect(transcripts.length).toBeGreaterThan(0);
    expect(transcripts[0]).toMatchObject({ seq: 0, final: true });
    // Live transcript is ephemeral: never replayed.
    expect(h.bus.replay(0).some((e) => e.type === 'meeting.transcript')).toBe(false);
  });

  it('refuses to start a meeting without speech-to-text', async () => {
    const { app } = setup({ available: { stt: false } });
    const res = await post(app, '/meetings', json({ mode: 'in_person' }));
    expect(res.status).toBe(503);
  });

  it('rejects prototype voice names with 400 unknown_voice (HI-28)', async () => {
    const { app } = setup();
    for (const voice of ['constructor', '__proto__', 'toString']) {
      const res = await post(app, '/speech/tts', json({ text: 'hello', voice }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: { code: 'unknown_voice' } });
    }
  });

  it('aborts chunked uploads without Content-Length once past the byte limit and caps JSON bodies at 64 KiB (HI-29)', async () => {
    const { speech, app } = setup();
    const small = createSpeechHttp(speech, { maxTranscribeBytes: 512 });

    // Stream without Content-Length: must abort with 413 as soon as cumulative bytes exceed 512.
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        if (pulled > 100) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(256));
      },
    });
    const req = new Request('http://localhost/speech/transcribe', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: stream,
      duplex: 'half',
    });
    const res = await small.fetch(req);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(20); // aborted early, never drained all 100 chunks

    // JSON routes enforce a 64 KiB cap before JSON.parse().
    const hugeJson = JSON.stringify({ text: 'a'.repeat(70 * 1024) });
    const ttsTooBig = await post(app, '/speech/tts', {
      body: hugeJson,
      headers: { 'content-type': 'application/json' },
    });
    expect(ttsTooBig.status).toBe(413);

    const meetingTooBig = await post(app, '/meetings', {
      body: JSON.stringify({ mode: 'online', title: 'x'.repeat(70 * 1024) }),
      headers: { 'content-type': 'application/json' },
    });
    expect(meetingTooBig.status).toBe(413);
  });

  it('rejects blank ?seq= instead of coercing it to 0 (L21)', async () => {
    const { app } = setup();
    const created = await post(app, '/meetings', json({ mode: 'online' }));
    const meeting = MeetingSchema.parse(await created.json());
    const wav = { body: encodeWav(SPEECH, 16000), headers: { 'content-type': 'audio/wav' } };
    expect((await post(app, `/meetings/${meeting.id}/audio?seq=`, wav)).status).toBe(400);
    expect((await post(app, `/meetings/${meeting.id}/audio?seq=%20`, wav)).status).toBe(400);
    expect((await post(app, `/meetings/${meeting.id}/audio?seq=99999999999999999999`, wav)).status).toBe(400);
  });
});
