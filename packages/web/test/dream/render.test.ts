import type { Settings } from '@opentruffle/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { createElement as h, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { qk } from '../../src/lib/query.ts';
import { DreamProgress, VISIBLE_LINES } from '../../src/views/dream/DreamProgress.tsx';
import { dk, type PendingLessons } from '../../src/views/dream/data.ts';
import { EvalBars } from '../../src/views/dream/EvalBars.tsx';
import { galleryItems } from '../../src/views/dream/format.ts';
import { LessonList } from '../../src/views/dream/LessonList.tsx';
import { Orb } from '../../src/views/dream/Orb.tsx';
import { OrbGallery } from '../../src/views/dream/OrbGallery.tsx';
import { BASE_GREY } from '../../src/views/dream/palette.ts';
import { ModeNotice, NowCard } from '../../src/views/dream/StatusPanel.tsx';
import { TonightLessons } from '../../src/views/dream/TonightLessons.tsx';
import { dream, dreamWorld, lesson, promotedGate, rejectedGate, status } from './seed.ts';

/** Server-render a component inside a memory router and a query client (no DOM needed). */
async function render(el: ReactElement, qc: QueryClient = new QueryClient()): Promise<string> {
  const root = createRootRoute({ component: () => el });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/dream'] }) });
  await router.load();
  return renderToStaticMarkup(h(QueryClientProvider, { client: qc }, h(RouterProvider, { router })));
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe('Orb', () => {
  it('paints the palette as CSS variables', async () => {
    const html = await render(h(Orb, { palette: ['#ff0000', '#00ff00'], depth: 10, size: 50 }));
    expect(html).toContain('--orb-size:50px');
    expect(html).toContain('--o1:#ff0000');
    expect(html).toContain('--o2:#00ff00');
    expect(html).toContain('--o3:#ff0000');
    expect(html).not.toContain('data-hollow');
  });

  it('is grey for the base model, hollow or live on request', async () => {
    const base = await render(h(Orb, { palette: null }));
    expect(base).toContain(`--o1:${BASE_GREY[0]}`);
    expect(await render(h(Orb, { palette: null, hollow: true }))).toContain('data-hollow="true"');
    expect(await render(h(Orb, { palette: ['#123456'], live: true }))).toContain('data-live="true"');
  });
});

describe('OrbGallery', () => {
  it('starts at the base orb and marks the active night', async () => {
    const w = dreamWorld(new Date(2026, 11, 8, 12).getTime());
    const items = galleryItems(w.dreams, w.adapters, 'ad4');
    const html = await render(h(OrbGallery, { items, baseActive: false, selected: 'dr2', onSelect: () => {} }));
    expect(count(html, 'data-testid="orb"')).toBe(6);
    expect(html.indexOf('Base model')).toBeLessThan(html.indexOf('dream-orb-dr1'));
    expect(html).toMatch(/aria-label="Dream of [^"]+, active"/);
    expect(count(html, 'aria-current="true"')).toBe(1);
    expect(html).toMatch(/aria-label="Dream of [^"]+, not kept"/);
    expect(html).toMatch(/aria-label="Dream of [^"]+, skipped"/);
    // Rejected and skipped nights are hollow.
    expect(count(html, 'data-hollow="true"')).toBe(2);
  });

  it('marks the base orb active after a reset', async () => {
    const html = await render(h(OrbGallery, { items: [], baseActive: true, selected: null, onSelect: () => {} }));
    expect(html).toContain('aria-label="Base model, active"');
  });
});

describe('LessonList', () => {
  const lessons = [
    lesson({ id: 'a', text: 'Lead with the answer.', category: 'voice', applies_to: [4, 5] }),
    lesson({ id: 'b', text: 'Check the calendar first.', category: 'tool_use', rejected: true }),
    lesson({
      id: 'c',
      text: 'The office moved in March.',
      lint: { ok: false, overlap6: 0, post_moment_hits: ['March'], too_long: false, reasons: ['mentions later facts'] },
    }),
  ];

  it('lists usable lessons with a reject toggle and links to the moment', async () => {
    const html = await render(h(LessonList, { lessons, onToggle: () => {} }));
    expect(count(html, 'data-testid="lesson"')).toBe(2);
    expect(html).toContain('aria-label="Reject lesson: Lead with the answer."');
    expect(html).toContain('aria-label="Restore lesson: Check the calendar first."');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('Also applies to 2 other moments');
    expect(html).toContain('href="/convo?node=1"');
    expect(html).toContain('Tools');
    // Lint-filtered lessons are read-only, behind a disclosure.
    expect(html).toContain('1 lesson filtered out by my checks');
    expect(html).toContain('mentions later facts');
    expect(html).not.toContain('Reject lesson: The office moved in March.');
  });

  it('hides filtered lessons when asked and shows a busy toggle', async () => {
    const html = await render(
      h(LessonList, { lessons, onToggle: () => {}, showFiltered: false, pending: new Set(['a']) }),
    );
    expect(html).not.toContain('filtered out');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Reject lesson: Lead with the answer."/);
  });

  it('says when there is nothing', async () => {
    expect(await render(h(LessonList, { lessons: [], onToggle: () => {}, empty: 'Nothing yet.' }))).toContain(
      'Nothing yet.',
    );
  });
});

describe('EvalBars', () => {
  it('shows the decision and one bar per metric', async () => {
    const html = await render(h(EvalBars, { gate: promotedGate() }));
    expect(html).toContain('Kept: better for you');
    expect(count(html, 'role="img"')).toBe(5);
    expect(html).toContain('aria-label="Preference margin: improved (+0.072 nats/token)"');
    expect(html.indexOf('Personalization')).toBeLessThan(html.indexOf('General knowledge'));
    expect(html).toContain('-0.3 pt');
  });

  it('explains a rejection', async () => {
    const html = await render(h(EvalBars, { gate: rejectedGate() }));
    expect(html).toContain('Not kept');
    expect(html).toContain('gsm8k_gold_ll regressed');
    expect(html).toContain('data-tone="worse"');
  });
});

describe('DreamProgress', () => {
  it('shows the phase, percentage and only the newest lines', async () => {
    const lines = Array.from({ length: 8 }, (_, i) => ({
      key: i,
      text: `line ${i}`,
      phase: 'training' as const,
      at: i,
    }));
    const html = await render(h(DreamProgress, { phase: 'training', pct: 41.6, lines }));
    expect(html).toContain('Thinking through what matters most to you');
    expect(html).toContain('42%');
    expect(html).toContain('aria-valuenow="42"');
    expect(count(html, '<li')).toBe(VISIBLE_LINES);
    expect(html).not.toContain('line 2<');
    expect(html).toContain('line 7');
  });
});

describe('status', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('explains insights-only mode with the smoke-test reason', async () => {
    const html = await render(
      h(ModeNotice, { status: status({ mode: 'insights_only', mode_reason: 'FLA kernel failed' }) }),
    );
    expect(html).toContain('Dreaming in insights-only mode');
    expect(html).toContain('FLA kernel failed');
    expect(await render(h(ModeNotice, { status: status() }))).toBe('');
  });

  it('shows training progress with back-by and Wake', async () => {
    const current = dream({ id: 'dr6', night: '2026-12-08', status: 'training' });
    const html = await render(
      h(NowCard, {
        status: status({ current, phase: 'training', pct: 10, back_by: new Date(2026, 11, 9, 5, 40).getTime() }),
        settings: undefined,
        latest: null,
      }),
    );
    expect(html).toContain('Dreaming — back by');
    expect(html).toContain('Wake up');
    expect(html).toContain('10%');
    expect(html).toContain('data-testid="dream-phase">Dreaming<');
  });

  it('says it is getting ready while gathering lessons', async () => {
    const current = dream({ id: 'dr6', night: '2026-12-08', status: 'generating' });
    const html = await render(
      h(NowCard, { status: status({ current, phase: 'generating', pct: 4 }), settings: undefined, latest: null }),
    );
    expect(html).toContain('4%');
    expect(html).toContain('Getting ready to dream');
  });

  it('rests with the latest summary, the window and Dream now', async () => {
    const html = await render(
      h(NowCard, {
        status: status({ pending_lessons: 1, next_window_start: Date.now() + 3_600_000 }),
        settings: { window: ['01:00', '07:00'], duration: 'regular', review_before: false, enabled: true },
        latest: dream({ id: 'x', night: '2026-12-07', summary: 'I’ll be brief.' }),
      }),
    );
    expect(html).toContain('I’ll be brief.');
    expect(html).toContain('Next dream');
    expect(html).toContain('1 lesson gathered for the next dream.');
    expect(html).toContain('Dream now');
  });

  it('shows the next dream and the window in the box’s time zone, so they agree', async () => {
    // 2026-12-09T06:00Z opens a 01:00–07:00 window in New York (2:00 PM in Manila).
    const props = {
      status: status({ next_window_start: Date.UTC(2026, 11, 9, 6, 0) }),
      settings: {
        window: ['01:00', '07:00'] as [string, string],
        duration: 'regular' as const,
        review_before: false,
        enabled: true,
      },
      latest: null,
    };
    const inZone = async (timezone: string) => {
      const qc = new QueryClient();
      qc.setQueryData(qk.settings, { timezone } as Settings);
      return render(h(NowCard, props), qc);
    };
    // The evening before (only the clock is faked: the card reads `Date.now()`).
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 9, 2, 30));
    const ny = await inZone('America/New_York');
    expect(ny).toMatch(/Next dream \w+ at 1:00\sAM/);
    expect(ny).toMatch(/I dream between 1:00\sAM and 7:00\sAM/);
    const manila = await inZone('Asia/Manila');
    expect(manila).toMatch(/Next dream \w+ at 2:00\sPM/);
    // The window is the box's wall-clock time as set, never shifted through a zone.
    expect(manila).toMatch(/I dream between 1:00\sAM and 7:00\sAM/);
    // An hour into the window the server still reports its start: the card says it is open.
    vi.setSystemTime(Date.UTC(2026, 11, 9, 7, 0));
    const open = await inZone('America/New_York');
    expect(open).toMatch(/Dream window open since 1:00\sAM/);
    expect(open).not.toContain('Next dream');
  });

  it('offers no Dream now while the profile disables Dream', async () => {
    const html = await render(
      h(NowCard, { status: status({ mode: 'disabled_profile' }), settings: undefined, latest: null }),
    );
    expect(html).not.toContain('Dream now');
    expect(html).not.toContain('Next dream');
  });

  it('asks for review while lessons wait', async () => {
    const current = dream({ id: 'dr6', night: '2026-12-08', status: 'awaiting_review' });
    const html = await render(h(NowCard, { status: status({ current }), settings: undefined, latest: null }));
    expect(html).toContain('Tonight’s lessons are waiting for you');
  });
});

describe('TonightLessons', () => {
  it('lists the pending lessons and counts the kept ones', async () => {
    const qc = new QueryClient();
    qc.setQueryData<PendingLessons>(dk.pending, {
      lessons: [
        lesson({ id: 'p1', text: 'One' }),
        lesson({ id: 'p2', text: 'Two', rejected: true }),
        lesson({
          id: 'p3',
          text: 'Filtered',
          lint: {
            ok: false,
            overlap6: 0.4,
            post_moment_hits: [],
            too_long: false,
            reasons: ['too close to the answer'],
          },
        }),
      ],
    });
    const html = await render(h(TonightLessons, { awaitingReview: true }), qc);
    expect(html).toContain('Tonight’s lessons');
    expect(html).toContain('1 of 2 kept');
    expect(html).toContain('ready for your review');
    expect(count(html, 'data-testid="lesson"')).toBe(2);
    expect(html).not.toContain('Filtered');
  });
});
