import { describe, expect, it } from 'vitest';
import {
  addTag,
  buildChains,
  endOfLocalDay,
  fromDateInput,
  heldAt,
  isRetraction,
  memoryState,
  normalizeTag,
  parseMemoryQuery,
  rankTagSuggestions,
  snapshotAt,
  toDateInput,
  versionAt,
} from '../../src/views/settings/memory/history.ts';
import { seedMemories, utc } from './fake-data.ts';

const NOW = utc(2026, 12, 8);
const all = seedMemories(NOW);
const byId = (id: string) => all.find((m) => m.id === id)!;

describe('memory version chains', () => {
  it('groups versions under their head, newest first', () => {
    const chains = buildChains(all);
    const employer = chains.find((c) => c.head.id === 'mem_employer_2')!;
    expect(employer.versions.map((v) => v.id)).toEqual(['mem_employer_2', 'mem_employer_1']);
    // Superseded rows never head a chain when their successor is present.
    expect(chains.some((c) => c.head.id === 'mem_employer_1')).toBe(false);
    // Every memory belongs to exactly one chain.
    expect(chains.flatMap((c) => c.versions).length).toBe(all.length);
  });

  it('a version whose successor is missing starts its own chain', () => {
    const chains = buildChains([byId('mem_employer_1')]);
    expect(chains).toHaveLength(1);
    expect(chains[0]!.head.id).toBe('mem_employer_1');
  });

  it('keeps the head first even if an older row was recorded later', () => {
    const head = { ...byId('mem_partner_2'), created_at: utc(2025, 1, 1) };
    const old = { ...byId('mem_partner_1'), created_at: utc(2025, 6, 1) };
    expect(buildChains([head, old])[0]!.versions.map((v) => v.id)).toEqual(['mem_partner_2', 'mem_partner_1']);
  });
});

describe('bi-temporal validity', () => {
  it('a change over time: the old row held until the change', () => {
    const v1 = byId('mem_employer_1');
    const v2 = byId('mem_employer_2');
    expect(heldAt(v1, utc(2024, 2, 1))).toBe(false);
    expect(heldAt(v1, utc(2025, 1, 1))).toBe(true);
    expect(heldAt(v1, utc(2025, 9, 1))).toBe(false);
    expect(heldAt(v2, utc(2025, 9, 1))).toBe(true);
    expect(isRetraction(v1)).toBe(false);
  });

  it('a correction: the old row never held (empty interval)', () => {
    const wrong = byId('mem_partner_1');
    expect(heldAt(wrong, utc(2025, 1, 10))).toBe(false);
    expect(heldAt(wrong, utc(2025, 3, 1))).toBe(false);
    expect(isRetraction(wrong)).toBe(true);
    expect(heldAt(byId('mem_partner_2'), utc(2025, 3, 1))).toBe(true);
  });

  it('a retraction: retired with an open interval, never held', () => {
    const peanuts = byId('mem_peanuts');
    expect(memoryState(peanuts, NOW)).toBe('retired');
    expect(heldAt(peanuts, NOW - 30 * 86_400_000)).toBe(false);
    expect(isRetraction(peanuts)).toBe(true);
  });

  it('states: current, superseded, ended', () => {
    expect(memoryState(byId('mem_employer_2'), NOW)).toBe('current');
    expect(memoryState(byId('mem_employer_1'), NOW)).toBe('superseded');
    expect(memoryState(byId('mem_lisbon'), NOW)).toBe('ended');
    expect(memoryState(byId('mem_lisbon'), utc(2026, 3, 14))).toBe('current');
  });

  it('snapshots show what was true on a date', () => {
    const chains = buildChains(all);
    const early = snapshotAt(chains, utc(2025, 3, 1)).map((s) => s.version.id);
    expect(early).toContain('mem_employer_1');
    expect(early).not.toContain('mem_employer_2');
    expect(early).toContain('mem_partner_2');
    expect(early).not.toContain('mem_peanuts');
    const later = snapshotAt(chains, utc(2025, 10, 1)).map((s) => s.version.id);
    expect(later).toContain('mem_employer_2');
    expect(later).not.toContain('mem_employer_1');
    const employer = chains.find((c) => c.head.id === 'mem_employer_2')!;
    expect(versionAt(employer, utc(2023, 1, 1))).toBeNull();
  });
});

describe('tags and search', () => {
  it('normalises and adds tags', () => {
    expect(normalizeTag('  #Road Trip ')).toBe('road-trip');
    expect(addTag(['work'], '#Work')).toEqual(['work']);
    expect(addTag(['work'], '  ')).toEqual(['work']);
    expect(addTag(['work'], 'Family')).toEqual(['work', 'family']);
  });

  it('ranks prefix matches before substring matches and skips chosen tags', () => {
    const tags = [
      { tag: 'family', count: 3 },
      { tag: 'fam-trips', count: 9 },
      { tag: 'grandfamily', count: 20 },
      { tag: 'work', count: 50 },
    ];
    expect(rankTagSuggestions(tags, 'fam').map((t) => t.tag)).toEqual(['fam-trips', 'family', 'grandfamily']);
    expect(rankTagSuggestions(tags, '#FAM', ['fam-trips']).map((t) => t.tag)).toEqual(['family', 'grandfamily']);
    expect(rankTagSuggestions(tags, '', [], 2).map((t) => t.tag)).toEqual(['work', 'grandfamily']);
  });

  it('parses #tag tokens out of the search box', () => {
    expect(parseMemoryQuery('#Family birthday')).toEqual({ q: 'birthday', tag: 'family' });
    expect(parseMemoryQuery('mum #dates #family')).toEqual({ q: 'mum #family', tag: 'dates' });
    expect(parseMemoryQuery('  #  ')).toEqual({ q: '#', tag: null });
    expect(parseMemoryQuery('')).toEqual({ q: '', tag: null });
  });

  it('round-trips date inputs in local time', () => {
    const ts = new Date(2025, 8, 1).getTime();
    expect(toDateInput(ts)).toBe('2025-09-01');
    expect(fromDateInput('2025-09-01')).toBe(ts);
    expect(fromDateInput('')).toBeNull();
    expect(fromDateInput('01/09/2025')).toBeUndefined();
    expect(toDateInput(null)).toBe('');
  });

  it('ends "true on <date>" at the last millisecond of that local day, also when the clocks change', () => {
    const before = process.env.TZ;
    // Lisbon: 29 March 2026 is 23 hours long and 25 October 2026 is 25 hours long.
    process.env.TZ = 'Europe/Lisbon';
    try {
      for (const [y, m, d] of [
        [2026, 2, 28],
        [2026, 2, 29],
        [2026, 9, 25],
        [2026, 11, 8],
      ] as const) {
        const end = endOfLocalDay(new Date(y, m, d).getTime());
        expect(toDateInput(end), `${y}-${m + 1}-${d}`).toBe(toDateInput(new Date(y, m, d).getTime()));
        expect(end + 1, `${y}-${m + 1}-${d}`).toBe(new Date(y, m, d + 1).getTime());
      }
      // The short and the long day really are in this zone (the test would pass vacuously in UTC).
      expect(new Date(2026, 2, 30).getTime() - new Date(2026, 2, 29).getTime()).toBe(23 * 3_600_000);
      expect(new Date(2026, 9, 26).getTime() - new Date(2026, 9, 25).getTime()).toBe(25 * 3_600_000);
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});
