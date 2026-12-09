import { createFakeClock, createMemoryLogger } from '@opentruffle/kernel';
import { OtConfig } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { chunkText } from '../src/chunker.js';
import { ftsQuery } from '../src/fts.js';
import { createRerankEngine, normalizeRerankScores, RerankError, rerankScores } from '../src/rerank.js';
import { parseTemporal } from '../src/temporal.js';
import { canModify, combineTrust, nodeTrust, triggerTrust } from '../src/trust.js';
import { estimateTokens } from '../src/util.js';
import { fakeRerank } from './helpers.js';

const DAY = 86_400_000;
// Tuesday 2026-12-08 12:00 UTC.
const NOW = Date.UTC(2026, 11, 8, 12);

describe('parseTemporal', () => {
  it('parses relative days in the user timezone', () => {
    const y = parseTemporal('what did I eat yesterday', NOW, 'UTC');
    expect(y.from).toBe(Date.UTC(2026, 11, 7));
    expect(y.to).toBe(Date.UTC(2026, 11, 8) - 1);
    expect(y.historical).toBe(true);
    expect(y.stripped).toBe('what did I eat');
    expect(y.matched).toEqual(['yesterday']);
    // In Tokyo it is already 21:00 on the 8th; "yesterday" is the 7th there (UTC+9).
    const t = parseTemporal('yesterday', NOW, 'Asia/Tokyo');
    expect(t.from).toBe(Date.UTC(2026, 11, 6, 15));
    expect(t.to).toBe(Date.UTC(2026, 11, 7, 15) - 1);
    const today = parseTemporal('meetings today', NOW, 'UTC');
    expect(today.from).toBe(Date.UTC(2026, 11, 8));
    expect(today.historical).toBe(false);
  });

  it('parses weeks, months, years and "N units ago"', () => {
    const lw = parseTemporal('last week', NOW, 'UTC');
    expect(lw.from).toBe(Date.UTC(2026, 10, 30)); // Monday
    expect(lw.to).toBe(Date.UTC(2026, 11, 7) - 1);
    const lm = parseTemporal('emails from last month', NOW, 'UTC');
    expect(lm.from).toBe(Date.UTC(2026, 10, 1));
    expect(lm.to).toBe(Date.UTC(2026, 11, 1) - 1);
    const p3 = parseTemporal('the past 3 days', NOW, 'UTC');
    expect(p3.from).toBe(Date.UTC(2026, 11, 5));
    expect(p3.to).toBe(NOW);
    const ago = parseTemporal('two weeks ago', NOW, 'UTC');
    expect(ago.from).toBeLessThan(NOW - 14 * DAY);
    expect(ago.to).toBeGreaterThan(NOW - 14 * DAY);
    const yr = parseTemporal('trips in 2024', NOW, 'UTC');
    expect(yr.from).toBe(Date.UTC(2024, 0, 1));
    expect(yr.to).toBe(Date.UTC(2025, 0, 1) - 1);
    const mon = parseTemporal('what happened in march', NOW, 'UTC');
    expect(mon.from).toBe(Date.UTC(2026, 2, 1));
    const futureMonth = parseTemporal('dinner in december 2025', NOW, 'UTC');
    expect(futureMonth.from).toBe(Date.UTC(2025, 11, 1));
    const lastMonthName = parseTemporal('the offsite in december', NOW, 'UTC');
    expect(lastMonthName.from).toBe(Date.UTC(2026, 11, 1));
  });

  it('does not treat "may" or "march" as months without context', () => {
    const q = parseTemporal('may I march on', NOW, 'UTC');
    expect(q.from).toBeUndefined();
    expect(q.matched).toEqual([]);
  });

  it('handles prefixes, weekdays and ISO dates', () => {
    expect(parseTemporal('as of 2025-06-01', NOW, 'UTC').asOf).toBe(Date.UTC(2025, 5, 2) - 1);
    expect(parseTemporal('before 2025-06-01', NOW, 'UTC')).toMatchObject({ to: Date.UTC(2025, 5, 1) - 1 });
    expect(parseTemporal('since 2025-06-01', NOW, 'UTC')).toMatchObject({ from: Date.UTC(2025, 5, 1) });
    expect(parseTemporal('after 2025-06-01', NOW, 'UTC')).toMatchObject({ from: Date.UTC(2025, 5, 2) });
    const mon = parseTemporal('on monday', NOW, 'UTC');
    expect(mon.from).toBe(Date.UTC(2026, 11, 7));
    const tue = parseTemporal('last tuesday', NOW, 'UTC');
    expect(tue.from).toBe(Date.UTC(2026, 11, 1));
    const wk = parseTemporal('last weekend', NOW, 'UTC');
    expect(wk.from).toBe(Date.UTC(2026, 11, 5));
    expect(wk.to).toBe(Date.UTC(2026, 11, 7) - 1);
    expect(parseTemporal('2026-13-40', NOW, 'UTC').matched).toEqual([]);
  });

  it('flags historical cues and ignores bad timezones', () => {
    expect(parseTemporal('where did I used to work', NOW, 'UTC').historical).toBe(true);
    expect(parseTemporal('how old is Sam', NOW, 'UTC').historical).toBe(false);
    expect(parseTemporal('my employer', NOW, 'UTC').historical).toBe(false);
    expect(parseTemporal('yesterday', NOW, 'Not/AZone').from).toBe(Date.UTC(2026, 11, 7));
  });
});

describe('chunkText', () => {
  it('keeps short text whole and drops blank text', () => {
    expect(chunkText('  hello world  ')).toEqual(['hello world']);
    expect(chunkText('   \n ')).toEqual([]);
  });

  it('splits long text into overlapping windows within the token budget', () => {
    const sentences = Array.from({ length: 200 }, (_, i) => `Sentence number ${i} talks about topic ${i % 7}.`);
    const text = sentences.join(' ');
    const chunks = chunkText(text, { maxTokens: 64, overlapTokens: 8 });
    expect(chunks.length).toBeGreaterThan(10);
    for (const c of chunks) expect(Math.ceil(c.length / 4)).toBeLessThanOrEqual(64 + 4);
    // Overlap: each chunk starts with words from the end of the previous one.
    for (let i = 1; i < chunks.length; i++) {
      const firstWord = chunks[i]!.split(' ')[0]!;
      expect(chunks[i - 1]!).toContain(firstWord);
    }
    // Every sentence survives somewhere.
    for (const s of [sentences[0]!, sentences[99]!, sentences[199]!])
      expect(chunks.some((c) => c.includes(s))).toBe(true);
  });

  it('hard-splits a single giant token', () => {
    const blob = 'x'.repeat(5000);
    const chunks = chunkText(blob, { maxTokens: 100, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThanOrEqual(12);
    expect(chunks.join('')).toBe(blob);
  });

  it('counts and cuts text written without spaces by its real token rate, not four characters per token', () => {
    // Same numbers as the agent's estimate (one shared helper): one token per CJK character,
    // one per two characters of other scripts, four ASCII characters per token.
    expect(estimateTokens('今天的会议改到下午三点'.repeat(100))).toBe(1100);
    expect(estimateTokens('こんにちは、世界'.repeat(10))).toBe(80);
    expect(estimateTokens('Привет'.repeat(10))).toBe(30);
    expect(estimateTokens('lorem ipsum dolor sit amet')).toBe(7);

    // A Chinese document: 3000 characters, about 3000 tokens. It used to count as 750 and be
    // cut into chunks of 2048 characters, four times what the embedding model is given room for.
    const zh = '今天的会议改到下午三点，请大家准时参加。'.repeat(150);
    const chunks = chunkText(zh, { overlapTokens: 0 });
    expect(chunks.join('')).toBe(zh);
    expect(chunks.length).toBeGreaterThanOrEqual(6);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(512);
    // A short Chinese note that is over one chunk is no longer kept whole either.
    expect(chunkText('会'.repeat(1000)).length).toBeGreaterThanOrEqual(2);
    // ASCII is cut exactly as before.
    expect(chunkText('x'.repeat(5000), { maxTokens: 100, overlapTokens: 0 }).map((c) => c.length)).toEqual([
      ...Array.from({ length: 12 }, () => 400),
      200,
    ]);
  });
});

describe('ftsQuery', () => {
  it('quotes content words and neutralizes FTS syntax', () => {
    expect(ftsQuery('What is "Sam\'s" NEAR(allergy)?')).toBe('"sam" OR "near" OR "allergy"');
    expect(ftsQuery('the')).toBe('"the"');
    expect(ftsQuery('  ')).toBeNull();
  });
});

describe('trust', () => {
  it('derives and combines trust levels', () => {
    expect(nodeTrust({ role: 'user', kind: 'message', source_app: null })).toBe('user');
    expect(nodeTrust({ role: 'assistant', kind: 'message', source_app: null })).toBe('agent');
    expect(nodeTrust({ role: 'tool', kind: 'tool_result', source_app: null })).toBe('external');
    expect(nodeTrust({ role: 'context', kind: 'context_item', source_app: 'gmail' })).toBe('external');
    expect(combineTrust(['user', 'agent'])).toBe('user');
    expect(combineTrust(['user', 'external'])).toBe('external');
    expect(combineTrust([])).toBe('agent');
    expect(triggerTrust('user')).not.toBe('external');
    expect(triggerTrust('proactive')).toBe('external');
  });

  it('external sources only modify external rows and never insights', () => {
    expect(canModify('external', { type: 'memory', trust: 'external', kind: 'fact' })).toBe(true);
    expect(canModify('external', { type: 'memory', trust: 'agent', kind: 'fact' })).toBe(false);
    expect(canModify('external', { type: 'memory', trust: 'user', kind: 'fact' })).toBe(false);
    expect(canModify('external', { type: 'insight' })).toBe(false);
    expect(canModify('agent', { type: 'insight' })).toBe(true);
    expect(canModify('agent', { type: 'memory', trust: 'user', kind: 'fact' })).toBe(true);
    expect(canModify('user', { type: 'profile', trust: 'user' })).toBe(true);
  });
});

describe('rerank client', () => {
  const deps = () => ({
    clock: createFakeClock(NOW),
    log: createMemoryLogger('silent').log,
    config: OtConfig.parse({}),
  });

  it('posts to /v1/rerank and parses relevance scores', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchFake = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.9 },
            { index: 0, relevance_score: 0.1 },
          ],
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const r = createRerankEngine({ ...deps(), baseUrl: 'http://127.0.0.1:7307/', fetch: fetchFake, maxDocChars: 5 });
    const out = await r.rerank('q', ['aaaaaaaa', 'bbb']);
    expect(out).toEqual([
      { index: 1, score: 0.9 },
      { index: 0, score: 0.1 },
    ]);
    expect(calls[0]!.url).toBe('http://127.0.0.1:7307/v1/rerank');
    expect(calls[0]!.body).toMatchObject({ query: 'q', documents: ['aaaaa', 'bbb'], top_n: 2 });
    expect(typeof calls[0]!.body.model).toBe('string');
    expect(await r.rerank('q', [])).toEqual([]);
  });

  it('raises RerankError on HTTP errors and malformed bodies', async () => {
    const mk = (res: () => Response) =>
      createRerankEngine({ ...deps(), baseUrl: 'http://x', fetch: (async () => res()) as unknown as typeof fetch });
    await expect(mk(() => new Response('boom', { status: 503 })).rerank('q', ['a'])).rejects.toThrow(RerankError);
    await expect(mk(() => new Response('not json')).rerank('q', ['a'])).rejects.toThrow(/not JSON/);
    await expect(
      mk(() => new Response(JSON.stringify({ results: [{ index: 7, score: 1 }] }))).rerank('q', ['a']),
    ).rejects.toThrow(/invalid result/);
    const down = createRerankEngine({
      ...deps(),
      baseUrl: 'http://x',
      fetch: (async () => {
        throw new Error('ECONNREFUSED');
      }) as unknown as typeof fetch,
    });
    await expect(down.rerank('q', ['a'])).rejects.toThrow(/ECONNREFUSED/);
  });

  it('normalizes logits and aligns scores, with timeout fallback', async () => {
    expect(normalizeRerankScores([0.2, 0.9])).toEqual([0.2, 0.9]);
    const n = normalizeRerankScores([-2, 0, 3]);
    expect(n[1]).toBeCloseTo(0.5);
    expect(n[0]!).toBeLessThan(n[2]!);
    const partial = fakeRerank(() => 0.7);
    partial.rerank = async () => [{ index: 2, score: 0.8 }];
    expect(await rerankScores(partial, 'q', ['a', 'b', 'c'])).toEqual([0, 0, 0.8]);
    expect(await rerankScores(undefined, 'q', ['a'])).toBeNull();
    const slow = fakeRerank(() => 1);
    slow.delayMs = 1_000;
    const errors: unknown[] = [];
    const t0 = Date.now();
    expect(await rerankScores(slow, 'q', ['a'], { timeoutMs: 30, onError: (e) => errors.push(e) })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(900);
    expect(String(errors[0])).toMatch(/timed out/);
  });
});
