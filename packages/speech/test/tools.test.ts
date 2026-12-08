import { join } from 'node:path';
import type { Tool, ToolCtx } from '@opentruffle/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeWav } from '../src/audio/wav.js';
import { createFakeSpeechEngine, createSpeech, type SpeechModule, tools } from '../src/index.js';
import { concat, FakeAgent, type Harness, harness, silence, tone } from './helpers.js';

let ctx: { h: Harness; speech: SpeechModule; list: Tool; read: Tool } | null = null;
afterEach(async () => {
  await ctx?.speech.close();
  ctx?.h.cleanup();
  ctx = null;
});

const toolCtx: ToolCtx = {
  runId: 'run-1',
  threadId: 1,
  trigger: 'user',
  signal: new AbortController().signal,
  progress() {},
};

function setup() {
  const h = harness();
  let n = 0;
  const deps = {
    ...h,
    modelsDir: join(h.tmp, 'models'),
    agent: new FakeAgent(h.clock),
    engine: createFakeSpeechEngine({ recognize: () => `Point number ${++n} was discussed at some length today.` }),
    blobsDir: join(h.tmp, 'blobs'),
    sweepOnStart: false,
  };
  const speech = createSpeech(deps);
  const provider = tools(deps);
  expect(provider.id).toBe('speech');
  const [list, read] = provider.tools({ threadKind: 'main' });
  ctx = { h, speech, list: list!, read: read! };
  return ctx;
}

/** A meeting with `points` separate utterances, ended and summarised. */
async function meetingWith(c: ReturnType<typeof setup>, title: string, points: number) {
  const m = c.speech.meetings.create({ title, mode: 'online' });
  const parts: Float32Array[] = [];
  for (let i = 0; i < points; i++) parts.push(tone(1, 300 + i * 20), silence(1));
  await c.speech.meetings.appendAudio(m.id, 0, encodeWav(concat(...parts), 16000), 'audio/wav');
  c.h.clock.advance(30 * 60_000);
  await c.speech.meetings.end(m.id);
  await c.h.jobs.drain();
  return m;
}

describe('meeting tools', () => {
  it('describes read-only tools with JSON schemas', () => {
    const c = setup();
    expect(c.list.name).toBe('meetings_list');
    expect(c.read.name).toBe('meeting_read');
    expect(c.list.annotations.readOnlyHint).toBe(true);
    expect(c.read.inputSchema).toMatchObject({ type: 'object', required: ['meeting_id'] });
  });

  it('meetings_list lists and filters meetings', async () => {
    const c = setup();
    expect((await c.list.execute({}, toolCtx)).content).toBe('No meetings found.');
    const a = await meetingWith(c, 'Budget review', 2);
    const b = await meetingWith(c, 'Hiring sync', 2);
    const all = await c.list.execute({}, toolCtx);
    expect(all.content.split('\n')[0]).toContain(`${b.id}: Hiring sync, online,`);
    expect(all.content).toContain('(30 min)');
    expect(all.content).toContain('Notes: **Summary**: The launch moves to Friday.');
    const filtered = await c.list.execute({ query: 'budget' }, toolCtx);
    expect((filtered.data as { meetings: { id: string }[] }).meetings.map((m) => m.id)).toEqual([a.id]);
    const bad = await c.list.execute({ limit: 500 }, toolCtx);
    expect(bad.isError).toBe(true);
  });

  it('meeting_read pages through a long transcript and cites the meeting', async () => {
    const c = setup();
    const m = await meetingWith(c, 'Planning', 12);
    const first = await c.read.execute({ meeting_id: m.id, max_chars: 400 }, toolCtx);
    expect(first.content).toContain('Meeting');
    expect(first.content).toContain('Notes:\n**Summary**');
    expect(first.content).toContain('[0:00] Point number 1 was discussed');
    const data = first.data as { segments: unknown[]; next_from_segment: number | null };
    expect(data.segments.length).toBeLessThan(12);
    expect(data.next_from_segment).toBe(data.segments.length);
    expect(first.content).toContain(`from_segment=${data.next_from_segment}`);
    expect(first.citations).toEqual([
      { owner_type: 'meeting', owner_id: m.id, thread_id: m.thread_id, title: 'Planning', occurred_at: m.started_at },
    ]);

    // Follow the pages to the end: every segment appears exactly once.
    const seen: string[] = [];
    let from: number | null = 0;
    for (let i = 0; i < 20 && from !== null; i++) {
      const page = await c.read.execute({ meeting_id: m.id, from_segment: from, max_chars: 400 }, toolCtx);
      const d = page.data as { segments: { text: string }[]; next_from_segment: number | null };
      seen.push(...d.segments.map((s) => s.text));
      from = d.next_from_segment;
    }
    expect(seen.length).toBe(12);
    expect(new Set(seen).size).toBe(12);

    // from_ms reads from a point in time: the segments overlapping it onwards, without the notes.
    const segs = c.speech.meetings.transcript(m.id).segments;
    const late = await c.read.execute({ meeting_id: m.id, from_ms: segs[10]!.start_ms + 1 }, toolCtx);
    expect((late.data as { segments: { text: string }[] }).segments.map((s) => s.text)).toEqual(
      segs.slice(10).map((s) => s.text),
    );
    expect(late.content).not.toContain('Notes:');

    const missing = await c.read.execute({ meeting_id: 'nope' }, toolCtx);
    expect(missing.isError).toBe(true);
    expect((await c.read.execute({}, toolCtx)).isError).toBe(true);
  });

  it('meeting_read pages through segments that touch end to start, one long segment per page', async () => {
    const c = setup();
    const m = c.speech.meetings.create({ title: 'Touching', mode: 'in_person' });
    // Padded VAD segments and TDT tokens touch: each segment ends exactly where the next starts.
    const insert = c.h.db.prepare(
      'INSERT INTO meeting_segments(meeting_id, idx, start_ms, end_ms, text, speaker, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const texts: string[] = [];
    for (let i = 0; i < 6; i++) {
      const text = `Segment ${i}: ${'a long stretch of uninterrupted speech '.repeat(8).trim()}.`;
      texts.push(text);
      insert.run(m.id, i, i * 30_000, (i + 1) * 30_000, text, null, c.h.clock.now());
    }
    const seen: string[] = [];
    let from: number | null = 0;
    let calls = 0;
    for (; calls < 20 && from !== null; calls++) {
      const page = await c.read.execute({ meeting_id: m.id, from_segment: from, max_chars: 200 }, toolCtx);
      const d = page.data as { segments: { text: string }[]; next_from_segment: number | null };
      expect(d.segments.length).toBe(1);
      seen.push(...d.segments.map((s) => s.text));
      from = d.next_from_segment;
    }
    expect(calls).toBe(6);
    expect(seen).toEqual(texts);
  });
});
