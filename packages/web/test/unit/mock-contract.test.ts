import type { BusEvent } from '@opentruffle/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiClient, createApiClient, isApiError } from '../../src/lib/api.ts';
import { createEventStream } from '../../src/lib/sse.ts';
import { PASSPHRASE, RECOVERY_CODES } from '../mock/seed.ts';
import { type MockBackend, startMockBackend } from '../mock/server.ts';

/**
 * Runs the typed API client and the SSE client against the fake backend. Every response goes
 * through the shared route table's zod schemas, so this also keeps the mock honest: if the mock
 * drifts from the contract, the Playwright suite would be testing a fiction.
 */

let mock: MockBackend;
let cookie = '';
let unauthorized: string[] = [];

const jarFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const res = await fetch(input, { ...init, headers });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0] ?? '';
  return res;
};

let api: ApiClient;

const waitFor = async (pred: () => boolean, ms = 4000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

beforeAll(async () => {
  mock = await startMockBackend({ tokenMs: 1 });
  api = createApiClient({ baseUrl: mock.url, fetch: jarFetch, onUnauthorized: (k) => unauthorized.push(k) });
});
afterAll(async () => {
  await mock.close();
});
beforeEach(() => {
  mock.reset();
  mock.tokenMs = 1;
  cookie = '';
  unauthorized = [];
});

async function login() {
  await api.call('POST /auth/login', { body: { passphrase: PASSPHRASE, device_name: 'test' } });
}

describe('mock backend against the shared contract', () => {
  it('reports auth status and rejects session routes without a cookie', async () => {
    expect(await api.call('GET /auth/status')).toMatchObject({ setup_complete: true, authenticated: false });
    await expect(api.call('GET /threads', { query: {} })).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
    expect(unauthorized).toEqual(['GET /threads']);
  });

  it('signs in with the passphrase and rejects a wrong one', async () => {
    const bad = await api
      .call('POST /auth/login', { body: { passphrase: 'nope', device_name: 'test' } })
      .catch((e: unknown) => e);
    expect(isApiError(bad, 401)).toBe(true);
    // A failed sign-in on an open route is not a session expiry.
    expect(unauthorized).toEqual([]);
    await login();
    expect((await api.call('GET /auth/status')).authenticated).toBe(true);
  });

  it('recovers with a code and returns fresh codes', async () => {
    const res = await api.call('POST /auth/recovery', {
      body: { code: RECOVERY_CODES[0]!, new_passphrase: 'a brand new passphrase', device_name: 'test' },
    });
    expect(res.recovery_codes).toHaveLength(10);
    await api.call('POST /auth/login', { body: { passphrase: 'a brand new passphrase', device_name: 'test' } });
  });

  it('lists threads and pages nodes backwards', async () => {
    await login();
    const { threads } = await api.call('GET /threads', { query: { include_hidden: true } });
    expect(threads.map((t) => t.id).sort((a, b) => a - b)).toEqual([-2, -1, 0, 1, 2]);
    expect(threads.find((t) => t.id === 1)?.unread_count).toBe(2);
    const first = await api.call('GET /threads/:id/nodes', { params: { id: 0 }, query: { limit: 50 } });
    expect(first.nodes).toHaveLength(50);
    expect(first.has_more).toBe(true);
    const older = await api.call('GET /threads/:id/nodes', {
      params: { id: 0 },
      query: { limit: 50, before: first.nodes[0]!.id },
    });
    expect(older.has_more).toBe(false);
    expect(older.nodes.at(-1)!.id).toBeLessThan(first.nodes[0]!.id);
  });

  it('streams a reply over SSE and replays from Last-Event-ID', async () => {
    await login();
    // The SSE client drops (and warns about) frames that fail the shared event schemas.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events: BusEvent[] = [];
    const statuses: string[] = [];
    const stream = createEventStream({
      baseUrl: mock.url,
      fetch: jarFetch,
      onEvent: (e) => events.push(e),
      onStatus: (s) => statuses.push(s),
    });
    stream.start();
    await waitFor(() => statuses.includes('open'));
    const sent = await api.call('POST /threads/:id/messages', {
      params: { id: 0 },
      body: { text: 'hello there', attachment_ids: [], mode: 'send' },
    });
    await waitFor(() => events.some((e) => e.type === 'run.status' && e.payload.status === 'ok'));
    stream.stop();

    const types = new Set(events.map((e) => e.type));
    for (const t of ['node.created', 'node.delta', 'node.completed', 'run.status', 'thread.updated']) {
      expect(types.has(t as BusEvent['type'])).toBe(true);
    }
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    const reply = events.find(
      (e) => e.type === 'node.completed' && e.payload.node.kind === 'message' && e.payload.node.role === 'assistant',
    );
    expect(reply?.type === 'node.completed' && reply.payload.node.content).toContain('hello there');
    const user = await api.call('GET /nodes/:id', { params: { id: sent.node_id } });
    expect(user.node.content).toBe('hello there');

    // Replay everything after the first persisted event.
    const replayed: BusEvent[] = [];
    const again = createEventStream({ baseUrl: mock.url, fetch: jarFetch, since: 1, onEvent: (e) => replayed.push(e) });
    again.start();
    await waitFor(() => replayed.length > 0 && again.lastSeq === mock.seq);
    again.stop();
    expect(replayed.every((e) => e.seq > 1)).toBe(true);
    expect(replayed.some((e) => e.type === 'node.delta')).toBe(false);
  });

  it('pauses for an approval and resumes once decided', async () => {
    await login();
    await api.call('POST /threads/:id/messages', {
      params: { id: 0 },
      body: { text: 'Book a table for two', attachment_ids: [], mode: 'send' },
    });
    await waitFor(() => mock.approvals.size === 1);
    const [approval] = [...mock.approvals.values()];
    const decided = await api.call('POST /approvals/:id', {
      params: { id: approval!.id },
      body: { decision: 'approve' },
    });
    expect(decided.approval.state).toBe('approved');
    await waitFor(() => !mock.activeRun.has(0));
    expect(mock.nodes.at(-1)?.content).toContain('OT-5521');
    const again = await api
      .call('POST /approvals/:id', { params: { id: approval!.id }, body: { decision: 'reject' } })
      .catch((e: unknown) => e);
    expect(isApiError(again, 409)).toBe(true);
  });

  it('interrupts a long run', async () => {
    await login();
    mock.tokenMs = 20;
    await api.call('POST /threads/:id/messages', {
      params: { id: 0 },
      body: { text: 'tell me a long story', attachment_ids: [], mode: 'send' },
    });
    await waitFor(() =>
      mock.nodes.some((n) => n.kind === 'message' && n.role === 'assistant' && n.status === 'streaming'),
    );
    await api.call('POST /threads/:id/interrupt', { params: { id: 0 } });
    await waitFor(() => !mock.activeRun.has(0));
    expect(mock.nodes.at(-1)?.status).toBe('interrupted');
  });

  it('searches with highlighted snippets', async () => {
    await login();
    const { hits } = await api.call('GET /search', { query: { q: 'gate code' } });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.snippet).toContain('<mark>');
  });

  it('answers the tool icon lookup every trace makes', async () => {
    await login();
    // A missing route here made the query fail, so each trace that mounted asked again, and a
    // request landing after a session expired signed the page out before a test meant it to.
    expect(await api.call('GET /tools/icons')).toEqual({ icons: {} });
  });

  it('uploads attachments by content hash and transcribes audio', async () => {
    await login();
    const file = new File([new Uint8Array([1, 2, 3])], 'notes.txt', { type: 'text/plain' });
    const [meta] = await api.upload([file]);
    expect(meta?.id).toMatch(/^[a-f0-9]{64}$/);
    expect(meta?.filename).toBe('notes.txt');
    const t = await api.transcribe(new Blob([new Uint8Array(32)], { type: 'audio/webm;codecs=opus' }));
    expect(t.text).toMatch(/Ada/);
  });

  it('marks a thread read, hides and restores it', async () => {
    await login();
    const read = await api.call('POST /threads/:id/read', { params: { id: 1 }, body: {} });
    expect(read.thread.unread_count).toBe(0);
    const hidden = await api.call('POST /threads/:id/hide', { params: { id: 1 } });
    expect(hidden.thread.hidden).toBe(true);
    const restored = await api.call('POST /threads/:id/restore', { params: { id: 1 } });
    expect(restored.thread.hidden).toBe(false);
  });
});
