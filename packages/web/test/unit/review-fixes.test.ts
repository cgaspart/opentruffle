import type { MeetingAudioAck } from '@opentruffle/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../../src/lib/api.ts';
import { safeRedirect } from '../../src/lib/auth.ts';
import type { NodesData } from '../../src/lib/convo-cache.ts';
import { applyEvent } from '../../src/lib/events.ts';
import { isAllowedClass, isHttpUrl, isLocalImageSrc, renderImageToken } from '../../src/lib/markdown.ts';
import {
  type ActiveMeeting,
  createMeetingStore,
  type MeetingDeps,
  MeetingUnsupportedError,
  mergeTranscript,
  normalizeMeeting,
} from '../../src/lib/meeting.ts';
import { resolveNavigate } from '../../src/lib/push-payload.ts';
import { createQueryClient, qk } from '../../src/lib/query.ts';
import { shouldAutoSpeak, speechText } from '../../src/lib/speech.ts';
import { createEventStream } from '../../src/lib/sse.ts';
import { useStreamStore } from '../../src/lib/stores.ts';
import type { AudioSource, Recording } from '../../src/lib/voice.ts';
import { buildRows, nearestRowIndex } from '../../src/views/convo/grouping.ts';
import { node } from './helpers.ts';

describe('markdown policy for untrusted replies', () => {
  it('auto-loads only same-origin attachment images', () => {
    expect(isLocalImageSrc(`/api/attachments/${'a'.repeat(64)}`)).toBe(true);
    expect(isLocalImageSrc(`/api/attachments/${'a'.repeat(64)}/thumb`)).toBe(true);
    expect(isLocalImageSrc('https://attacker.example/x.png?d=secret')).toBe(false);
    expect(isLocalImageSrc('/api/attachments/../auth/logout')).toBe(false);
    expect(isLocalImageSrc('//attacker.example/api/attachments/a')).toBe(false);
  });

  it('turns a remote markdown image into a link that needs a click', () => {
    const html = renderImageToken({ href: 'https://attacker.example/?d=<secret>', title: null, text: 'chart' });
    expect(html).not.toContain('<img');
    expect(html).toContain('<a href="https://attacker.example/?d=&lt;secret&gt;"');
    expect(html).toContain('Image: chart');
    expect(renderImageToken({ href: 'javascript:alert(1)', title: null, text: 'x"y' })).toBe('x&quot;y');
    const local = renderImageToken({ href: `/api/attachments/${'b'.repeat(64)}`, title: 'T', text: 'receipt' });
    expect(local).toMatch(/^<img src="\/api\/attachments\/b+" alt="receipt" title="T">$/);
  });

  it('keeps class only as a code language', () => {
    expect(isAllowedClass('code', 'language-ts')).toBe(true);
    expect(isAllowedClass('CODE', 'language-c++')).toBe(true);
    expect(isAllowedClass('div', 'language-ts')).toBe(false);
    expect(isAllowedClass('code', 'fixed inset-0 z-50')).toBe(false);
    expect(isAllowedClass('code', 'language-ts fixed')).toBe(false);
  });

  it('accepts only http(s) outbound links', () => {
    expect(isHttpUrl('https://example.org/a')).toBe(true);
    expect(isHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isHttpUrl('data:text/html,x')).toBe(false);
  });
});

describe('speech', () => {
  it('reads prose, not markup', () => {
    const md = [
      '# Plan',
      'Here is **the plan** with a [link](https://x.y) and `code`.',
      '```ts',
      'const secret = 1;',
      '```',
      '- first item',
      '1. second item',
      '> quoted',
      'See https://example.org for more.',
      '![a chart](https://x.y/c.png)',
    ].join('\n');
    const out = speechText(md);
    expect(out).toBe(
      'Plan\nHere is the plan with a link and code.\nfirst item\nsecond item\nquoted\nSee for more.\na chart',
    );
    expect(out).not.toContain('secret');
  });

  it('cuts long replies at a sentence and respects the TTS limit', () => {
    const long = 'One sentence here. '.repeat(1000);
    const out = speechText(long, 100);
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith('.')).toBe(true);
  });

  it('speaks fresh, completed assistant messages in the thread on screen', () => {
    const now = 1_000_000_000;
    const reply = node({ thread_id: 3, role: 'assistant', content: 'Hi', created_at: now - 1000 });
    expect(shouldAutoSpeak(reply, 3, now)).toBe(true);
    expect(shouldAutoSpeak(reply, 4, now)).toBe(false);
    expect(shouldAutoSpeak({ ...reply, status: 'error' }, 3, now)).toBe(false);
    expect(shouldAutoSpeak({ ...reply, role: 'user' }, 3, now)).toBe(false);
    expect(shouldAutoSpeak({ ...reply, created_at: now - 3_600_000 }, 3, now)).toBe(false);
  });
});

describe('grouping: run outcomes and jump targets', () => {
  const user = node({ id: 10, role: 'user', content: 'q' });

  it('says so when a run ended without a reply', () => {
    const rows = buildRows([user], { failedRun: { runId: 'r1', status: 'timeout', error: null } });
    expect(rows.at(-1)).toMatchObject({ kind: 'run_status', runId: 'r1', status: 'timeout' });
    const answered = buildRows(
      [user, node({ id: 11, role: 'assistant', run_id: 'r1', status: 'error', content: 'partial' })],
      { failedRun: { runId: 'r1', status: 'error', error: 'x' } },
    );
    expect(answered.some((r) => r.kind === 'run_status')).toBe(false);
  });

  it('finds the nearest row for nodes without one', () => {
    const nodes = [
      node({ id: 10, role: 'user', content: 'a' }),
      node({ id: 12, role: 'context', kind: 'context_item', data: { purpose: 'recall' } }),
      node({ id: 14, role: 'assistant', run_id: 'r', kind: 'tool_call' }),
      node({ id: 15, role: 'assistant', run_id: 'r', content: 'b' }),
    ];
    const rows = buildRows(nodes).filter((r) => r.kind !== 'separator');
    expect(rows.map((r) => r.kind)).toEqual(['user', 'assistant']);
    expect(nearestRowIndex(rows, 12)).toBe(0);
    expect(nearestRowIndex(rows, 14)).toBe(1);
    expect(nearestRowIndex([], 3)).toBe(-1);
  });
});

// ---------------------------------------------------------------------------
// Meeting recorder
// ---------------------------------------------------------------------------

function fakeRecording(): Recording & { chunk(b?: Blob): void; resumed: number; onChunk?: (b: Blob) => void } {
  let paused = false;
  const r = {
    resumed: 0,
    onChunk: undefined as ((b: Blob) => void) | undefined,
    levels: () => [],
    elapsed: () => 1000,
    get paused() {
      return paused;
    },
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      r.resumed += 1;
    },
    stop: async () => {
      r.chunk();
      return new Blob([]);
    },
    cancel: vi.fn(),
    chunk: (b: Blob = new Blob(['x'], { type: 'audio/webm' })) => r.onChunk?.(b),
  };
  return r;
}

function harness(o: { saved?: ActiveMeeting | null; supported?: boolean; failUploads?: number } = {}) {
  let saved: ActiveMeeting | null = o.saved ?? null;
  const recorders: ReturnType<typeof fakeRecording>[] = [];
  const uploads: { id: string; seq: number }[] = [];
  let failures = o.failUploads ?? 0;
  const released = vi.fn();
  const deps: MeetingDeps = {
    supported: () => o.supported ?? true,
    acquire: vi.fn(async (): Promise<AudioSource> => ({ stream: {} as MediaStream, release: released })),
    record: vi.fn(async (_s, onChunk) => {
      const r = fakeRecording();
      r.onChunk = onChunk;
      recorders.push(r);
      return r;
    }),
    create: vi.fn(async () => ({ id: 'mtg_1', thread_id: 12, started_at: 5 })),
    upload: vi.fn(async (id: string, seq: number): Promise<MeetingAudioAck> => {
      if (failures > 0) {
        failures -= 1;
        throw new ApiRequestError(0, 'network', 'offline');
      }
      uploads.push({ id, seq });
      return { seq, partial: { text: `heard ${seq}`, segments: [] } };
    }),
    end: vi.fn(async () => {}),
    load: () => saved,
    save: (m) => {
      saved = m;
    },
    onUploadError: vi.fn(),
    onSourceEnded: vi.fn(),
    sleep: async () => {},
  };
  const store = createMeetingStore(deps);
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { store, deps, recorders, uploads, released, saved: () => saved, flush };
}

describe('meeting recorder', () => {
  it('records, keeps one recorder across pause/resume, and saves the next seq', async () => {
    const h = harness();
    await h.store.getState().start('in_person');
    expect(h.store.getState().phase).toBe('recording');
    h.recorders[0]!.chunk();
    h.store.getState().pause();
    await h.store.getState().record();
    h.recorders[0]!.chunk();
    await h.flush();
    expect(h.recorders).toHaveLength(1);
    expect(h.recorders[0]!.resumed).toBe(1);
    expect(h.uploads.map((u) => u.seq)).toEqual([0, 1]);
    expect(h.saved()).toMatchObject({ id: 'mtg_1', mode: 'in_person', next_seq: 2 });
    expect(h.store.getState().transcript).toBe('heard 0 heard 1');
  });

  it('continues the seq stream after a reload instead of restarting at 0', async () => {
    const h = harness({
      saved: { id: 'mtg_9', thread_id: 4, mode: 'online', started_at: 1, next_seq: 7, recorded_ms: 60_000 },
    });
    expect(h.store.getState()).toMatchObject({ phase: 'paused', meeting: { id: 'mtg_9', next_seq: 7 } });
    expect(h.store.getState().elapsed()).toBe(60_000);
    await h.store.getState().record();
    expect(h.deps.acquire).toHaveBeenCalledWith('online', expect.any(Function));
    h.recorders[0]!.chunk();
    await h.flush();
    expect(h.uploads).toEqual([{ id: 'mtg_9', seq: 7 }]);
    expect(h.saved()?.next_seq).toBe(8);
  });

  it('ignores a second start or record while one is starting', async () => {
    const h = harness();
    const first = h.store.getState().start('in_person');
    await expect(h.store.getState().start('in_person')).rejects.toThrow(/already running/);
    await first;
    await Promise.all([h.store.getState().record(), h.store.getState().record()]);
    expect(h.deps.acquire).toHaveBeenCalledTimes(1);
    expect(h.recorders).toHaveLength(1);
  });

  it('refuses up front where only unsupported containers can be recorded', async () => {
    const h = harness({ supported: false });
    await expect(h.store.getState().start('in_person')).rejects.toBeInstanceOf(MeetingUnsupportedError);
    expect(h.deps.acquire).not.toHaveBeenCalled();
    expect(h.deps.create).not.toHaveBeenCalled();
    expect(h.store.getState().phase).toBe('idle');
  });

  it('releases the capture when the meeting cannot be created', async () => {
    const h = harness();
    vi.mocked(h.deps.create).mockRejectedValueOnce(new Error('box down'));
    await expect(h.store.getState().start('online')).rejects.toThrow('box down');
    expect(h.released).toHaveBeenCalled();
    expect(h.store.getState()).toMatchObject({ phase: 'idle', meeting: null });
  });

  it('retries transient upload failures, then ends after the last chunk is saved', async () => {
    const h = harness({ failUploads: 2 });
    await h.store.getState().start('in_person');
    h.recorders[0]!.chunk();
    await h.store.getState().end();
    expect(h.uploads.map((u) => u.seq)).toEqual([0, 1]);
    expect(h.deps.onUploadError).not.toHaveBeenCalled();
    expect(h.deps.end).toHaveBeenCalledWith('mtg_1');
    expect(h.saved()).toBeNull();
    expect(h.store.getState()).toMatchObject({ phase: 'idle', meeting: null, transcript: '' });
  });

  it('pauses when the shared tab stops sharing', async () => {
    const h = harness();
    await h.store.getState().start('online');
    const onEnded = vi.mocked(h.deps.acquire).mock.calls[0]![1];
    onEnded();
    expect(h.store.getState().phase).toBe('paused');
    expect(h.deps.onSourceEnded).toHaveBeenCalled();
    await h.store.getState().record();
    expect(h.recorders).toHaveLength(2);
  });

  it('normalizes saved meetings and merges partial transcripts', () => {
    expect(normalizeMeeting({ id: 'm', thread_id: 3, started_at: 2, autostart: true })).toEqual({
      id: 'm',
      thread_id: 3,
      mode: 'in_person',
      started_at: 2,
      next_seq: 0,
      recorded_ms: 0,
    });
    expect(normalizeMeeting({ id: '' })).toBeNull();
    expect(mergeTranscript('', ' hello ')).toBe('hello');
    expect(mergeTranscript('hello', 'hello there')).toBe('hello there');
    expect(mergeTranscript('hello', 'again')).toBe('hello again');
  });
});

describe('Wave 1 review regressions (web)', () => {
  it('resolveNavigate blocks opaque-path / non-http(s) / double-slash open redirects', () => {
    const origin = 'https://box.local';
    expect(resolveNavigate('foo:@evil.com/phish', origin)).toBe(`${origin}/`);
    expect(resolveNavigate('javascript:alert(1)', origin)).toBe(`${origin}/`);
    expect(resolveNavigate('data:text/html,<script>1</script>', origin)).toBe(`${origin}/`);
    expect(resolveNavigate('https://evil.example//evil.com/phish', origin)).toBe(`${origin}/`);
    expect(resolveNavigate('https://other.local/convo/3?a=1#b', origin)).toBe(`${origin}/convo/3?a=1#b`);
  });

  it('safeRedirect blocks backslash and protocol-relative open redirects', () => {
    expect(safeRedirect('/\\evil.com')).toBe('/');
    expect(safeRedirect('//evil.com')).toBe('/');
    expect(safeRedirect('/login?redirect=/convo')).toBe('/');
    expect(safeRedirect('/convo/3?x=1#top')).toBe('/convo/3?x=1#top');
  });

  it('keeps approval queries cached indefinitely until logout', () => {
    const qc = createQueryClient();
    expect(qc.getQueryDefaults(['approval']).gcTime).toBe(Number.POSITIVE_INFINITY);
  });

  it('preserves exponential backoff even when server sends a small retry hint', async () => {
    const delays: number[] = [];
    const pending: (() => void)[] = [];
    let call = 0;
    const enc = new TextEncoder();
    const fakeFetch = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode('retry: 10\n\n'));
            c.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(null, { status: 503 });
    }) as unknown as typeof globalThis.fetch;
    const s = createEventStream({
      fetch: fakeFetch,
      onEvent: () => {},
      backoff: [100, 1000, 2000],
      random: () => 0.5,
      setTimeout: (fn, ms) => {
        delays.push(ms);
        pending.push(fn);
      },
      clearTimeout: () => {},
    });
    s.start();
    await new Promise((r) => setTimeout(r, 10));
    pending.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    pending.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    // First retry clamped to >= 500ms, subsequent retries honor exponential backoff (>= 1000, 2000).
    expect(delays).toEqual([500, 1000, 2000]);
    s.stop();
  });

  it('clears stream buffer on terminal node.updated and never downgrades a completed node', () => {
    const qc = createQueryClient();
    useStreamStore.getState().clearAll();
    const streaming = node({ id: 50, role: 'assistant', status: 'streaming', content: '' });
    qc.setQueryData<NodesData>(qk.nodes(0), { pages: [{ nodes: [streaming], has_more: false }], pageParams: [null] });
    useStreamStore.getState().append(50, 'text', 'partial');
    applyEvent(qc, {
      seq: 1,
      ts: 0,
      type: 'node.updated',
      payload: { node: { ...streaming, status: 'ok', content: 'final' } },
    });
    expect(useStreamStore.getState().buffers[50]).toBeUndefined();
    expect(qc.getQueryData<NodesData>(qk.nodes(0))!.pages[0]!.nodes[0]!.status).toBe('ok');

    // A stale streaming update must not downgrade the completed node.
    applyEvent(qc, {
      seq: 2,
      ts: 0,
      type: 'node.updated',
      payload: { node: { ...streaming, status: 'streaming', content: 'stale' } },
    });
    const stored = qc.getQueryData<NodesData>(qk.nodes(0))!.pages[0]!.nodes[0]!;
    expect(stored.status).toBe('ok');
    expect(stored.content).toBe('final');
  });
});
