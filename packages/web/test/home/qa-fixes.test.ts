import type { Approval, Card, CardKind } from '@opentruffle/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { qk } from '../../src/lib/query.ts';

// DOMPurify needs a DOM, which these server-rendered tests do not have.
vi.mock('../../src/lib/markdown.ts', () => ({
  renderMarkdown: (md: string) => `<p>${md.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p>`,
}));

import { formatRelative, formatSeparator, validTimeZone } from '../../src/lib/time.ts';
import { CardView } from '../../src/views/home/Card.tsx';
import type { ActionRunner } from '../../src/views/home/CardActions.tsx';
import { ApprovalCard } from '../../src/views/home/cards/ApprovalCard.tsx';
import { EventCard } from '../../src/views/home/cards/EventCard.tsx';
import { MoodboardCard } from '../../src/views/home/cards/MoodboardCard.tsx';
import { TilesCard } from '../../src/views/home/cards/TilesCard.tsx';
import { TrackerCard } from '../../src/views/home/cards/TrackerCard.tsx';
import {
  alreadySays,
  approvalArgRows,
  calendarTile,
  dayLabel,
  formatEta,
  formatEventTime,
  formatLongDate,
  formatSpan,
  formatStepTime,
  greeting,
} from '../../src/views/home/format.ts';
import { distribute, estimateHeight, type Placement, placeStable } from '../../src/views/home/layout.ts';
import { bodyRepeatsMarkdown, parseCardData } from '../../src/views/home/model.ts';
import { card } from './fixtures/cards.ts';

/**
 * Regression tests for the Home visual QA findings: times shown in the user's zone, multi-day
 * spans, the briefing card's repeated body, stable card columns and the approval card's text.
 */

const L = 'en-US';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const NYC = 'America/New_York';
const MANILA = 'Asia/Manila';
/** Tuesday 8 December 2026, 9:00 in New York (22:00 in Manila). */
const NOW = Date.UTC(2026, 11, 8, 14, 0);
/** Friday 11 December 2026, 19:00–21:00 in New York (the devworld dinner at The Pergola). */
const DINNER = Date.UTC(2026, 11, 12, 0, 0);
const DINNER_END = DINNER + 2 * HOUR;

const runner: ActionRunner = {
  run: () => {},
  pendingId: null,
  confirming: null,
  confirm: () => {},
  cancel: () => {},
  doneId: null,
} as unknown as ActionRunner;

function render(c: Card, Renderer: unknown, extra: Record<string, unknown> = {}): string {
  const parsed = parseCardData(c as Card & { kind: CardKind });
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return '';
  return renderToString(
    createElement(Renderer as never, { card: c, data: parsed.data, runner, focused: true, ...extra } as never),
  );
}

describe('times in the user’s zone, whatever the browser’s zone is', () => {
  it('formats an event on the configured zone’s wall clock and calendar', () => {
    expect(formatEventTime(DINNER, DINNER_END, NOW, L, NYC)).toBe('Friday 7:00 PM – 9:00 PM');
    expect(calendarTile(DINNER, L, NYC)).toEqual({ month: 'Dec', day: 11 });
    // The same instant, read in a zone 13 hours ahead, is a Saturday morning.
    expect(formatEventTime(DINNER, DINNER_END, NOW, L, MANILA)).toBe('Saturday 8:00 AM – 10:00 AM');
    expect(calendarTile(DINNER, L, MANILA)).toEqual({ month: 'Dec', day: 12 });
  });

  it('labels days by the zone’s midnight', () => {
    // 23:30 on Tuesday in New York is already Wednesday in UTC.
    const lateTuesday = Date.UTC(2026, 11, 9, 4, 30);
    expect(dayLabel(lateTuesday, NOW, L, NYC)).toBe('Today');
    expect(dayLabel(lateTuesday, NOW, L, 'UTC')).toBe('Tomorrow');
    expect(dayLabel(NOW - DAY, NOW, L, NYC)).toBe('Yesterday');
    expect(dayLabel(NOW + 3 * DAY, NOW, L, NYC)).toBe('Friday');
  });

  it('greets by the hour on the user’s clock and dates the header in their zone', () => {
    expect(greeting(NOW, NYC)).toBe('Good morning');
    expect(greeting(NOW, MANILA)).toBe('Hello'); // 22:00 there
    expect(greeting(Date.UTC(2026, 11, 8, 11, 0), MANILA)).toBe('Good evening');
    expect(greeting(Date.UTC(2026, 11, 8, 18, 0), NYC)).toBe('Good afternoon');
    expect(formatLongDate(Date.UTC(2026, 11, 9, 3, 0), L, NYC)).toBe('Tuesday, December 8');
    expect(formatLongDate(Date.UTC(2026, 11, 9, 3, 0), L, MANILA)).toBe('Wednesday, December 9');
  });

  it('stamps card times in the zone', () => {
    const lastNight = Date.UTC(2026, 11, 8, 3, 0); // 22:00 Monday in New York, 11:00 Tuesday in Manila
    expect(formatSeparator(lastNight, NOW, L, NYC)).toBe('Yesterday 10:00 PM');
    expect(formatSeparator(lastNight, NOW, L, MANILA)).toBe('Today 11:00 AM');
    expect(formatRelative(lastNight, NOW, L, NYC)).toBe('Mon');
    expect(formatRelative(lastNight, NOW, L, MANILA)).toBe('11h');
  });

  it('accepts only zones Intl knows', () => {
    expect(validTimeZone(NYC)).toBe(NYC);
    expect(validTimeZone('Mars/Olympus')).toBeUndefined();
    expect(validTimeZone('')).toBeUndefined();
    expect(validTimeZone(undefined)).toBeUndefined();
  });

  it('renders the event card in the zone it is given', () => {
    const c = card(NOW, {
      id: 'card_dinner',
      kind: 'event',
      title: 'Dinner',
      data: { title: 'Dinner with Sam at The Pergola', starts_at: DINNER, ends_at: DINNER_END },
    });
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const html = render(c, EventCard, { timeZone: NYC });
      expect(html).toContain('Friday 7:00 PM – 9:00 PM');
      expect(html).not.toContain('Saturday');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('tracker spans and step times', () => {
  it('counts days past a day instead of ever more hours', () => {
    expect(formatSpan(23 * HOUR + 59 * MIN)).toBe('23 h 59 min');
    expect(formatSpan(DAY)).toBe('1 day');
    expect(formatSpan(DAY + 2 * HOUR + 10 * MIN)).toBe('1 day 2 h');
    expect(formatSpan(95 * HOUR + 47 * MIN)).toBe('4 days');
    expect(formatSpan(96 * HOUR + MIN)).toBe('4 days');
  });

  it('shows an ETA days away as days, with the day and time it arrives', () => {
    const eta = NOW + 96 * HOUR + MIN; // Saturday 9:01 in New York
    expect(formatEta(eta, NOW, L, NYC)).toEqual({ big: '4 days', small: 'Arrives Saturday 9:01 AM', late: false });
  });

  it('dates a step that did not happen today', () => {
    expect(formatStepTime(NOW - 9 * DAY - 3 * HOUR, NOW, L, NYC)).toBe('Nov 29');
    expect(formatStepTime(NOW - DAY + 12 * HOUR, NOW, L, NYC)).toBe('Yesterday 9:00 PM');
    expect(formatStepTime(NOW - HOUR, NOW, L, NYC)).toBe('8:00 AM');
  });

  it('renders the tracker with day-sized countdowns and dated steps', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    try {
      const c = card(NOW, {
        id: 'card_countertop',
        kind: 'tracker',
        title: 'Kitchen countertop',
        data: {
          status: 'Fabrication',
          eta: NOW + 96 * HOUR + MIN,
          steps: [
            { label: 'Templated', done: true, at: NOW - 9 * DAY - 3 * HOUR },
            { label: 'Fabrication', done: false },
          ],
        },
      });
      const html = render(c, TrackerCard, { timeZone: NYC });
      expect(html).toContain('4 days');
      expect(html).not.toMatch(/\d+ h \d+ min/);
      expect(html).toContain('Nov 29');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a text card whose body repeats its Markdown', () => {
  const markdown =
    'That was **The Pergola**, the Italian place.\n\n**Today**\n- 10:00 AM 1:1 with [Priya](https://example.com)';

  it('is recognised, with or without the Markdown in the body', () => {
    expect(bodyRepeatsMarkdown('That was **The Pergola**, the Italian place.', markdown)).toBe(true);
    expect(bodyRepeatsMarkdown('That was The Pergola, the Italian place.', markdown)).toBe(true);
    expect(bodyRepeatsMarkdown('That was The Pergola…', markdown)).toBe(true);
    expect(bodyRepeatsMarkdown('Three things today.', markdown)).toBe(false);
    expect(bodyRepeatsMarkdown(null, markdown)).toBe(false);
    expect(bodyRepeatsMarkdown('Anything', undefined)).toBe(false);
  });

  function shell(c: Card): string {
    const qc = new QueryClient();
    qc.setQueryData(qk.settings, { timezone: NYC, user_name: 'Maya' });
    return renderToString(
      createElement(QueryClientProvider, { client: qc }, createElement(CardView, { card: c, focused: true })),
    );
  }

  it('shows the Markdown once and leaves the repeated body out', () => {
    const briefing = card(NOW, {
      id: 'card_brief',
      kind: 'text',
      title: 'Morning briefing · Tue, Dec 8',
      body: 'That was The Pergola, the Italian place.',
      data: { markdown },
    });
    const html = shell(briefing);
    expect(html).toContain('data-testid="text-card"');
    expect(html).not.toContain('data-testid="card-body"');
    expect(html).not.toContain('**');
    // A body that says something else still shows.
    const other = shell({ ...briefing, body: 'Your day at a glance.' });
    expect(other).toContain('data-testid="card-body"');
  });
});

describe('stable card columns', () => {
  type Item = { id: string; h: number };
  const items = (...ids: string[]): Item[] => ids.map((id) => ({ id, h: 100 + id.charCodeAt(0) }));
  const id = (i: Item) => i.id;
  const h = (i: Item) => i.h;
  const where = (cols: Item[][]) => new Map(cols.flatMap((c, col) => c.map((i) => [i.id, col] as const)));

  it('deals afresh exactly like distribute', () => {
    const list = items('a', 'b', 'c', 'd', 'e', 'f', 'g');
    expect(placeStable(list, 3, id, h).columns).toEqual(distribute(list, 3, h));
  });

  it('keeps every placed card in its column when another arrives first or one leaves', () => {
    const first = placeStable(items('a', 'b', 'c', 'd', 'e', 'f'), 3, id, h);
    const before = where(first.columns);
    // A new top card arrives (greedy re-dealing would shift everything after it).
    const arrived = placeStable(items('z', 'a', 'b', 'c', 'd', 'e', 'f'), 3, id, h, first.placement);
    const after = where(arrived.columns);
    for (const [k, col] of before) expect(after.get(k)).toBe(col);
    expect(distribute(items('z', 'a', 'b', 'c', 'd', 'e', 'f'), 3, h)).not.toEqual(arrived.columns);
    // Inside a column the order still follows the input (score) order.
    for (const col of arrived.columns) {
      const order = items('z', 'a', 'b', 'c', 'd', 'e', 'f').map((i) => i.id);
      expect(col.map((i) => order.indexOf(i.id))).toEqual(
        [...col.map((i) => order.indexOf(i.id))].sort((x, y) => x - y),
      );
    }
    // One leaves: the rest stay put.
    const left = placeStable(items('z', 'a', 'c', 'd', 'e', 'f'), 3, id, h, arrived.placement);
    for (const [k, col] of where(left.columns)) expect(after.get(k)).toBe(col);
  });

  it('re-deals when the column count changes', () => {
    const three = placeStable(items('a', 'b', 'c', 'd'), 3, id, h);
    const two = placeStable(items('a', 'b', 'c', 'd'), 2, id, h, three.placement as Placement);
    expect(two.columns).toEqual(distribute(items('a', 'b', 'c', 'd'), 2, h));
  });

  it('works with card height estimates', () => {
    const cards = ['x', 'y'].map((i) => card(NOW, { id: i, kind: 'text', title: i, data: { markdown: i } }));
    expect(placeStable(cards, 2, (c) => c.id, estimateHeight).columns.flat()).toHaveLength(2);
  });

  it('fills the top row left to right before stacking (two cards never leave a hole between them)', () => {
    const ids = (cols: Item[][]) => cols.map((c) => c.map((i) => i.id));
    // The stagger alone made the third column look shorter than the second.
    expect(ids(distribute(items('a', 'b'), 3, h))).toEqual([['a'], ['b'], []]);
    expect(ids(distribute(items('a', 'b'), 4, h))).toEqual([['a'], ['b'], [], []]);
    expect(ids(distribute(items('a', 'b', 'c', 'd'), 4, h))).toEqual([['a'], ['b'], ['c'], ['d']]);
    expect(ids(placeStable(items('a', 'b'), 3, id, h).columns)).toEqual([['a'], ['b'], []]);
    // The top row follows the score order; after it, the shortest column takes the next card.
    const many = distribute(items('a', 'b', 'c', 'd', 'e'), 3, h);
    expect(many.map((c) => c[0]!.id)).toEqual(['a', 'b', 'c']);
    expect(many.flat()).toHaveLength(5);
    // A card arriving beside placed ones takes the empty column, not the shortest filled one.
    const two = placeStable(items('a', 'b'), 3, id, h);
    const third = placeStable(items('a', 'b', 'c'), 3, id, h, two.placement);
    expect(ids(third.columns)).toEqual([['a'], ['b'], ['c']]);
  });
});

describe('cards with a few images or narrow tiles', () => {
  const board = (n: number, layout: 'collage' | 'grid' = 'collage') =>
    render(
      card(NOW, {
        id: 'board',
        kind: 'moodboard',
        title: 'Board',
        data: { attachment_ids: Array.from({ length: n }, (_, i) => String(i).repeat(64)), layout },
      }),
      MoodboardCard,
      { focused: false },
    );

  it('fills a collage’s grid whatever the number of images (no empty cell beside the last one)', () => {
    for (const n of [3, 4, 5, 6]) {
      const html = board(n);
      expect(html).toContain('data-layout="collage"');
      const cols = Number(/grid-cols-(\d)/.exec(html)![1]);
      const lead = Number(/col-span-(\d)/.exec(html)![1]);
      // The lead takes a square of cells, every other image one.
      expect((lead * lead + n - 1) % cols, `${n} images`).toBe(0);
    }
    // An even grid of four stays two by two.
    expect(board(4, 'grid')).toContain('grid-cols-2');
  });

  it('lets a tile’s note wrap under its change instead of cutting it short', () => {
    const html = render(
      card(NOW, {
        id: 'tiles',
        kind: 'tiles',
        title: 'Training',
        data: {
          tiles: [
            { label: 'Miles', value: '14.2', delta: '+2.1', sublabel: 'this week' },
            { label: 'Long run', value: '11 mi', sublabel: 'Saturday' },
            { label: 'Avg pace', value: '9:34', sublabel: 'per mile' },
          ],
        },
      }),
      TilesCard,
    );
    expect(html).toContain('grid-cols-3');
    expect(html).toMatch(
      /<dd class="[^"]*flex-wrap[^"]*"[^>]*><span[^>]*>.*?\+2\.1<\/span><span[^>]*>this week<\/span>/,
    );
  });

  it('gives a card waiting for a decision an edge that the glass surface cannot override', () => {
    const qc = new QueryClient();
    const html = renderToString(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(CardView, {
          card: card(NOW, {
            id: 'ap',
            kind: 'approval',
            title: 'Send it?',
            data: { approval_id: 'apr_1' },
          }),
        }),
      ),
    );
    // A long unbroken word wraps inside the title instead of widening it past the card.
    expect(html).toMatch(/<h3[^>]*class="[^"]*\[overflow-wrap:anywhere\]/);
    // The amber edge sits on the glass element itself, float included. That it paints (a utility
    // beside `.glass` wins) is checked in the browser, in e2e/home.spec.ts.
    expect(html).toMatch(/class="[^"]*\bglass\b[^"]*shadow-\[0_0_0_1px_var\(--amber\),var\(--shadow-float\)\](?=[ "])/);
  });
});

describe('approval card text', () => {
  it('labels arguments for people and shows amounts as money', () => {
    expect(approvalArgRows({ item: 'oat flat white', pickup_at: '8:30', price_usd: 6.5 }, 6, L)).toEqual([
      ['Item', 'oat flat white'],
      ['Pickup at', '8:30'],
      ['Price', '$6.50'],
    ]);
    expect(approvalArgRows({ total: 12, partySize: 2, rush: true, where: { city: 'Lisbon' } }, 6, L)).toEqual([
      ['Total', '$12.00'],
      ['Party size', '2'],
      ['Rush', 'Yes'],
      ['Where', '{\n  "city": "Lisbon"\n}'],
    ]);
    expect(approvalArgRows('x')).toEqual([['Value', 'x']]);
    expect(approvalArgRows(undefined)).toEqual([]);
  });

  it('knows when the card already says something', () => {
    expect(alreadySays('Approve Tucán order?', 'Tucan order')).toBe(true);
    expect(alreadySays('Payments need approval. From the card “Coffee”.', 'payments need approval')).toBe(true);
    expect(alreadySays('Send the October invoice to Ada?', 'Send email')).toBe(false);
    expect(alreadySays(null, 'x')).toBe(false);
  });

  function renderApproval(c: Card, approval: Approval): string {
    const qc = new QueryClient();
    qc.setQueryData(qk.approval(approval.id), approval);
    const parsed = parseCardData(c as Card & { kind: 'approval' });
    if (!parsed.ok) throw new Error('bad card');
    return renderToString(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(ApprovalCard, { card: c, data: parsed.data, runner, focused: false }),
      ),
    );
  }

  const coffee: Approval = {
    id: 'apr_coffee',
    run_id: null,
    thread_id: -1,
    node_id: null,
    card_id: 'card_coffee',
    tool: 'tucan_order',
    args: { item: 'oat flat white', pickup_at: '8:30', price_usd: 6.5 },
    connection_id: null,
    reason: 'payments need approval',
    reviewer_verdict: null,
    state: 'pending',
    created_at: NOW,
    decided_at: null,
  };

  it('says the tool and the reason once, and formats the arguments', () => {
    const c = card(NOW, {
      id: 'card_approval',
      kind: 'approval',
      title: 'Approve Tucan order?',
      body: 'Payments need approval. From the card “Your usual coffee order”.',
      data: { approval_id: coffee.id },
    });
    const html = renderApproval(c, coffee);
    expect(html).not.toContain('data-testid="approval-card-tool"');
    expect(html).not.toContain('data-testid="approval-card-reason"');
    expect(html).toContain('Pickup at');
    expect(html).toContain('$6.50');
    expect(html).not.toContain('Price usd');
    expect(html).not.toContain('capitalize');
  });

  it('keeps the tool and reason when the card does not say them', () => {
    const c = card(NOW, {
      id: 'card_invoice',
      kind: 'approval',
      title: 'Send the October invoice to Ada?',
      body: 'Ada asked for it this morning.',
      data: { approval_id: 'apr_mail' },
    });
    const html = renderApproval(c, {
      ...coffee,
      id: 'apr_mail',
      tool: 'gmail.work.send_email',
      args: { to: 'ada@studio.example' },
      reason: 'This sends an email from your work account.',
    });
    expect(html).toContain('data-testid="approval-card-tool"');
    expect(html).toContain('Send email');
    expect(html).toContain('This sends an email from your work account.');
  });
});
