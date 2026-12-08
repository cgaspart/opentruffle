import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flushPromises } from '@opentruffle/kernel';
import { THREAD_IDS } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { OggOpusEncoder } from '../src/audio/opus.js';
import { encodeWav } from '../src/audio/wav.js';
import {
  AudioDecodeError,
  createFakeSpeechEngine,
  createSpeech,
  createStreamDecoder,
  type FakeSpeechEngineOptions,
  MeetingNotFoundError,
  MeetingStateError,
  type SpeechModule,
  type SpeechModuleDeps,
  SpeechUnavailableError,
  summaryPrompt,
  UnsupportedAudioError,
} from '../src/index.js';
import { concat, FakeAgent, fixture, type Harness, harness, restarted, silence, slices, tone } from './helpers.js';

/** Three tones (440, 660, 880 Hz) separated by silence: the fake recogniser names each tone. */
const MEETING_PCM = concat(
  silence(0.5),
  tone(1.5, 440),
  silence(1.5),
  tone(2, 660),
  silence(1.5),
  tone(1, 880),
  silence(1),
);

function oggOf(pcm: Float32Array): Buffer {
  const enc = new OggOpusEncoder({ sampleRate: 16000, bitrate: 32000 });
  enc.push(pcm);
  return enc.finish();
}

interface Ctx {
  h: Harness;
  agent: FakeAgent;
  speech: SpeechModule;
  engine: ReturnType<typeof createFakeSpeechEngine>;
}

const open: Ctx[] = [];
afterEach(async () => {
  for (const c of open.splice(0)) {
    await c.speech.close();
    c.h.cleanup();
  }
});

function setup(
  o: { engine?: FakeSpeechEngineOptions; deps?: Partial<SpeechModuleDeps>; h?: Harness; agent?: FakeAgent } = {},
): Ctx {
  const h = o.h ?? harness();
  const agent = o.agent ?? new FakeAgent(h.clock);
  const engine = createFakeSpeechEngine(o.engine);
  const speech = createSpeech({
    ...h,
    modelsDir: join(h.tmp, 'models'),
    agent,
    engine,
    blobsDir: join(h.tmp, 'blobs'),
    sweepOnStart: false,
    meetings: { transcriptNodeSeconds: 4 },
    ...o.deps,
  });
  const ctx = { h, agent, speech, engine };
  if (!o.h) open.push(ctx);
  return ctx;
}

const texts = (c: Ctx, id: string) => c.speech.meetings.transcript(id).segments.map((s) => s.text);

describe('meetings', () => {
  it('runs a meeting end to end: out-of-order chunks, live transcript, recording, notes', async () => {
    const c = setup();
    const { speech, agent, h } = c;
    const m = speech.meetings.create({ title: 'Launch sync', mode: 'in_person', calendar_event_id: 'evt-1' });
    expect(m).toMatchObject({ title: 'Launch sync', mode: 'in_person', ended_at: null, summary: null });
    const thread = agent.threads.find((t) => t.id === m.thread_id)!;
    expect(thread).toMatchObject({ kind: 'meeting', title: 'Launch sync' });
    expect(agent.nodesIn(thread.id)[0]).toMatchObject({ role: 'event', kind: 'meeting', data: { meeting_id: m.id } });

    const chunks = slices(oggOf(MEETING_PCM), 5);
    h.clock.advance(1000);
    expect(await speech.meetings.appendAudio(m.id, 0, chunks[0]!, 'audio/ogg;codecs=opus')).toMatchObject({ seq: 0 });
    // seq 2 before 1: buffered, no partial yet.
    expect(await speech.meetings.appendAudio(m.id, 2, chunks[2]!, 'audio/ogg')).toEqual({ seq: 2 });
    const ack1 = await speech.meetings.appendAudio(m.id, 1, chunks[1]!, 'audio/ogg');
    expect(ack1.seq).toBe(1);
    expect(ack1.partial?.duration_ms).toBeGreaterThan(2000);
    // A retried upload is acknowledged without being processed twice.
    expect(await speech.meetings.appendAudio(m.id, 1, chunks[1]!, 'audio/ogg')).toEqual({ seq: 1 });
    const partials = [ack1];
    for (const seq of [3, 4]) partials.push(await speech.meetings.appendAudio(m.id, seq, chunks[seq]!, 'audio/ogg'));
    const live = partials.flatMap((p) => p.partial?.segments ?? []).map((s) => s.text);
    expect(live.length).toBeGreaterThanOrEqual(1);

    h.clock.advance(60_000);
    const ended = await speech.meetings.end(m.id);
    expect(ended.meeting.ended_at).toBe(h.clock.now());
    expect(texts(c, m.id)).toEqual(['tone 440 hertz.', 'tone 660 hertz.', 'tone 880 hertz.']);
    const segs = speech.meetings.transcript(m.id).segments;
    expect(segs[0]!.start_ms).toBeGreaterThan(200);
    expect(segs[0]!.start_ms).toBeLessThan(700);
    expect(segs[1]!.start_ms).toBeGreaterThan(3200);
    expect(segs[2]!.start_ms).toBeGreaterThan(6600);
    expect(segs.every((s) => s.end_ms > s.start_ms)).toBe(true);

    // Transcript published in the meeting thread as context nodes.
    const transcriptNodes = agent.nodesIn(thread.id).filter((n) => n.kind === 'context_item');
    expect(transcriptNodes.length).toBeGreaterThanOrEqual(1);
    const published = transcriptNodes.map((n) => n.content).join('\n');
    expect(published).toContain('[0:00] tone 440 hertz.');
    expect(published).toMatch(/\[0:0[3-4]\] tone 660 hertz\./);
    expect(transcriptNodes[0]!.data).toMatchObject({ purpose: 'meeting_transcript', meeting_id: m.id });

    // Recording stored as an Ogg Opus attachment in the content-addressed blob store.
    const sha = ended.meeting.audio_attachment_id!;
    expect(sha).toMatch(/^[a-f0-9]{64}$/);
    const blob = join(h.tmp, 'blobs', sha.slice(0, 2), sha.slice(2, 4), sha);
    expect(existsSync(blob)).toBe(true);
    const att = h.db.prepare('SELECT mime, bytes, filename FROM attachments WHERE id = ?').get(sha);
    expect(att).toMatchObject({ mime: 'audio/ogg', filename: `meeting-${m.id}.ogg` });
    const dec = createStreamDecoder('ogg');
    const recorded = dec.push(readFileSync(blob));
    dec.close();
    expect(Math.abs(recorded.length - MEETING_PCM.length)).toBeLessThan(16000 * 0.1);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM meeting_chunks').get()).toEqual({ n: 0 });
    const endNode = agent.nodesIn(thread.id).find((n) => n.kind === 'meeting' && n.content.startsWith('Meeting ended'));
    expect(endNode).toMatchObject({ attachment_ids: [sha] });

    // The notes run: a worker run on the meeting thread seeded with the instructions.
    expect(ended.summary_run_id).toBe(agent.runs[0]!.runId);
    expect(agent.runs[0]).toMatchObject({ threadId: thread.id, trigger: 'worker' });
    expect(agent.runs[0]!.seed[0]!.content).toContain('Its transcript is above');
    expect(agent.runs[0]!.seed[0]!.content).toContain('"Launch sync"');

    await h.jobs.drain();
    expect(speech.meetings.get(m.id)?.summary).toBe('**Summary**: The launch moves to Friday.');
    const mainNode = agent.nodesIn(THREAD_IDS.main).find((n) => n.kind === 'meeting');
    expect(mainNode?.content).toContain('Notes from "Launch sync"');
    expect(mainNode?.data).toEqual({ meeting_id: m.id });

    // Ending again is idempotent; uploads after the end are refused.
    expect(await speech.meetings.end(m.id)).toEqual({
      meeting: speech.meetings.get(m.id),
      summary_run_id: ended.summary_run_id,
    });
    expect(agent.runs.length).toBe(1);
    await expect(speech.meetings.appendAudio(m.id, 5, chunks[0]!, 'audio/ogg')).rejects.toMatchObject({
      code: 'meeting_ended',
      status: 409,
    });
  });

  it('accepts self-contained WAV chunks at any sample rate', async () => {
    const c = setup();
    const m = c.speech.meetings.create({ mode: 'online' });
    expect(m.title).toBeNull();
    expect(c.agent.threads[0]!.title).toMatch(/^Meeting Tue, Dec 8/);
    const pcm48 = concat(
      silence(0.5, 48000),
      tone(1.5, 440, 0.3, 48000),
      silence(1.5, 48000),
      tone(1, 880, 0.3, 48000),
    );
    const step = 48000 * 0.7;
    let seq = 0;
    for (let off = 0; off < pcm48.length; off += step) {
      await c.speech.meetings.appendAudio(m.id, seq++, encodeWav(pcm48.subarray(off, off + step), 48000), 'audio/wav');
    }
    await c.speech.meetings.end(m.id);
    expect(texts(c, m.id)).toEqual(['tone 440 hertz.', 'tone 880 hertz.']);
  });

  it('decodes the MediaRecorder WebM fixture sliced like timeslice chunks', async () => {
    const c = setup({
      engine: { recognize: (_s, i) => ['Let us move the launch to Friday.', 'Agreed.'][i] ?? 'more.' },
    });
    const m = c.speech.meetings.create({ title: 'Webm', mode: 'online' });
    const parts = slices(fixture('meeting.webm'), 6);
    for (const [seq, part] of parts.entries())
      await c.speech.meetings.appendAudio(m.id, seq, part, 'audio/webm;codecs=opus');
    const r = await c.speech.meetings.end(m.id);
    expect(c.engine.calls.transcribe.length).toBeGreaterThanOrEqual(1);
    expect(texts(c, m.id)[0]).toBe('Let us move the launch to Friday.');
    expect(r.summary_run_id).not.toBeNull();
  });

  it('validates uploads: unknown meeting, too far ahead, unsupported or mismatched formats, empty chunks', async () => {
    const c = setup();
    const m = c.speech.meetings.create({ mode: 'in_person' });
    const ogg = oggOf(MEETING_PCM);
    await expect(c.speech.meetings.appendAudio('nope', 0, ogg, 'audio/ogg')).rejects.toThrow(MeetingNotFoundError);
    await expect(c.speech.meetings.appendAudio(m.id, 33, ogg, 'audio/ogg')).rejects.toMatchObject({ code: 'seq_gap' });
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.alloc(16)]);
    await expect(c.speech.meetings.appendAudio(m.id, 0, mp4, 'audio/mp4')).rejects.toThrow(UnsupportedAudioError);
    await expect(c.speech.meetings.appendAudio(m.id, 0, new Uint8Array(0), 'audio/ogg')).rejects.toThrow(
      AudioDecodeError,
    );
    await c.speech.meetings.appendAudio(m.id, 0, ogg.subarray(0, 4000), 'audio/ogg');
    // A chunk that starts a different container conflicts with the meeting's stream.
    await expect(c.speech.meetings.appendAudio(m.id, 1, encodeWav(tone(0.5, 300), 16000), 'audio/wav')).rejects.toThrow(
      UnsupportedAudioError,
    );
    await expect(c.speech.meetings.end('missing')).rejects.toThrow(MeetingNotFoundError);
  });

  it('skips an undecodable chunk and continues once the client restarts its recorder', async () => {
    const c = setup();
    const m = c.speech.meetings.create({ mode: 'online' });
    await expect(c.speech.meetings.appendAudio(m.id, 0, Uint8Array.of(0, 1, 2, 3), 'audio/webm')).rejects.toThrow(
      AudioDecodeError,
    );
    // The bad chunk counts as consumed: the next seq is processed, with a fresh decoder.
    const ack = await c.speech.meetings.appendAudio(m.id, 1, fixture('meeting.webm'), 'audio/webm');
    expect(ack.partial?.duration_ms).toBeGreaterThan(5000);
    await c.speech.meetings.end(m.id);
    expect(texts(c, m.id).length).toBeGreaterThanOrEqual(1);
  });

  it('retries a failed segment once and skips it if it keeps failing', async () => {
    const flaky = setup({ engine: { failTranscribe: (i) => (i === 0 ? new Error('worker crashed') : null) } });
    const m = flaky.speech.meetings.create({ mode: 'online' });
    await flaky.speech.meetings.appendAudio(m.id, 0, oggOf(MEETING_PCM), 'audio/ogg');
    await flaky.speech.meetings.end(m.id);
    expect(texts(flaky, m.id)).toEqual(['tone 440 hertz.', 'tone 660 hertz.', 'tone 880 hertz.']);

    const broken = setup({ engine: { failTranscribe: (i) => (i < 2 ? new Error('boom') : null) } });
    const m2 = broken.speech.meetings.create({ mode: 'online' });
    await broken.speech.meetings.appendAudio(m2.id, 0, oggOf(MEETING_PCM), 'audio/ogg');
    await broken.speech.meetings.end(m2.id);
    expect(texts(broken, m2.id)).toEqual(['tone 660 hertz.', 'tone 880 hertz.']);
    expect(broken.h.logs.some((r) => r.msg === 'meeting segment could not be transcribed')).toBe(true);
  });

  it('resumes after a restart without duplicating transcript segments', async () => {
    const h = harness();
    const agent = new FakeAgent(h.clock);
    const chunks = slices(oggOf(MEETING_PCM), 8);
    const a = setup({ h, agent });
    const m = a.speech.meetings.create({ mode: 'in_person', title: 'Restart' });
    for (let seq = 0; seq < 5; seq++) await a.speech.meetings.appendAudio(m.id, seq, chunks[seq]!, 'audio/ogg');
    const before = texts(a, m.id);
    expect(before.length).toBeGreaterThanOrEqual(1);
    await a.speech.close();

    // A new process: same database, new bus and module.
    const b = setup({ h: restarted(h), agent });
    try {
      for (let seq = 5; seq < chunks.length; seq++) {
        await b.speech.meetings.appendAudio(m.id, seq, chunks[seq]!, 'audio/ogg');
      }
      const r = await b.speech.meetings.end(m.id);
      expect(texts(b, m.id)).toEqual(['tone 440 hertz.', 'tone 660 hertz.', 'tone 880 hertz.']);
      // Only speech after the restart point was recognised again.
      expect(b.engine.calls.transcribe.length).toBe(3 - before.length);
      expect(r.meeting.audio_attachment_id).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await b.speech.close();
      h.cleanup();
    }
  });

  it('ends idle meetings automatically, and sweeps stale ones at startup', async () => {
    const c = setup({ deps: { meetings: { idleEndMs: 60_000, transcriptNodeSeconds: 4 } } });
    const m = c.speech.meetings.create({ mode: 'online' });
    await c.speech.meetings.appendAudio(m.id, 0, oggOf(MEETING_PCM), 'audio/ogg');
    await c.h.clock.advanceAsync(59_000);
    expect(c.speech.meetings.get(m.id)?.ended_at).toBeNull();
    await c.h.clock.advanceAsync(2_000);
    for (let i = 0; i < 20 && c.speech.meetings.get(m.id)?.ended_at === null; i++) await flushPromises();
    expect(c.speech.meetings.get(m.id)?.ended_at).not.toBeNull();
    expect(texts(c, m.id).length).toBe(3);

    // Startup sweep: a meeting left open by a crash, idle longer than the limit.
    const h = harness();
    const agent = new FakeAgent(h.clock);
    const first = setup({ h, agent, deps: { meetings: { idleEndMs: 60_000 } } });
    const stale = first.speech.meetings.create({ mode: 'online' });
    const fresh = first.speech.meetings.create({ mode: 'online' });
    await first.speech.close();
    h.clock.advance(30_000);
    h.db.prepare('UPDATE meetings SET last_audio_at = ? WHERE id = ?').run(h.clock.now(), fresh.id);
    h.clock.advance(40_000);
    const second = setup({
      h: restarted(h),
      agent,
      deps: { sweepOnStart: false, meetings: { idleEndMs: 60_000 } },
    });
    try {
      expect(await second.speech.meetings.sweep()).toEqual([stale.id]);
      expect(second.speech.meetings.get(fresh.id)?.ended_at).toBeNull();
      // Its idle timer was re-armed from the last audio.
      await h.clock.advanceAsync(30_000);
      for (let i = 0; i < 20 && second.speech.meetings.get(fresh.id)?.ended_at === null; i++) await flushPromises();
      expect(second.speech.meetings.get(fresh.id)?.ended_at).not.toBeNull();
      // No speech: no notes run.
      expect(agent.runs.length).toBe(0);
    } finally {
      await second.speech.close();
      h.cleanup();
    }
  });

  it('stores no summary when the notes run fails, and retries while it waits for an approval', async () => {
    const c = setup();
    const m = c.speech.meetings.create({ mode: 'online' });
    await c.speech.meetings.appendAudio(m.id, 0, oggOf(MEETING_PCM), 'audio/ogg');
    const { summary_run_id } = await c.speech.meetings.end(m.id);
    c.agent.outcome = () => ({ status: 'interaction_required', finalText: null });
    await expect(
      c.speech.meetings.handleSummaryJob(
        { meeting_id: m.id, run_id: summary_run_id! },
        { signal: new AbortController().signal },
      ),
    ).rejects.toMatchObject({ name: 'RetryAfterError' });
    c.agent.outcome = () => ({ status: 'error', finalText: null });
    expect(
      await c.speech.meetings.handleSummaryJob(
        { meeting_id: m.id, run_id: summary_run_id! },
        { signal: new AbortController().signal },
      ),
    ).toEqual({ summary: false });
    expect(c.speech.meetings.get(m.id)?.summary).toBeNull();
    expect(c.agent.nodesIn(THREAD_IDS.main)).toEqual([]);
  });

  it('refuses to start a meeting without a speech-to-text model', () => {
    const c = setup({ engine: { available: { stt: false } } });
    expect(() => c.speech.meetings.create({ mode: 'online' })).toThrow(SpeechUnavailableError);
    expect(c.agent.threads).toEqual([]);
  });

  it('lists and searches meetings', async () => {
    const c = setup();
    const a = c.speech.meetings.create({ title: 'Budget review', mode: 'online' });
    c.h.clock.advance(1000);
    const b = c.speech.meetings.create({ title: 'Standup', mode: 'in_person' });
    await c.speech.meetings.appendAudio(b.id, 0, oggOf(MEETING_PCM), 'audio/ogg');
    await c.speech.meetings.end(b.id);
    expect(c.speech.meetings.list().map((m) => m.id)).toEqual([b.id, a.id]);
    expect(c.speech.meetings.list({ query: 'budget' }).map((m) => m.id)).toEqual([a.id]);
    expect(c.speech.meetings.list({ query: '660 hertz' }).map((m) => m.id)).toEqual([b.id]);
    expect(c.speech.meetings.list({ includeOpen: false }).map((m) => m.id)).toEqual([b.id]);
    expect(c.speech.meetings.list({ since: b.started_at }).map((m) => m.id)).toEqual([b.id]);
    expect(c.speech.meetings.list({ query: '100%_' })).toEqual([]);
  });

  it('writes a notes prompt that names the meeting', () => {
    expect(summaryPrompt({ title: 'Q3 plan', mode: 'online' }, 47 * 60_000)).toMatch(
      /^The online meeting "Q3 plan" has ended \(47 min\)\./,
    );
    expect(summaryPrompt({ title: null, mode: 'in_person' }, 65 * 60_000)).toContain(
      'in-person meeting has ended (1 h 05 min)',
    );
  });

  it('rejects a meeting state error with 409 semantics', () => {
    const e = new MeetingStateError('x', 'seq_gap');
    expect(e.status).toBe(409);
  });
});
