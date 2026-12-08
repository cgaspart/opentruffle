import type { Card, CardAction, Node } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { buildRows } from '../../src/views/convo/grouping.ts';
import {
  compareCards,
  durationMs,
  isLive,
  isVisibleCard,
  MAX_ACTIVE_CARDS,
  parseCardData,
  playerControls,
  playerPosition,
  removalPhrase,
  removeCard,
  transportRole,
  trimRows,
  upsertCard,
  visibleCards,
} from '../../src/views/home/model.ts';
import { node } from '../unit/helpers.ts';
import { card, fixtureCards } from './fixtures/cards.ts';

const NOW = Date.UTC(2026, 11, 8, 10, 0);
const IMG = {
  sintra: ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)] as [string, string, string, string],
  coffee: 'e'.repeat(64),
  mood: ['1', '2', '3', '4', '5'].map((c) => c.repeat(64)) as [string, string, string, string, string],
};

const text = (id: string, p: Partial<Card> = {}): Card =>
  card(NOW, { id, kind: 'text', title: id, data: { markdown: id }, ...p } as Parameters<typeof card>[1]);

const tool = (id: string, extra: Partial<CardAction> = {}): CardAction =>
  ({ type: 'tool', id, label: id, style: 'secondary', tool: `x.${id}`, args: {}, ...extra }) as CardAction;

describe('card ordering and visibility', () => {
  it('orders by score, then recency, then id', () => {
    const a = text('a', { score: 10, updated_at: 5 });
    const b = text('b', { score: 90, updated_at: 1 });
    const c = text('c', { score: 10, updated_at: 9 });
    const d = text('d', { score: 10, updated_at: 9 });
    expect([a, b, d, c].sort(compareCards).map((x) => x.id)).toEqual(['b', 'c', 'd', 'a']);
  });

  it('hides inactive and expired cards and caps the feed', () => {
    expect(isVisibleCard(text('x', { state: 'dismissed' }), NOW)).toBe(false);
    expect(isVisibleCard(text('x', { expires_at: NOW }), NOW)).toBe(false);
    expect(isVisibleCard(text('x', { expires_at: NOW + 1 }), NOW)).toBe(true);
    const many = Array.from({ length: 20 }, (_, i) => text(`c${i}`, { score: i }));
    const shown = visibleCards(many, NOW);
    expect(shown).toHaveLength(MAX_ACTIVE_CARDS);
    expect(shown[0]!.id).toBe('c19');
  });
});

describe('cache patches', () => {
  it('inserts, replaces and drops cards that leave the active state', () => {
    const a = text('a', { updated_at: 1 });
    let list = upsertCard(undefined, a);
    expect(list).toEqual([a]);
    const a2 = { ...a, title: 'new', updated_at: 2 };
    list = upsertCard(list, a2);
    expect(list).toEqual([a2]);
    list = upsertCard(list, { ...a2, state: 'done', updated_at: 3 });
    expect(list).toEqual([]);
  });

  it('ignores a stale copy replayed after a fresher snapshot', () => {
    const fresh = text('a', { updated_at: 10, title: 'fresh' });
    expect(upsertCard([fresh], { ...fresh, updated_at: 5, title: 'stale' })[0]!.title).toBe('fresh');
  });

  it('removes by id', () => {
    expect(removeCard([text('a'), text('b')], 'a').map((c) => c.id)).toEqual(['b']);
    expect(removeCard(undefined, 'a')).toEqual([]);
  });

  it('explains removals', () => {
    expect(removalPhrase('dismissed')).toMatch(/dismissed/);
    expect(removalPhrase('done')).toMatch(/done/);
    expect(removalPhrase('expired')).toMatch(/expired/);
    expect(removalPhrase('removed')).toMatch(/removed/);
  });
});

describe('per-kind data', () => {
  it('accepts every fixture card', () => {
    for (const c of fixtureCards(NOW, IMG)) {
      const r = parseCardData(c);
      expect(r.ok, `${c.kind}: ${r.ok ? '' : r.error}`).toBe(true);
    }
  });

  it('reports data that does not match its kind', () => {
    const bad = card(NOW, { id: 'p', kind: 'player', title: 't', data: { track: 'x' } as never });
    const r = parseCardData(bad);
    expect(r.ok).toBe(false);
  });
});

describe('live cards', () => {
  it('parses durations', () => {
    expect(durationMs('30s')).toBe(30_000);
    expect(durationMs('1m')).toBe(60_000);
    expect(durationMs('250ms')).toBe(250);
    expect(durationMs('2h')).toBe(7_200_000);
    expect(durationMs('1d')).toBe(86_400_000);
    expect(durationMs('soon')).toBeNull();
  });

  it('is live until `until`', () => {
    expect(isLive({ live: null }, NOW)).toBe(false);
    expect(isLive({ live: { tool: 't', args: {}, every: '30s' } }, NOW)).toBe(true);
    expect(isLive({ live: { tool: 't', args: {}, every: '30s', until: NOW - 1 } }, NOW)).toBe(false);
    expect(isLive({ live: { tool: 't', args: {}, every: '30s', until: NOW + 1 } }, NOW)).toBe(true);
  });
});

describe('player', () => {
  it('recognises transport actions by id, icon or label', () => {
    expect(transportRole(tool('play_pause'))).toBe('toggle');
    expect(transportRole(tool('togglePlayback'))).toBe('toggle');
    expect(transportRole(tool('resume'))).toBe('play');
    expect(transportRole(tool('pause'))).toBe('pause');
    expect(transportRole(tool('a1', { icon: 'SkipForward' }))).toBe('next');
    expect(transportRole(tool('a2', { label: 'Previous track' }))).toBe('previous');
    expect(transportRole(tool('save'))).toBeNull();
  });

  it('offers pause while playing and play while paused', () => {
    const actions = [tool('previous'), tool('play'), tool('pause'), tool('next'), tool('save')];
    const playing = playerControls(actions, true);
    expect(playing.primary).toMatchObject({ shows: 'pause', action: { id: 'pause' } });
    expect(playing.previous?.id).toBe('previous');
    expect(playing.next?.id).toBe('next');
    expect(playing.rest.map((a) => a.id)).toEqual(['save']);
    expect(playerControls(actions, false).primary).toMatchObject({ shows: 'play', action: { id: 'play' } });
  });

  it('uses a toggle action for either state', () => {
    expect(playerControls([tool('toggle')], true).primary).toMatchObject({ shows: 'pause' });
    expect(playerControls([tool('toggle')], false).primary).toMatchObject({ shows: 'play' });
    expect(playerControls([tool('pause')], false).primary).toMatchObject({ shows: 'pause' });
    expect(playerControls([], false).primary).toBeNull();
  });

  it('extrapolates the position while playing, clamped to the track', () => {
    const d = { is_playing: true, progress_ms: 10_000, duration_ms: 20_000 };
    expect(playerPosition(d, 1000, 6000)).toBe(15_000);
    expect(playerPosition(d, 1000, 60_000)).toBe(20_000);
    expect(playerPosition({ ...d, is_playing: false }, 1000, 6000)).toBe(10_000);
    expect(playerPosition({ is_playing: true }, 0, 1)).toBeNull();
    // A clock slightly behind the server never rewinds.
    expect(playerPosition(d, 5000, 4000)).toBe(10_000);
  });
});

describe('mini-thread rows', () => {
  it('drops the card seed and separators and keeps the last rows', () => {
    const nodes: Node[] = [
      node({ id: 1, thread_id: 12, role: 'context', kind: 'context_item', data: { purpose: 'card_seed' } }),
      node({ id: 2, thread_id: 12, role: 'user', content: 'q1' }),
      node({ id: 3, thread_id: 12, role: 'assistant', run_id: 'r1', content: 'a1' }),
      node({ id: 4, thread_id: 12, role: 'user', content: 'q2' }),
      node({ id: 5, thread_id: 12, role: 'assistant', run_id: 'r2', content: 'a2' }),
    ];
    const all = buildRows(nodes);
    expect(all.some((r) => r.kind === 'context')).toBe(true);
    const { rows, hidden } = trimRows(all, 3);
    expect(rows.map((r) => r.kind)).toEqual(['assistant', 'user', 'assistant']);
    expect(hidden).toBe(1);
    expect(trimRows(all, 10).hidden).toBe(0);
  });
});
