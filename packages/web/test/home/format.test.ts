import { describe, expect, it } from 'vitest';
import {
  appLabel,
  deltaTone,
  eventCountdown,
  formatCell,
  formatEta,
  formatEventTime,
  formatSpan,
  hostOf,
  hueOf,
  initials,
  toneClass,
} from '../../src/views/home/format.ts';
import {
  COLUMN_GAP,
  columnCount,
  distribute,
  driftFor,
  estimateHeight,
  staggerFor,
} from '../../src/views/home/layout.ts';
import { classifyHref, classifyImage } from '../../src/views/home/links.ts';
import { fixtureCards } from './fixtures/cards.ts';

const L = 'en-US';
const MIN = 60_000;
// Local times, so day labels work in any test timezone.
const at = (h: number, m = 0, day = 8) => new Date(2026, 11, day, h, m).getTime();

describe('table cells', () => {
  it('formats by column format', () => {
    expect(formatCell(168.42, 'currency', {}, L)).toBe('$168.42');
    expect(formatCell(701.5, 'currency', { currency: 'EUR' }, L)).toBe('€701.50');
    expect(formatCell(0.034, 'percent', {}, L)).toBe('3.4%');
    expect(formatCell(0.034, 'delta', {}, L)).toBe('+3.4%');
    expect(formatCell(-0.021, 'delta', {}, L)).toBe('-2.1%');
    expect(formatCell(0, 'delta', {}, L)).toBe('0%');
    expect(formatCell(1234.567, 'number', {}, L)).toBe('1,234.57');
    expect(formatCell(Date.UTC(2026, 11, 8, 12), 'date', {}, L)).toBe('Dec 8');
  });

  it('passes preformatted strings through and handles blanks', () => {
    expect(formatCell('+2.1%', 'delta', {}, L)).toBe('+2.1%');
    expect(formatCell('AMD', undefined, {}, L)).toBe('AMD');
    expect(formatCell('12.5', 'currency', {}, L)).toBe('$12.50');
    expect(formatCell(null, 'number', {}, L)).toBe('—');
    expect(formatCell('', 'text', {}, L)).toBe('—');
    expect(formatCell(true, 'text', {}, L)).toBe('Yes');
    expect(formatCell({ a: 1 }, 'text', {}, L)).toBe('{"a":1}');
  });

  it('reads the direction of a delta', () => {
    expect(deltaTone(0.2)).toBe('up');
    expect(deltaTone(-1)).toBe('down');
    expect(deltaTone(0)).toBe('flat');
    expect(deltaTone('+€1,200')).toBe('up');
    expect(deltaTone('−€42')).toBe('down');
    expect(deltaTone('-3')).toBe('down');
    expect(deltaTone('steady')).toBe('flat');
    expect(toneClass('up')).toBe('text-go');
    expect(toneClass('down')).toBe('text-stop');
  });
});

describe('times', () => {
  it('describes event times relative to today', () => {
    const now = at(10);
    expect(formatEventTime(at(15), at(15, 45), now, L)).toBe('Today 3:00 PM – 3:45 PM');
    expect(formatEventTime(at(9, 0, 9), undefined, now, L)).toBe('Tomorrow 9:00 AM');
    expect(formatEventTime(at(18, 0, 11), at(9, 0, 12), now, L)).toBe('Friday 6:00 PM – Saturday 9:00 AM');
  });

  it('counts down to events', () => {
    const now = at(14, 40);
    expect(eventCountdown(at(15), at(15, 45), now)).toBe('Starts in 20 min');
    expect(eventCountdown(at(14), at(15), now)).toBe('Happening now');
    expect(eventCountdown(at(18), undefined, now)).toBe('In 3 h 20 min');
    expect(eventCountdown(at(9, 0, 10), undefined, now)).toBeNull();
    expect(eventCountdown(at(9), at(10), now)).toBeNull();
  });

  it('formats spans and ETAs', () => {
    expect(formatSpan(30_000)).toBe('under a minute');
    expect(formatSpan(12 * MIN)).toBe('12 min');
    expect(formatSpan(60 * MIN)).toBe('1 h');
    expect(formatSpan(65 * MIN)).toBe('1 h 5 min');
    const now = at(19, 30);
    expect(formatEta(at(19, 42), now, L)).toEqual({ big: '12 min', small: 'Arrives 7:42 PM', late: false });
    expect(formatEta(now + 30_000, now, L).big).toBe('Now');
    expect(formatEta(at(19, 20), now, L)).toEqual({ big: '7:20 PM', small: 'Expected 10 min ago', late: true });
    expect(formatEta(at(9, 0, 9), now, L).small).toBe('Arrives Tomorrow 9:00 AM');
  });
});

describe('labels', () => {
  it('makes initials, hosts, hues and app names', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('marguerite.dubois@studio.example')).toBe('MD');
    expect(initials('Priya')).toBe('P');
    expect(initials('  ')).toBe('?');
    expect(hostOf('https://www.example.com/x')).toBe('example.com');
    expect(hostOf('nope')).toBeNull();
    expect(hueOf('ada')).toBe(hueOf('ada'));
    expect(hueOf('ada')).toBeGreaterThanOrEqual(0);
    expect(hueOf('ada')).toBeLessThan(360);
    expect(appLabel('spotify')).toBe('Spotify');
    expect(appLabel('github')).toBe('GitHub');
    expect(appLabel('home_assistant')).toBe('Home assistant');
    // Bundle ids are named by their last part, never shown raw.
    expect(appLabel('dev.opentruffle.gmail')).toBe('Gmail');
    expect(appLabel('dev.opentruffle.gcal')).toBe('Google Calendar');
    expect(appLabel('gcal')).toBe('Google Calendar');
    expect(appLabel('slack')).toBe('Slack');
  });
});

describe('links', () => {
  it('routes in-app paths through the router', () => {
    expect(classifyHref('/convo?node=123')).toEqual({
      kind: 'route',
      path: '/convo',
      search: { node: '123' },
      hash: '',
    });
    expect(classifyHref('/settings/system#updates')).toEqual({
      kind: 'route',
      path: '/settings/system',
      search: {},
      hash: 'updates',
    });
  });

  it('opens box pages and websites in a new tab', () => {
    expect(classifyHref('/api/browser/vnc?profile=x')).toEqual({ kind: 'server', url: '/api/browser/vnc?profile=x' });
    expect(classifyHref('https://example.com/a b')).toEqual({ kind: 'external', url: 'https://example.com/a%20b' });
  });

  it('refuses everything else', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.example/x', '/\\evil.example', 'convo', '']) {
      expect(classifyHref(bad).kind, bad).toBe('invalid');
    }
  });

  it('loads only attachment images without asking', () => {
    const id = 'a'.repeat(64);
    expect(classifyImage(`/api/attachments/${id}`)).toEqual({ kind: 'local', src: `/api/attachments/${id}` });
    expect(classifyImage(`/api/attachments/${id}/thumb`).kind).toBe('local');
    expect(classifyImage('https://www.cdn.example/i.jpg')).toEqual({
      kind: 'remote',
      src: 'https://www.cdn.example/i.jpg',
      host: 'cdn.example',
    });
    expect(classifyImage('http://cdn.example/i.jpg').kind).toBe('none');
    expect(classifyImage('/api/attachments/../secrets').kind).toBe('none');
    expect(classifyImage('data:image/png;base64,AAAA').kind).toBe('none');
    expect(classifyImage(undefined).kind).toBe('none');
  });
});

describe('masonry', () => {
  it('picks columns by width', () => {
    expect(columnCount(390)).toBe(1);
    // Unfolded iPhone Duo portrait inner canvas (~578–621px) and landscape (~842–903px) both get 2 columns.
    expect(columnCount(578)).toBe(2);
    expect(columnCount(700)).toBe(2);
    expect(columnCount(903)).toBe(2);
    expect(columnCount(1180)).toBe(3);
    expect(columnCount(1600)).toBe(4);
    expect(staggerFor(1, 1)).toBe(0);
    expect(staggerFor(1, 3)).toBeGreaterThan(0);
  });

  it('deals each item to the shortest column, keeping order within columns', () => {
    const items = [100, 50, 50, 50, 300, 10];
    const cols = distribute(items, 2, (h) => h);
    // col0 starts at 0, col1 at its stagger.
    expect(cols.flat().sort((a, b) => a - b)).toEqual([...items].sort((a, b) => a - b));
    expect(cols[0]![0]).toBe(100);
    const heights = cols.map((c, i) => staggerFor(i, 2) + c.reduce((s, h) => s + h + COLUMN_GAP, 0));
    expect(Math.abs(heights[0]! - heights[1]!)).toBeLessThan(320);
    expect(distribute(items, 1, (h) => h)).toEqual([items]);
    expect(distribute([], 3, () => 1)).toEqual([[], [], []]);
  });

  it('estimates every kind', () => {
    const now = at(10);
    const img = {
      sintra: ['a', 'b', 'c', 'd'].map((c) => c.repeat(64)) as [string, string, string, string],
      coffee: 'e'.repeat(64),
      mood: ['1', '2', '3', '4', '5'].map((c) => c.repeat(64)) as [string, string, string, string, string],
    };
    for (const c of fixtureCards(now, img)) expect(estimateHeight(c)).toBeGreaterThan(100);
  });

  it('gives each card its own drift', () => {
    const a = driftFor('card_a');
    expect(driftFor('card_a')).toEqual(a);
    expect(driftFor('card_b')).not.toEqual(a);
    expect(a.duration).toBeGreaterThanOrEqual(7);
    expect(a.duration).toBeLessThanOrEqual(12);
    expect(a.dy).toBeLessThan(0);
  });
});
