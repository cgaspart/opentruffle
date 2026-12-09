import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { CardAction, CardDraft, ContextItemDraft, MemoryCreate } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  CORRECTION_PAIRS,
  DAY,
  DEFAULT_EVENING_DAYS,
  EVENING_QUESTIONS,
  encodePng,
  generateDevworld,
  localDate,
  MEDIA,
  PERSONA,
  PROJECTS,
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
    expect(world.events.some((e) => e.start > NOW && e.title.includes('The Pergola'))).toBe(true);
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
    // Apps may act for her, payments still ask first.
    expect(world.preferences).toEqual({ global_permission: 'read_write', auto_pay_under_usd: null });
  });

  it('makes the coffee card a one-tap order through the permission gate (H3)', () => {
    const coffee = world.cards.find((c) => c.dedupe_key === SCRIPT.coffeeCard.dedupeKey)!;
    expect(coffee.kind).toBe('action');
    expect(coffee.data).toMatchObject({ price: '$6.50' });
    expect(coffee.actions).toHaveLength(1);
    expect(CardAction.parse(coffee.actions![0])).toEqual({
      type: 'tool',
      id: SCRIPT.coffeeOrder.actionId,
      label: SCRIPT.coffeeOrder.label,
      style: 'primary',
      icon: 'coffee',
      tool: SCRIPT.coffeeOrder.tool,
      args: { item: SCRIPT.coffeeOrder.item, pickup_at: SCRIPT.coffeeOrder.pickupAt, price_usd: 6.5 },
      confirm: true,
    });
    const watchlist = world.cards.find((c) => c.dedupe_key === SCRIPT.watchlistCard.dedupeKey)!;
    expect(watchlist.kind).toBe('table');
    expect((watchlist.data as { rows: { symbol: string }[] }).rows.map((r) => r.symbol)).toEqual([
      ...SCRIPT.watchlistCard.symbols,
    ]);
    // The `delta` column takes the day's move as a fraction (0.0342 shows as +3.42%), so a
    // plausible daily move is well under 1 (3.42 would show as +342%).
    const data = watchlist.data as {
      columns: { key: string; format?: string }[];
      rows: { change: number }[];
    };
    expect(data.columns.find((c) => c.key === 'change')?.format).toBe('delta');
    for (const r of data.rows) expect(Math.abs(r.change)).toBeLessThan(0.2);
    expect(data.rows.map((r) => r.change)).toEqual([0.0342, -0.0112, 0.0084, 0.0021]);
  });

  it('has images and documents for every project, attached to the side chats', () => {
    expect(world.media).toEqual(MEDIA);
    for (const key of Object.keys(PROJECTS)) {
      if (key === 'marathon') continue;
      const own = world.media.filter((m) => m.project === key);
      expect(own.filter((m) => m.mime === 'image/png').length, key).toBeGreaterThanOrEqual(2);
      expect(own.filter((m) => m.mime === 'text/markdown').length, key).toBe(1);
    }
    for (const m of world.media) {
      expect(m.sha256).toBe(createHash('sha256').update(m.bytes).digest('hex'));
      if (m.mime === 'image/png') expect(m.caption).toBeTruthy();
      else expect(new TextDecoder().decode(m.bytes)).toMatch(/^# /);
    }
    expect(new Set(world.media.map((m) => m.sha256)).size).toBe(world.media.length);
    // Every medium rides on exactly one side-chat message.
    const attached = world.conversations.flatMap((c) => c.messages.flatMap((m) => m.attachments ?? []));
    expect([...attached].sort()).toEqual(world.media.map((m) => m.key).sort());
    // The moodboard shows the kitchen tile samples.
    const board = world.cards.find((c) => c.dedupe_key === SCRIPT.moodboardCard.dedupeKey)!;
    expect(board.kind).toBe('moodboard');
    expect((board.data as { attachment_ids: string[] }).attachment_ids).toEqual(
      world.media.filter((m) => m.project === 'kitchen' && m.mime === 'image/png').map((m) => m.sha256),
    );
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

  it('encodes valid PNGs', () => {
    const png = encodePng(3, 2, (x, y) => [x * 100, y * 200, 7]);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const view = new DataView(png.buffer, png.byteOffset);
    expect(view.getUint32(16)).toBe(3);
    expect(view.getUint32(20)).toBe(2);
    // IHDR is 8+13+4 bytes after the signature; IDAT follows.
    const idatLen = view.getUint32(33);
    expect(new TextDecoder().decode(png.subarray(37, 41))).toBe('IDAT');
    const raw = inflateSync(png.subarray(41, 41 + idatLen));
    expect([...raw]).toEqual([0, 0, 0, 7, 100, 0, 7, 200, 0, 7, 0, 0, 200, 7, 100, 200, 7, 200, 200, 7]);
    // Every chunk's CRC is checked by decoders: the IEND chunk's is fixed.
    expect([...png.subarray(-4)]).toEqual([0xae, 0x42, 0x60, 0x82]);
  });

  it('honours the options and their bounds', () => {
    const small = generateDevworld({ seed: 7, now: NOW, days: 3, eveningDays: 40, dreamNights: [1, 20] });
    expect(small.days).toBe(14);
    expect(small.evenings).toHaveLength(13);
    expect(small.dreams.map((d) => d.date)).toEqual(['2026-12-07']);
  });
});
