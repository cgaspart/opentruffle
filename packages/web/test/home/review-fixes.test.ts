import type { Approval, Card, CardKind } from '@opentruffle/shared';
import { QueryClient } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { qk } from '../../src/lib/query.ts';
import { replayApproval } from '../../src/views/home/approvalReplay.ts';
import type { ActionRunner } from '../../src/views/home/CardActions.tsx';
import { CardBoundary } from '../../src/views/home/CardBoundary.tsx';
import { approvalReview } from '../../src/views/home/cards/ApprovalCard.tsx';
import { EventCard } from '../../src/views/home/cards/EventCard.tsx';
import { TableCard } from '../../src/views/home/cards/TableCard.tsx';
import { TrackerCard } from '../../src/views/home/cards/TrackerCard.tsx';
import {
  calendarTile,
  formatCell,
  formatClock,
  formatEta,
  formatEventTime,
  formatShortDate,
  isValidTime,
  NO_TIME,
} from '../../src/views/home/format.ts';
import { CardJournal, parseCardData, reconcileSnapshot } from '../../src/views/home/model.ts';
import { card } from './fixtures/cards.ts';

const NOW = Date.UTC(2026, 11, 8, 14, 40);
const MIN = 60_000;
/**
 * A valid `Timestamp` (zod's `.int()` stops at Number.MAX_SAFE_INTEGER, so 1e16 itself is
 * rejected) that `Date` cannot represent (past 8.64e15 ms).
 */
const FAR = 9e15;

const runner: ActionRunner = {
  run: () => {},
  pendingId: null,
  confirming: null,
  confirm: () => {},
  cancel: () => {},
  doneId: null,
};

function render<K extends CardKind>(c: Card, Renderer: (p: never) => unknown): string {
  const parsed = parseCardData(c as Card & { kind: K });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return '';
  return renderToString(
    createElement(Renderer as never, { card: c, data: parsed.data, runner, focused: true } as never),
  );
}

describe('times that pass the schema but cannot be shown', () => {
  it('the schema accepts them, Date cannot represent them, and Intl would throw', () => {
    expect(parseCardData({ kind: 'event', data: { title: 'x', starts_at: FAR } }).ok).toBe(true);
    expect(isValidTime(FAR)).toBe(false);
    expect(isValidTime(NOW)).toBe(true);
    expect(() => new Intl.DateTimeFormat('en-US', { month: 'short' }).format(FAR)).toThrow(RangeError);
  });

  it('formatters return a placeholder instead of throwing', () => {
    expect(formatClock(FAR)).toBe(NO_TIME);
    expect(formatShortDate(FAR)).toBe(NO_TIME);
    expect(formatCell(FAR, 'date')).toBe(NO_TIME);
    expect(formatEventTime(FAR, undefined, NOW)).toBe(NO_TIME);
    expect(formatEventTime(FAR, FAR + 1000, NOW)).toBe(NO_TIME);
    expect(calendarTile(FAR)).toBeNull();
    expect(formatEta(FAR, NOW, 'en-US')).toEqual({ big: NO_TIME, small: 'Arrival time unknown', late: false });
  });

  it('a bad end time leaves a good start time readable', () => {
    const start = NOW + 60 * MIN;
    expect(formatEventTime(start, FAR, NOW, 'en-US')).toBe(formatEventTime(start, undefined, NOW, 'en-US'));
  });

  it('renders an event card with an out-of-range starts_at', () => {
    const c = card(NOW, {
      id: 'card_far_event',
      kind: 'event',
      title: 'Far away',
      data: { title: 'Sometime', starts_at: FAR, ends_at: FAR + 1000 },
    });
    const html = render(c, EventCard as never);
    expect(html).toContain('data-testid="event-card"');
    expect(html).toContain(NO_TIME);
  });

  it('renders a tracker card with an eta and a step time out of range', () => {
    const c = card(NOW, {
      id: 'card_far_tracker',
      kind: 'tracker',
      title: 'Parcel',
      data: { status: 'On the way', eta: FAR, steps: [{ label: 'Sent', done: true, at: FAR }] },
    });
    const html = render(c, TrackerCard as never);
    expect(html).toContain('Arrival time unknown');
  });

  it('renders a table card with a date cell out of range', () => {
    const c = card(NOW, {
      id: 'card_far_table',
      kind: 'table',
      title: 'Dates',
      data: { columns: [{ key: 'when', label: 'When', format: 'date' }], rows: [{ when: FAR }] },
    });
    expect(render(c, TableCard as never)).toContain(NO_TIME);
  });
});

describe('CardBoundary', () => {
  it('shows the fallback after a render error and retries when the card changes', () => {
    expect(CardBoundary.getDerivedStateFromError()).toEqual({ failed: true });
    const b = new CardBoundary({ resetKey: 1, fallback: 'broken', children: 'ok' });
    expect(b.render()).toBe('ok');
    b.state = { failed: true };
    expect(b.render()).toBe('broken');
    const setState = vi.spyOn(b, 'setState').mockImplementation(() => {});
    b.componentDidUpdate({ resetKey: 1, fallback: 'broken', children: 'ok' });
    expect(setState).not.toHaveBeenCalled();
    (b as { props: unknown }).props = { resetKey: 2, fallback: 'broken', children: 'ok' };
    b.componentDidUpdate({ resetKey: 1, fallback: 'broken', children: 'ok' });
    expect(setState).toHaveBeenCalledWith({ failed: false });
  });
});

describe('snapshot vs live events', () => {
  const mk = (id: string, updated_at: number, extra: Partial<Card> = {}) =>
    card(NOW, { id, kind: 'text', title: id, updated_at, data: { markdown: id }, ...extra });

  it('a card removed while the snapshot was in flight stays removed', () => {
    const j = new CardJournal(() => NOW);
    const from = j.seq;
    j.remove('a');
    const snap = [mk('a', NOW - MIN), mk('b', NOW - MIN)];
    expect(reconcileSnapshot(snap, j.since(from)).map((c) => c.id)).toEqual(['b']);
  });

  it('keeps the newer copy of a card, whichever side has it', () => {
    const j = new CardJournal(() => NOW);
    const from = j.seq;
    j.upsert(mk('a', NOW, { title: 'live' }));
    j.upsert(mk('c', NOW, { title: 'arrived' }));
    j.upsert(mk('b', NOW - 5 * MIN, { title: 'old event' }));
    const snap = [mk('a', NOW - MIN, { title: 'stale' }), mk('b', NOW - MIN, { title: 'fresh snapshot' })];
    const out = reconcileSnapshot(snap, j.since(from));
    expect(Object.fromEntries(out.map((c) => [c.id, c.title]))).toEqual({
      a: 'live',
      b: 'fresh snapshot',
      c: 'arrived',
    });
  });

  it('ignores what happened before the request started', () => {
    const j = new CardJournal(() => NOW);
    j.remove('a');
    const from = j.seq;
    expect(reconcileSnapshot([mk('a', NOW)], j.since(from)).map((c) => c.id)).toEqual(['a']);
  });

  it('keeps cards being dismissed out', () => {
    expect(reconcileSnapshot([mk('a', NOW), mk('b', NOW)], [], new Set(['a'])).map((c) => c.id)).toEqual(['b']);
  });

  it('answers removedSince and latestSince, and forgets old entries', () => {
    let t = NOW;
    const j = new CardJournal(() => t, 60_000);
    const from = j.seq;
    j.upsert(mk('a', NOW - MIN, { title: 'one' }));
    j.upsert(mk('a', NOW, { title: 'two' }));
    expect(j.latestSince('a', from)?.title).toBe('two');
    expect(j.removedSince('a', from)).toBe(false);
    j.remove('a');
    expect(j.removedSince('a', from)).toBe(true);
    t += 2 * MIN;
    j.remove('z');
    expect(j.since(from).map((e) => e.seq)).toEqual([j.seq]);
  });
});

describe('approval card fallback', () => {
  it('points at the card’s own Convo button, else its thread', () => {
    const nav = {
      type: 'navigate' as const,
      id: 'open',
      label: 'Open in Convo',
      style: 'secondary' as const,
      href: '/convo?node=42',
    };
    expect(approvalReview({ actions: [nav], thread_id: 7 })).toEqual({ label: 'Open in Convo', threadId: null });
    expect(approvalReview({ actions: [], thread_id: 7 })).toEqual({ label: 'Review in Convo', threadId: 7 });
    expect(approvalReview({ actions: [{ ...nav, href: 'https://x.example/convo' }], thread_id: null })).toBeNull();
  });
});

describe('replayApproval', () => {
  const approval = (id: string, state: Approval['state']): Approval => ({
    id,
    run_id: null,
    thread_id: 1,
    node_id: 5,
    card_id: 'card_x',
    tool: 'gmail.work.send_email',
    args: { to: 'ada@studio.example' },
    connection_id: null,
    reason: null,
    reviewer_verdict: null,
    state,
    created_at: NOW,
    decided_at: state === 'pending' ? null : NOW,
  });
  const frame = (seq: number, type: string, a: Approval) =>
    `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify({ approval: a })}\n\n`;

  /** A response whose body sends `chunks` and then stays open, like a live SSE stream. */
  function sse(chunks: string[]): typeof fetch {
    return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          const enc = new TextEncoder();
          for (const c of chunks) ctrl.enqueue(enc.encode(c));
          init?.signal?.addEventListener('abort', () => ctrl.error(new DOMException('aborted', 'AbortError')));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
  }

  it('recovers the approval from the persisted events and caches every approval seen', async () => {
    const qc = new QueryClient();
    const f = sse([
      'retry: 300\n\n',
      frame(3, 'approval.created', approval('apr_other', 'pending')),
      frame(4, 'card.upserted', approval('ignored', 'pending')),
      frame(7, 'approval.created', approval('apr_a', 'pending')),
    ]);
    const a = await replayApproval(qc, 'apr_a', { fetch: f, quietMs: 30 });
    expect(a?.id).toBe('apr_a');
    expect(qc.getQueryData<Approval>(qk.approval('apr_other'))?.state).toBe('pending');
    const url = String((f as unknown as { mock: { calls: [string][] } }).mock.calls[0]![0]);
    expect(url).toBe('/api/events?since=0&types=approval.created%2Capproval.decided');
  });

  it('never turns a cached decision back into pending', async () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.approval('apr_a'), approval('apr_a', 'approved'));
    const a = await replayApproval(qc, 'apr_a', {
      fetch: sse([frame(7, 'approval.created', approval('apr_a', 'pending'))]),
      quietMs: 30,
    });
    expect(a?.state).toBe('approved');
    expect(qc.getQueryData<Approval>(qk.approval('apr_a'))?.state).toBe('approved');
  });

  it('returns null when the events are gone or the request fails', async () => {
    const qc = new QueryClient();
    expect(await replayApproval(qc, 'apr_a', { fetch: sse(['retry: 300\n\n']), quietMs: 30 })).toBeNull();
    const failing = vi.fn(async () => new Response('no', { status: 503 })) as unknown as typeof fetch;
    expect(await replayApproval(qc, 'apr_a', { fetch: failing })).toBeNull();
    const offline = vi.fn(async () => {
      throw new TypeError('offline');
    }) as unknown as typeof fetch;
    expect(await replayApproval(qc, 'apr_a', { fetch: offline })).toBeNull();
  });
});
