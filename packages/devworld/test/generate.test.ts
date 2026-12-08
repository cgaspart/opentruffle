import { CardDraft, ContextItemDraft, MemoryCreate } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  CORRECTION_PAIRS,
  DAY,
  DEFAULT_EVENING_DAYS,
  EVENING_QUESTIONS,
  generateDevworld,
  localDate,
  PERSONA,
  SCRIPT,
} from '../src/index.ts';

/** A fixed "today": Tuesday 8 December 2026, 15:00 in New York. */
const NOW = Date.UTC(2026, 11, 8, 20, 0);
const world = generateDevworld({ seed: 7, now: NOW });

describe('generateDevworld', () => {
  it('is deterministic for a seed and a date, and differs across seeds', () => {
    expect(generateDevworld({ seed: 7, now: NOW })).toEqual(world);
    const other = generateDevworld({ seed: 8, now: NOW });
    expect(other.context.map((c) => c.content)).not.toEqual(world.context.map((c) => c.content));
    // The scripted story is seed-independent: the journeys rely on it.
    expect(other.memories.map((m) => m.memory.text)).toContain(SCRIPT.memoryToEdit);
  });

  it('produces context items that satisfy the ContextSink contract, oldest first', () => {
    expect(world.context.length).toBeGreaterThan(150);
    for (const item of world.context) expect(() => ContextItemDraft.parse(item)).not.toThrow();
    const times = world.context.map((c) => c.occurred_at ?? 0);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    // Nothing arrives after now; mail and chat reach back `days`. A calendar item arrives with its
    // invite, which can predate the first day of history by a few days.
    expect(Math.max(...times)).toBeLessThanOrEqual(NOW);
    const start = NOW - world.days * DAY;
    for (const c of world.context) {
      expect(c.occurred_at).toBeGreaterThanOrEqual(c.app_id === 'gcal' ? start - 14 * DAY : start);
    }
  });

  it('covers mail, calendar and chat the way the Map groups them', () => {
    const apps = new Set(world.context.map((c) => c.app_id));
    expect([...apps].sort()).toEqual(['gcal', 'gmail', 'slack']);
    const mail = world.context.filter((c) => c.app_id === 'gmail');
    for (const m of mail) expect(m.content).toMatch(/^Message-ID: <[^>]+>$/m);
    const replies = mail.filter((m) => /^In-Reply-To: /m.test(m.content));
    expect(replies.length).toBeGreaterThan(0);
    for (const e of world.context.filter((c) => c.app_id === 'gcal')) {
      expect(e.uris?.[0]).toMatch(/^webcal:\/\/calendar\.example\.com\/events\/.+\.ics$/);
    }
    for (const s of world.context.filter((c) => c.app_id === 'slack')) expect(s.uris?.[0]).toMatch(/[?&]thread_ts=/);
    // The storyline the Map ask highlights, plus its upcoming dinner on the calendar.
    expect(mail.some((m) => m.content.includes(`Subject: ${SCRIPT.mapHighlightTitle}`))).toBe(true);
    expect(world.events.some((e) => e.start > NOW && e.title.includes('The Donna'))).toBe(true);
  });

  it('writes valid memories, a profile and the scripted cards', () => {
    for (const m of world.memories) expect(() => MemoryCreate.parse(m.memory)).not.toThrow();
    expect(world.memories.map((m) => m.memory.text)).toContain(SCRIPT.memoryToEdit);
    for (const m of world.memories) expect(m.at).toBeLessThanOrEqual(NOW);
    expect(world.profile.length).toBeGreaterThan(0);
    for (const c of world.cards) expect(() => CardDraft.parse(c)).not.toThrow();
    const keys = world.cards.map((c) => c.dedupe_key);
    expect(keys).toContain(SCRIPT.coffeeCard.dedupeKey);
    expect(keys).toContain(SCRIPT.watchlistCard.dedupeKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(world.settings).toEqual({
      user_name: PERSONA.first_name,
      assistant_name: PERSONA.assistant_name,
      timezone: PERSONA.timezone,
      onboarding_complete: true,
    });
  });

  it('chats every evening with a correction the dreams learn from, and dreams after them', () => {
    expect(world.evenings).toHaveLength(DEFAULT_EVENING_DAYS);
    const corrections = new Set(CORRECTION_PAIRS.flat().map((x) => x.text));
    const questions = new Set(EVENING_QUESTIONS.map((x) => x.text));
    for (const e of world.evenings) {
      expect(e.exchanges).toHaveLength(5);
      expect(e.exchanges.filter((x) => corrections.has(x.text))).toHaveLength(2);
      expect(e.exchanges.filter((x) => questions.has(x.text))).toHaveLength(3);
      // 20:30 local on its own date, before today.
      const local = localDate(PERSONA.timezone, e.at);
      expect(`${local.year}-${String(local.month).padStart(2, '0')}-${String(local.day).padStart(2, '0')}`).toBe(
        e.date,
      );
      expect(e.at).toBeLessThan(NOW);
    }
    expect(world.dreams.map((d) => d.date)).toEqual(['2026-12-03', '2026-12-06']);
    for (const d of world.dreams) {
      const evening = world.evenings.find((e) => e.date === d.date)!;
      expect(d.run_at - evening.at).toBe(6 * 3_600_000);
    }
  });

  it('honours the options and their bounds', () => {
    const small = generateDevworld({ seed: 7, now: NOW, days: 3, eveningDays: 40, dreamNights: [1, 20] });
    expect(small.days).toBe(14);
    expect(small.evenings).toHaveLength(13);
    expect(small.dreams.map((d) => d.date)).toEqual(['2026-12-07']);
  });
});
