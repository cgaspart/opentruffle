import { describe, expect, it } from 'vitest';
import {
  alphaVantageCycle,
  alphavantage,
  checkAvBody,
  movePriority,
  parseGlobalQuote,
  parseWatchlist,
} from '../src/alphavantage/index.js';
import { archive, fmtTimestamp, parseIaSearch, toWaybackTimestamp } from '../src/archive/index.js';
import { arxiv, arxivCycle, buildArxivQuery, parseArxivFeed, splitArxivId } from '../src/arxiv/index.js';
import { fakeConn, fakeFetch, fakeSink, fixture, fixtureJson, json, on, run, text } from './helpers.js';

const AV = 'www.alphavantage.co/query';

describe('Alpha Vantage', () => {
  const avFetch = () =>
    fakeFetch(
      on('GET', AV, (req) => {
        const q = req.url.searchParams;
        if (q.get('apikey') !== 'demo') return json({ Information: 'the parameter apikey is invalid or missing.' });
        switch (q.get('function')) {
          case 'GLOBAL_QUOTE': {
            const sym = q.get('symbol')!;
            if (sym === 'NOPE') return json({ 'Global Quote': {} });
            const base = fixtureJson<{ 'Global Quote': Record<string, string> }>('av-quote.json')['Global Quote'];
            const pct = sym === 'TSLA' ? '-9.5000%' : base['10. change percent']!;
            return json({ 'Global Quote': { ...base, '01. symbol': sym, '10. change percent': pct } });
          }
          case 'SYMBOL_SEARCH':
            return json({
              bestMatches: [
                {
                  '1. symbol': 'TSCO.LON',
                  '2. name': 'Tesco PLC',
                  '3. type': 'Equity',
                  '4. region': 'United Kingdom',
                  '8. currency': 'GBX',
                },
              ],
            });
          case 'TIME_SERIES_DAILY':
            return json({
              'Time Series (Daily)': {
                '2026-12-05': { '1. open': '10', '2. high': '11', '3. low': '9', '4. close': '10', '5. volume': '100' },
                '2026-12-07': {
                  '1. open': '11',
                  '2. high': '12',
                  '3. low': '10',
                  '4. close': '11',
                  '5. volume': '200',
                },
                '2026-12-06': {
                  '1. open': '10',
                  '2. high': '11',
                  '3. low': '9.5',
                  '4. close': '10.5',
                  '5. volume': '150',
                },
              },
            });
          case 'CURRENCY_EXCHANGE_RATE':
            return json({
              'Realtime Currency Exchange Rate': {
                '1. From_Currency Code': 'USD',
                '3. To_Currency Code': 'EUR',
                '5. Exchange Rate': '0.92100000',
                '6. Last Refreshed': '2026-12-08 10:00:01',
                '7. Time Zone': 'UTC',
              },
            });
          case 'NEWS_SENTIMENT':
            return json({
              feed: [
                {
                  title: 'IBM beats',
                  url: 'https://news.example.com/ibm',
                  source: 'Example News',
                  time_published: '20261207T120000',
                  overall_sentiment_label: 'Bullish',
                  summary: 'Quarterly results.',
                },
              ],
            });
          default:
            return json({ 'Error Message': 'Invalid API call.' });
        }
      }),
    );
  const conn = (secrets: Record<string, string> = { api_key: 'demo' }, cursor?: string) =>
    fakeConn({ appId: alphavantage.manifest.bundle_id, secrets, fetch: avFetch(), ...(cursor ? { cursor } : {}) });

  it('parses quotes and detects error bodies', () => {
    const q = parseGlobalQuote(fixtureJson('av-quote.json'))!;
    expect(q).toMatchObject({
      symbol: 'IBM',
      price: 223.66,
      change: 2.66,
      change_percent: 1.2036,
      latest_trading_day: '2026-12-07',
    });
    expect(parseGlobalQuote({ 'Global Quote': {} })).toBeNull();
    expect(() => checkAvBody({ 'Error Message': 'Invalid API call.' })).toThrow(/Invalid API call/);
    expect(() =>
      checkAvBody({ Note: 'Thank you for using Alpha Vantage! Our standard API rate limit is 25 requests per day.' }),
    ).toThrow(/limit reached/);
    expect(() => checkAvBody({ Information: 'the parameter apikey is invalid or missing.' })).toThrow(/invalid/);
    expect(parseWatchlist('aapl, msft msft; $$$ voo')).toEqual(['AAPL', 'MSFT', 'VOO']);
    expect(movePriority(-9)).toBe('high');
    expect(movePriority(4)).toBe('normal');
    expect(movePriority(1)).toBe('low');
  });

  it('tools answer from the API with the key', async () => {
    const tools = alphavantage.foreground!(conn());
    expect((await run(tools, 'av_quote', { symbol: 'ibm' })).content).toBe(
      'IBM 223.66 (+2.66, +1.20%) on 2026-12-07; range 220.01–224.10, volume 3,912,345',
    );
    expect((await run(tools, 'av_quote', { symbol: 'nope' })).content).toMatch(/no quote for NOPE/);
    expect((await run(tools, 'av_symbol_search', { keywords: 'tesco' })).content).toBe(
      'TSCO.LON: Tesco PLC (Equity, United Kingdom, GBX)',
    );
    const daily = await run(tools, 'av_daily', { symbol: 'IBM', days: 3 });
    expect(daily.content.split('\n')[0]).toBe('IBM: 2026-12-05 10.00 → 2026-12-07 11.00 (+10.00%)');
    expect((await run(tools, 'av_fx_rate', { from: 'usd', to: 'eur' })).content).toBe(
      '1 USD = 0.921 EUR (as of 2026-12-08 10:00:01 UTC)',
    );
    const news = await run(tools, 'av_news', { tickers: 'ibm' });
    expect(news.content).toContain('20261207 IBM beats (Example News, Bullish)');
    expect(news.citations?.[0]?.uri).toBe('https://news.example.com/ibm');
  });

  it('an invalid key is an auth failure', async () => {
    const c = conn({ api_key: 'wrong' });
    const r = await run(alphavantage.foreground!(c), 'av_quote', { symbol: 'IBM' });
    expect(r.isError).toBe(true);
    expect(c.authFailures).toHaveLength(1);
  });

  it('watchlist cycle submits one item per trading day, big movers first', async () => {
    const c = conn({ api_key: 'demo', watchlist: 'IBM, TSLA' });
    const sink = fakeSink();
    const r = await alphaVantageCycle(c, sink, new AbortController().signal);
    expect(r).toEqual({ items: 1, cursor: '2026-12-07' });
    expect(sink.items[0]).toMatchObject({ priority: 'high', external_id: 'alphavantage:watchlist:2026-12-07' });
    expect(sink.items[0]!.content.split('\n').slice(0, 2)).toEqual([
      'Watchlist close for 2026-12-07 — big moves: TSLA.',
      '- TSLA 223.66 (+2.66, -9.50%) on 2026-12-07; range 220.01–224.10, volume 3,912,345',
    ]);
    c.cursorValue = r.cursor;
    expect(await alphaVantageCycle(c, fakeSink(), new AbortController().signal)).toEqual({ items: 0 });
    expect(await alphaVantageCycle(conn(), fakeSink(), new AbortController().signal)).toEqual({ items: 0 });
    expect(alphavantage.background?.defaultSchedule).toMatchObject({
      kind: 'times',
      allowed_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    });
  });
});

describe('arXiv', () => {
  it('parses Atom feeds', () => {
    const feed = parseArxivFeed(fixture('arxiv.xml'));
    expect(feed.total).toBe(1234);
    expect(feed.papers).toHaveLength(2);
    expect(feed.papers[0]).toEqual({
      id: '2612.01234',
      version: 2,
      title: 'Nightly LoRA Consolidation for Personal Assistants',
      summary: "We study consolidating a user's interactions into low-rank adapters overnight, and find that it works.",
      authors: ['Ada Lovelace', 'Alan Turing'],
      published: Date.parse('2026-12-05T17:59:59Z'),
      updated: Date.parse('2026-12-06T18:00:00Z'),
      primary_category: 'cs.CL',
      categories: ['cs.CL', 'cs.LG'],
      abs_url: 'https://arxiv.org/abs/2612.01234v2',
      pdf_url: 'https://arxiv.org/pdf/2612.01234v2',
      comment: '12 pages, 3 figures',
      doi: '10.1234/abcd.5678',
    });
    // numeric-looking titles stay strings; old-style ids parse
    expect(feed.papers[1]).toMatchObject({
      id: 'hep-th/9901001',
      title: '0042',
      pdf_url: 'https://arxiv.org/pdf/hep-th/9901001',
    });
    expect(() => parseArxivFeed(fixture('arxiv-error.xml'))).toThrow(/incorrect id format/);
  });

  it('builds queries and recognises ids', () => {
    expect(buildArxivQuery('low rank "personal assistant"')).toBe('all:low AND all:rank AND all:"personal assistant"');
    expect(buildArxivQuery('ti:LoRA AND au:Hu', 'cs.CL')).toBe('(ti:LoRA AND au:Hu) AND cat:cs.CL');
    expect(() => buildArxivQuery('  ')).toThrow(/empty/);
    expect(splitArxivId('https://arxiv.org/abs/2401.01234v3')).toEqual({ id: '2401.01234', version: 3 });
    expect(splitArxivId('arXiv:2401.01234')).toEqual({ id: '2401.01234', version: null });
    expect(splitArxivId('https://arxiv.org/pdf/2401.01234.pdf')).toEqual({ id: '2401.01234', version: null });
    expect(splitArxivId('math.GT/0309136')).toEqual({ id: 'math.GT/0309136', version: null });
    expect(splitArxivId('hello')).toBeNull();
  });

  const arxivFetch = () =>
    fakeFetch(on('GET', 'export.arxiv.org/api/query', () => text(fixture('arxiv.xml'), 'application/atom+xml')));

  it('search and paper tools', async () => {
    const f = arxivFetch();
    const tools = arxiv.foreground!(fakeConn({ fetch: f }));
    const s = await run(tools, 'arxiv_search', { query: 'lora assistants', category: 'cs.CL', sort: 'submitted' });
    expect(s.content).toMatch(/^1234 result\(s\); showing 2:\n\n1\. Nightly LoRA Consolidation/);
    expect(s.content).toContain('Ada Lovelace, Alan Turing · 2026-12-05 · cs.CL · arXiv:2612.01234v2');
    const q = f.calls[0]!.url.searchParams;
    expect(q.get('search_query')).toBe('(all:lora AND all:assistants) AND cat:cs.CL');
    expect(q.get('sortBy')).toBe('submittedDate');
    const p = await run(tools, 'arxiv_paper', { ids: ['https://arxiv.org/abs/2612.01234v2'] });
    expect(f.calls[1]!.url.searchParams.get('id_list')).toBe('2612.01234v2');
    expect(p.content).toContain('PDF: https://arxiv.org/pdf/2612.01234v2');
    expect((await run(tools, 'arxiv_paper', { ids: ['bogus!'] })).content).toMatch(/not arXiv ids/);
  });

  it('digest cycle submits new papers since the cursor', async () => {
    const sink = fakeSink();
    const c = fakeConn({
      fetch: arxivFetch(),
      secrets: { query: 'lora' },
      cursor: String(Date.parse('2026-12-01T00:00:00Z')),
    });
    const r = await arxivCycle(c, sink, new AbortController().signal);
    const newest = Date.parse('2026-12-05T17:59:59Z');
    expect(r).toEqual({ items: 1, cursor: String(newest) });
    expect(sink.items[0]!.content.split('\n')[0]).toBe('1 new arXiv paper for "lora":');
    expect(sink.items[0]!.uris).toEqual(['https://arxiv.org/abs/2612.01234v2']);
    c.cursorValue = r.cursor;
    expect(await arxivCycle(c, fakeSink(), new AbortController().signal)).toEqual({ items: 0 });
    expect(await arxivCycle(fakeConn({ fetch: arxivFetch() }), fakeSink(), new AbortController().signal)).toEqual({
      items: 0,
    });
  });
});

describe('Internet Archive', () => {
  it('parses advanced search', () => {
    const r = parseIaSearch(fixtureJson('ia-search.json'));
    expect(r.total).toBe(1832);
    expect(r.docs).toHaveLength(2);
    expect(r.docs[0]).toEqual({
      identifier: 'Apollo11MissionFootage',
      title: 'Apollo 11 Mission Footage',
      mediatype: 'movies',
      date: '1969-07-20',
      creator: ['NASA', 'Johnson Space Center'],
      description: 'Raw footage of the "Eagle" landing. Public domain.',
      downloads: 120345,
      url: 'https://archive.org/details/Apollo11MissionFootage',
    });
    expect(r.docs[1]!.creator).toEqual(['NASA']);
    expect(fmtTimestamp('20240131120000')).toBe('2024-01-31 12:00');
    expect(toWaybackTimestamp('2024-01-31')).toBe('20240131');
    expect(() => toWaybackTimestamp('yesterday')).toThrow(/not a date/);
  });

  const iaFetch = () =>
    fakeFetch(
      on('GET', 'archive.org/advancedsearch.php', () => json(fixtureJson('ia-search.json'))),
      on('GET', 'archive.org/metadata/apollo-11-press-kit', () =>
        json({
          metadata: {
            identifier: 'apollo-11-press-kit',
            title: 'Apollo 11 Press Kit',
            mediatype: 'texts',
            creator: 'NASA',
            date: '1969',
            subject: ['apollo', 'nasa'],
            description: '<b>Press</b> kit.',
          },
          files: [
            { name: 'press kit.pdf', format: 'Text PDF', size: '1000', source: 'original' },
            { name: 'press kit_djvu.txt', format: 'DjVuTXT', source: 'derivative' },
          ],
        }),
      ),
      on('GET', 'archive.org/metadata/missing', () => json({})),
      on('GET', 'archive.org/wayback/available', (req) =>
        req.url.searchParams.get('url')!.includes('gone')
          ? json({ archived_snapshots: {} })
          : json({
              archived_snapshots: {
                closest: {
                  available: true,
                  url: 'http://web.archive.org/web/20240101000000/https://example.com/',
                  timestamp: '20240101000000',
                  status: '200',
                },
              },
            }),
      ),
      on('GET', 'web.archive.org/cdx/search/cdx', () =>
        json([
          ['timestamp', 'original', 'statuscode', 'mimetype'],
          ['20230101000000', 'https://example.com/', '200', 'text/html'],
          ['20240101000000', 'https://example.com/', '200', 'text/html'],
        ]),
      ),
      on(
        'GET',
        /^web\.archive\.org\/save\//,
        () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://web.archive.org/web/20261208000000/https://example.com/' },
          }),
      ),
    );

  it('search, item, wayback lookups and save', async () => {
    const f = iaFetch();
    const tools = archive.foreground!(fakeConn({ fetch: f }));
    const s = await run(tools, 'archive_search', {
      query: 'apollo 11',
      mediatype: 'movies',
      sort: 'downloads',
      limit: 2,
    });
    expect(s.content).toMatch(
      /^1832 item\(s\); showing 2:\n1\. Apollo 11 Mission Footage \[movies, 1969-07-20\] by NASA, Johnson Space Center/,
    );
    const q = f.calls[0]!.url.searchParams;
    expect(q.get('q')).toBe('(apollo 11) AND mediatype:movies');
    expect(q.getAll('fl[]')).toContain('identifier');
    expect(q.getAll('sort[]')).toEqual(['downloads desc']);

    const item = await run(tools, 'archive_item', { identifier: 'https://archive.org/details/apollo-11-press-kit' });
    expect(item.content).toContain('Apollo 11 Press Kit (texts)');
    expect(item.content).toContain(
      'Files (1):\n- press kit.pdf (Text PDF, 1000 B) https://archive.org/download/apollo-11-press-kit/press%20kit.pdf',
    );
    expect((await run(tools, 'archive_item', { identifier: 'missing' })).content).toMatch(/no item "missing"/);

    const snap = await run(tools, 'wayback_lookup', { url: 'example.com', date: '2024-01-01' });
    expect(snap.content).toBe(
      'Snapshot of https://example.com/ from 2024-01-01 00:00 (HTTP 200): https://web.archive.org/web/20240101000000/https://example.com/',
    );
    expect((await run(tools, 'wayback_lookup', { url: 'https://gone.example/' })).content).toMatch(/no snapshot/);
    const hist = await run(tools, 'wayback_lookup', { url: 'https://example.com/', history: true, limit: 5 });
    expect(hist.content.split('\n').slice(1)).toEqual([
      '2024-01-01 00:00  200  https://web.archive.org/web/20240101000000/https://example.com/',
      '2023-01-01 00:00  200  https://web.archive.org/web/20230101000000/https://example.com/',
    ]);
    expect(f.calls.at(-1)!.url.searchParams.get('limit')).toBe('-5');

    const saved = await run(tools, 'wayback_save', { url: 'https://example.com/' });
    expect(saved.content).toBe('Saved: https://web.archive.org/web/20261208000000/https://example.com/');
    expect(tools.find((t) => t.name === 'wayback_save')!.annotations.readOnlyHint).toBe(false);

    // HI-5: dot-segment identifiers rejected.
    expect((await run(tools, 'archive_item', { identifier: '..' })).isError).toBe(true);
    expect((await run(tools, 'archive_item', { identifier: '.' })).isError).toBe(true);

    // Low: wayback_save reports upstream error text from ensureOk before cancelling body.
    const errTools = archive.foreground!(
      fakeConn({
        fetch: fakeFetch(
          on('GET', /^web\.archive\.org\/save\//, () => new Response('capture blocked', { status: 502 })),
        ),
      }),
    );
    const failedSave = await run(errTools, 'wayback_save', { url: 'https://example.com/' });
    expect(failedSave.isError).toBe(true);
    expect(failedSave.content).toContain('capture blocked');

    // Low: Alpha Vantage empty daily series does not crash with TypeError.
    const emptyAv = alphavantage.foreground!(
      fakeConn({
        secrets: { api_key: 'demo' },
        fetch: fakeFetch(on('GET', 'www.alphavantage.co/query', () => json({ 'Time Series (Daily)': {} }))),
      }),
    );
    const emptyDaily = await run(emptyAv, 'av_daily', { symbol: 'AAPL' });
    expect(emptyDaily.isError).toBe(true);
    expect(emptyDaily.content).toContain('no daily prices');
  });
});
