import { type BusEvent, Card, CardDraft } from '@opentruffle/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type ApiClient, createApiClient } from '../../src/lib/api.ts';
import { createEventStream } from '../../src/lib/sse.ts';
import { PASSPHRASE } from '../mock/seed.ts';
import { APPROVAL_CARD_ID, APPROVAL_ID } from './fixtures/cards.ts';
import { type HomeMockBackend, startHomeMockBackend } from './mock/server.ts';

/**
 * The Home fake backend through the typed client: every response is parsed by the shared route
 * table's zod schemas, and every fixture card must also be a valid `home_card_upsert` draft, so
 * the screenshot stories render cards the real proactive module could produce.
 */

let mock: HomeMockBackend;
let cookie = '';
let api: ApiClient;

const jarFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const res = await fetch(input, { ...init, headers });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0] ?? '';
  return res;
};

const waitFor = async (pred: () => boolean, ms = 4000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

beforeAll(async () => {
  mock = await startHomeMockBackend({ tokenMs: 1 });
  api = createApiClient({ baseUrl: mock.url, fetch: jarFetch });
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  mock.reset();
  mock.tokenMs = 1;
  cookie = '';
  await api.call('POST /auth/login', { body: { passphrase: PASSPHRASE, device_name: 'test' } });
});

function listen(): { events: BusEvent[]; stop: () => void } {
  const events: BusEvent[] = [];
  const s = createEventStream({ baseUrl: mock.url, fetch: jarFetch, onEvent: (e) => events.push(e) });
  s.start();
  return { events, stop: () => s.stop() };
}

describe('Home fake backend against the shared contract', () => {
  it('serves one valid card of every kind', async () => {
    const { cards } = await api.call('GET /home/cards');
    expect(new Set(cards.map((c) => c.kind))).toEqual(
      new Set([
        'text',
        'media',
        'player',
        'tracker',
        'table',
        'event',
        'tiles',
        'action',
        'approval',
        'link',
        'moodboard',
      ]),
    );
    for (const c of cards) {
      expect(Card.safeParse(c).success).toBe(true);
      const draft = CardDraft.safeParse({ ...c, dedupe_key: c.dedupe_key ?? c.id });
      expect(draft.success, `${c.id}: ${draft.success ? '' : draft.error.message}`).toBe(true);
    }
  });

  it('serves the generated attachments the media cards point at', async () => {
    const { cards } = await api.call('GET /home/cards');
    const media = cards.find((c) => c.kind === 'media')!;
    const id = (media.data.items as { attachment_id: string }[])[0]!.attachment_id;
    const res = await jarFetch(api.attachmentUrl(id, 'thumb'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(String.fromCharCode(...bytes.subarray(1, 4))).toBe('PNG');
  });

  it('dismisses a card and reports the removal', async () => {
    await api.call('POST /home/cards/:id/dismiss', { params: { id: 'card_money' } });
    const { cards } = await api.call('GET /home/cards');
    expect(cards.some((c) => c.id === 'card_money')).toBe(false);
    expect(mock.events.at(-1)).toMatchObject({
      type: 'card.removed',
      payload: { id: 'card_money', reason: 'dismissed' },
    });
    await expect(api.call('POST /home/cards/:id/dismiss', { params: { id: 'card_money' } })).rejects.toMatchObject({
      status: 404,
    });
  });

  it('runs tool actions with each gate outcome', async () => {
    const since = mock.seq;
    const pause = await api.call('POST /home/cards/:id/action', {
      params: { id: 'card_player' },
      body: { action_id: 'pause' },
    });
    expect(pause.status).toBe('done');
    const fresh = () => mock.events.find((e) => e.seq > since && e.type === 'card.upserted');
    await waitFor(() => fresh() !== undefined);
    const upserted = fresh()!.payload as { card: { data: { is_playing: boolean } } };
    expect(upserted.card.data.is_playing).toBe(false);

    const join = await api.call('POST /home/cards/:id/action', {
      params: { id: 'card_review' },
      body: { action_id: 'notes' },
    });
    expect(join).toMatchObject({ status: 'approval_required', approval_id: 'apr_meeting_join' });

    await expect(
      api.call('POST /home/cards/:id/action', { params: { id: 'card_restaurant' }, body: { action_id: 'site' } }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('asks about a card in its own thread and streams the answer', async () => {
    const res = await api.call('POST /home/cards/:id/ask', {
      params: { id: 'card_watchlist' },
      body: { text: 'why did AMD jump?' },
    });
    expect(res.thread_id).toBeGreaterThanOrEqual(10);
    const thread = (await api.call('GET /threads', { query: {} })).threads.find((t) => t.id === res.thread_id);
    expect(thread).toMatchObject({ kind: 'card', card_id: 'card_watchlist' });
    await waitFor(() => !mock.activeRun.has(res.thread_id));
    const { nodes } = await api.call('GET /threads/:id/nodes', { params: { id: res.thread_id }, query: {} });
    expect(nodes[0]).toMatchObject({ role: 'context', data: { purpose: 'card_seed' } });
    expect(nodes.at(-1)?.content).toContain('why did AMD jump?');

    // Asking again reuses the thread.
    const again = await api.call('POST /home/cards/:id/ask', {
      params: { id: 'card_watchlist' },
      body: { text: 'and NVDA?' },
    });
    expect(again.thread_id).toBe(res.thread_id);
  });

  it('decides the card approval, then retires the card', async () => {
    const since = mock.seq;
    const { approval } = await api.call('POST /approvals/:id', {
      params: { id: APPROVAL_ID },
      body: { decision: 'reject', note: 'not yet' },
    });
    expect(approval).toMatchObject({ state: 'rejected', note: 'not yet', card_id: APPROVAL_CARD_ID });
    await waitFor(() => mock.events.some((e) => e.seq > since && e.type === 'card.removed'));
    expect((await api.call('GET /home/cards')).cards.some((c) => c.id === APPROVAL_CARD_ID)).toBe(false);
  });

  it('pushes live tracker updates over SSE', async () => {
    const stream = listen();
    try {
      await waitFor(() => mock.sse.size > 0);
      await jarFetch(`${mock.url}/__mock/home/tick`, { method: 'POST' });
      await waitFor(() => stream.events.some((e) => e.type === 'card.upserted'));
      const e = stream.events.find((x) => x.type === 'card.upserted') as BusEvent<'card.upserted'>;
      expect(e.payload.card.id).toBe('card_delivery');
      expect((e.payload.card.data as { progress: number }).progress).toBeCloseTo(0.74);
    } finally {
      stream.stop();
    }
  });

  it('rejects Home routes without a session', async () => {
    cookie = '';
    await expect(api.call('GET /home/cards')).rejects.toMatchObject({ status: 401 });
  });
});
