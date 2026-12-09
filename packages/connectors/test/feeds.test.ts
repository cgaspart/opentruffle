import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AppManifest, InstallStep } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertFeedUrl,
  checkFeedUrl,
  createFeedsApp,
  decodeEntities,
  discoverFeeds,
  FEED_LIST_PATTERN,
  FEEDS_BUNDLE_ID,
  FEEDS_RECENT_TOOL,
  type FeedsRecentResult,
  feeds,
  feedsCycle,
  fetchFeed,
  htmlToText,
  NotAFeedError,
  parseFeed,
  parseFeedList,
  readCyclePosition,
} from '../src/feeds/index.js';
import { builtinApps } from '../src/index.js';
import type { Lookup } from '../src/web/fetch.js';
import { fakeConn, fakeFetch, fakeSink, fixture, on, run, text } from './helpers.js';

const NOW = Date.UTC(2026, 11, 8, 12, 0);
const RSS = 'application/rss+xml; charset=utf-8';
const ATOM = 'application/atom+xml';

/** Fake DNS: public unless listed (so no test touches the network's resolver). */
const dns =
  (local: Record<string, string> = {}): Lookup =>
  async (host) => {
    const address = local[host] ?? '93.184.216.34';
    return [{ address, family: address.includes(':') ? 6 : 4 }];
  };
const lookup = dns();
const app = createFeedsApp({ lookup });
const net = { lookup };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('feed parsing', () => {
  it('reads RSS 2.0: plain text, absolute links, guids, dates, authors', () => {
    const f = parseFeed(fixture('feed-rss2.xml'), 'https://news.example.com/rss');
    expect(f).toMatchObject({
      format: 'rss',
      title: 'Example News & Views',
      link: 'https://news.example.com/',
      description: 'Daily headlines',
    });
    expect(f.entries).toEqual([
      {
        id: 'news-1001',
        title: 'Strix Halo boxes ship — finally',
        url: 'https://news.example.com/2026/12/08/strix-halo',
        summary: 'The first boxes are out. Reviews follow.',
        published: Date.UTC(2026, 11, 8, 7, 0),
        author: 'Ana Lima',
      },
      {
        id: 'https://news.example.com/2026/12/07/local-models',
        title: 'Local models get faster',
        url: 'https://news.example.com/2026/12/07/local-models',
        summary: 'Speculative decoding lands in more engines.',
        published: Date.UTC(2026, 11, 7, 18, 30),
      },
      // A javascript: link is dropped; the entry keeps a title-based id.
      {
        id: `Old news@${Date.UTC(2026, 10, 30, 9, 0)}`,
        title: 'Old news',
        summary: 'From last week',
        published: Date.UTC(2026, 10, 30, 9, 0),
      },
    ]);
  });

  it('reads Atom (html titles, alternate links, xhtml content, feed author fallback)', () => {
    const f = parseFeed(fixture('feed-atom.xml'), 'https://jo.example.org/atom.xml');
    expect(f).toMatchObject({ format: 'atom', title: 'Jo’s blog', link: 'https://jo.example.org/' });
    expect(f.entries[0]).toEqual({
      id: 'tag:jo.example.org,2026:feeds-are-back',
      title: 'Feeds are back',
      url: 'https://jo.example.org/posts/feeds-are-back',
      summary: 'Why I read everything through a feed reader.',
      published: Date.UTC(2026, 11, 8, 7, 15),
      author: 'Jo Park',
    });
    expect(f.entries[1]).toMatchObject({
      summary: 'A draft.',
      author: 'Guest Writer',
      url: 'https://jo.example.org/posts/draft',
    });
  });

  it('reads RSS 1.0 (RDF) and JSON Feed', () => {
    expect(parseFeed(fixture('feed-rdf.xml'), 'https://science.example.net/rss')).toMatchObject({
      format: 'rdf',
      title: 'Science Daily-ish',
      entries: [
        {
          id: 'https://science.example.net/a/1',
          title: 'A new battery chemistry',
          published: Date.UTC(2026, 11, 8, 6, 0),
          author: 'Lab Team',
        },
      ],
    });
    const j = parseFeed(fixture('feed.json'), 'https://micro.example.com/feed.json');
    expect(j.format).toBe('json');
    expect(j.entries.map((e) => [e.id, e.title, e.summary])).toEqual([
      ['2', 'Shipping a feed reader today.', undefined],
      ['1', 'Hello world', 'First post'],
    ]);
  });

  it('refuses what is not a feed, and finds the feeds an HTML page advertises', () => {
    expect(() => parseFeed('', 'https://x.example')).toThrow(NotAFeedError);
    expect(() => parseFeed('{"hello":1}')).toThrow(/not a JSON Feed/);
    expect(() => parseFeed('<root><a/></root>')).toThrow(/not RSS, Atom or JSON Feed/);
    try {
      parseFeed(fixture('feed-page.html'), 'https://jo.example.org/');
      expect.unreachable();
    } catch (err) {
      expect((err as NotAFeedError).discovered).toEqual([
        'https://jo.example.org/atom.xml',
        'https://jo.example.org/rss.xml',
      ]);
    }
    expect(
      discoverFeeds('<link rel="alternate" type="application/rss+xml" href="javascript:x">', 'https://a.b/'),
    ).toEqual([]);
  });

  it('flattens markup and decodes entities safely', () => {
    expect(htmlToText('<p>a&nbsp;<b>b</b></p><style>x{}</style><p>&#x1F600; &#0; &#xD800; &bogus;</p>')).toBe(
      'a b 😀 &bogus;',
    );
    expect(decodeEntities('&amp;lt;')).toBe('&lt;');
  });

  it('reads a feed whose entries carry escaped HTML with thousands of entities', () => {
    // 25 entries × 500 `&lt;`/`&gt;`/`&amp;` used to be refused as "malformed XML" (an expansion-count cap).
    const body = '&lt;p&gt;hello &amp; goodbye&lt;/p&gt;'.repeat(100);
    const items = Array.from(
      { length: 25 },
      (_, i) => `<item><title>Post ${i}</title><guid>g${i}</guid><description>${body}</description></item>`,
    ).join('');
    const f = parseFeed(
      `<?xml version="1.0"?><rss version="2.0"><channel><title>Blog</title>${items}</channel></rss>`,
      'https://blog.example/rss',
    );
    expect(f.entries).toHaveLength(25);
    expect(f.entries[24]!.summary).toContain('hello & goodbye');
  });

  it('looks for feed links in linear time on a page of unclosed or oversized tags', () => {
    const real = '<link rel="alternate" type="application/rss+xml" href="/feed.xml">';
    const t0 = performance.now();
    expect(discoverFeeds('<link'.repeat(50_000), 'https://a.b/')).toEqual([]);
    expect(discoverFeeds(`<link ${'a'.repeat(200_000)}>`, 'https://a.b/')).toEqual([]);
    expect(discoverFeeds(`${real}${'<link'.repeat(50_000)}`, 'https://a.b/')).toEqual(['https://a.b/feed.xml']);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it('rejects XML DOCTYPE/ENTITY declarations, handles unclosed script/style linearly, and caps text depth', () => {
    expect(() =>
      parseFeed(
        '<?xml version="1.0"?><!DOCTYPE rss [ <!ENTITY lol "lol"> ]><rss><channel><title>&lol;</title></channel></rss>',
        'https://evil.example/rss',
      ),
    ).toThrow(NotAFeedError);
    // Nested/malformed DOCTYPE trick that bypassed single-pass regex stripping.
    expect(() =>
      parseFeed(
        '<!DOCTYPE foo [ <!ENTITY a "x"> ]><!DOCTYPE rss [ <!ENTITY b "&a;&a;"> ]><rss><channel><title>&b;</title></channel></rss>',
      ),
    ).toThrow(/DOCTYPE|ENTITY/);
    // Linear-time handling of thousands of unclosed <script>/<style> tags.
    const t0 = performance.now();
    const evilHtml = `${'<script>'.repeat(5_000)}tail`;
    expect(htmlToText(evilHtml)).toBe('');
    expect(performance.now() - t0).toBeLessThan(200);
    // Deeply nested XHTML inside Atom entry is bounded cleanly by text() depth cap (64).
    const deep = `${'<div>'.repeat(80)}deep text${'</div>'.repeat(80)}`;
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>1</id><title>E</title><content type="xhtml">${deep}</content></entry></feed>`;
    const parsedDeep = parseFeed(atom, 'https://a.example/atom');
    expect(parsedDeep.entries[0]?.summary).toBeUndefined();
  });
});

describe('subscriptions and URL checks', () => {
  it('parses the install answer into feed URLs', () => {
    expect(
      parseFeedList(
        ' https://a.example/rss,  news.example.com/feed\nhttps://a.example/rss#top ftp://x.example nope:// ',
      ),
    ).toEqual({
      feeds: ['https://a.example/rss', 'https://news.example.com/feed'],
      invalid: ['ftp://x.example', 'nope://'],
    });
    const re = new RegExp(FEED_LIST_PATTERN);
    expect(re.test('https://a.example/rss')).toBe(true);
    expect(re.test('https://a.example/rss, http://b.example/feed.xml')).toBe(true);
    expect(re.test('a.example/rss')).toBe(false);
    expect(re.test('')).toBe(false);
  });

  it('never fetches this box itself', () => {
    expect(() => assertFeedUrl('http://localhost:8080/rss')).toThrow(/this box/);
    expect(() => assertFeedUrl('http://127.0.0.1/rss')).toThrow(/this box/);
    expect(() => assertFeedUrl('http://[::1]/rss')).toThrow(/this box/);
    expect(() => assertFeedUrl('http://169.254.169.254/latest')).toThrow(/this box/);
    expect(() => assertFeedUrl('file:///etc/passwd')).toThrow(/only http and https/);
    // A self-hosted reader on the LAN is fine.
    expect(assertFeedUrl('http://192.168.1.20/freshrss/feed').hostname).toBe('192.168.1.20');
    // Trailing dots, *.internal, and CGNAT 100.64.0.0/10 are always refused.
    expect(() => assertFeedUrl('http://localhost./rss')).toThrow(/this box/);
    expect(() => assertFeedUrl('http://metadata.google.internal/rss')).toThrow(/this box/);
    expect(() => assertFeedUrl('http://host.containers.internal/rss')).toThrow(/this box/);
    expect(() => assertFeedUrl('http://100.64.0.1/rss')).toThrow(/CGNAT/);
  });

  it('blocks public feeds from pivoting to private LAN via redirects or HTML autodiscovery', async () => {
    const netMap = dns({
      'lan.example': '192.168.1.20',
      'tail.example': '100.100.1.5',
    });
    const f = fakeFetch(
      on(
        'GET',
        'pub-redir.example/rss',
        () => new Response(null, { status: 302, headers: { location: 'http://192.168.1.20/secret' } }),
      ),
      on('GET', 'pub-html.example/', () =>
        text(
          '<html><head><link rel="alternate" type="application/atom+xml" href="http://lan.example/private.xml"></head></html>',
          'text/html',
        ),
      ),
      on('GET', 'lan.example/page', () =>
        text(
          '<html><head><link rel="alternate" type="application/atom+xml" href="http://192.168.1.20/atom.xml"></head></html>',
          'text/html',
        ),
      ),
      on('GET', '192.168.1.20/atom.xml', () => text(fixture('feed-atom.xml'), ATOM)),
    );
    await expect(fetchFeed(f, 'https://pub-redir.example/rss', { lookup: netMap })).rejects.toThrow(/private network/);
    await expect(fetchFeed(f, 'https://pub-html.example/', { lookup: netMap })).rejects.toThrow(/private network/);
    await expect(fetchFeed(f, 'http://tail.example/rss', { lookup: netMap })).rejects.toThrow(/CGNAT/);
    // A root-private LAN subscription can still autodiscover a feed on the LAN.
    expect(await fetchFeed(f, 'http://lan.example/page', { lookup: netMap })).toMatchObject({ status: 'ok' });
  });

  it('checks every redirect hop and follows autodiscovery once', async () => {
    const f = fakeFetch(
      on('GET', 'jo.example.org/', () => text(fixture('feed-page.html'), 'text/html')),
      on('GET', 'jo.example.org/atom.xml', () => text(fixture('feed-atom.xml'), ATOM, 200, { etag: '"v1"' })),
      on(
        'GET',
        'evil.example/rss',
        () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:7301/v1' } }),
      ),
    );
    const r = await fetchFeed(f, 'https://jo.example.org/', net);
    expect(r).toMatchObject({
      status: 'ok',
      url: 'https://jo.example.org/atom.xml',
      discovered: 'https://jo.example.org/atom.xml',
      validators: { etag: '"v1"' },
    });
    await expect(fetchFeed(f, 'https://evil.example/rss', net)).rejects.toThrow(/this box/);
    expect(f.calls.map((c) => c.url.href)).toEqual([
      'https://jo.example.org/',
      'https://jo.example.org/atom.xml',
      'https://evil.example/rss',
    ]);
  });

  it('refuses host names that resolve to this box: first hop, redirect hop and discovered feed link', async () => {
    const local = dns({
      '127.0.0.1.nip.io': '127.0.0.1',
      'localtest.me': '127.0.0.1',
      'six.example': '::1',
      'lan.example': '192.168.1.20',
    });
    await expect(checkFeedUrl('http://127.0.0.1.nip.io:8080/v1', { lookup: local })).rejects.toThrow(
      /127\.0\.0\.1\.nip\.io resolves to this box \(127\.0\.0\.1\)/,
    );
    expect((await checkFeedUrl('http://lan.example/freshrss', { lookup: local })).host).toBe('lan.example');
    await expect(checkFeedUrl('https://nowhere.example/', { lookup: async () => [] })).rejects.toThrow(
      /cannot resolve/,
    );

    const f = fakeFetch(
      on('GET', 'lan.example/freshrss', () => text(fixture('feed-atom.xml'), ATOM)),
      on(
        'GET',
        'hop.example/rss',
        () => new Response(null, { status: 301, headers: { location: 'http://six.example:7301/slots' } }),
      ),
      on('GET', 'page.example/', () =>
        text(
          '<html><head><link rel="alternate" type="application/atom+xml" href="http://localtest.me:8080/v1"></head></html>',
          'text/html',
        ),
      ),
    );
    const o = { lookup: local };
    await expect(fetchFeed(f, 'http://127.0.0.1.nip.io:8080/v1', o)).rejects.toThrow(/resolves to this box/);
    await expect(fetchFeed(f, 'https://hop.example/rss', o)).rejects.toThrow(
      /six\.example resolves to this box \(::1\)/,
    );
    await expect(fetchFeed(f, 'https://page.example/', o)).rejects.toThrow(/localtest\.me resolves to this box/);
    // A self-hosted reader on the LAN is fine.
    expect(await fetchFeed(f, 'http://lan.example/freshrss', o)).toMatchObject({ status: 'ok' });
    // Only the hosts that are not this box were ever asked.
    expect(f.calls.map((c) => c.url.host)).toEqual(['hop.example', 'page.example', 'lan.example']);
  });

  it('checks the address again when the socket connects (DNS rebinding)', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.setHeader('content-type', RSS);
      res.end(fixture('feed-rss2.xml'));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    let lookups = 0;
    const rebinding: Lookup = async () => [
      lookups++ === 0 ? { address: '93.184.216.34', family: 4 } : { address: '127.0.0.1', family: 4 },
    ];
    try {
      await expect(
        fetchFeed(globalThis.fetch, `http://rebind.example:${port}/rss`, { lookup: rebinding }),
      ).rejects.toThrow(/resolves to a local address \(127\.0\.0\.1\)/);
      expect(lookups).toBeGreaterThanOrEqual(2);
      expect(hits).toBe(0);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('RSS & Atom feeds app', () => {
  const feedFetch = () =>
    fakeFetch(
      on('GET', 'news.example.com/rss', (req) =>
        req.headers['if-none-match'] === '"n1"'
          ? new Response(null, { status: 304 })
          : text(fixture('feed-rss2.xml'), RSS, 200, { etag: '"n1"' }),
      ),
      on('GET', 'jo.example.org/atom.xml', () => text(fixture('feed-atom.xml'), ATOM)),
      on('GET', 'down.example/feed', () => new Response('gone', { status: 500 })),
    );
  const conn = (list: string, f = feedFetch()) =>
    fakeConn({ appId: FEEDS_BUNDLE_ID, secrets: { feeds: list }, fetch: f });

  it('is registered with a valid manifest and an hourly cycle', () => {
    expect(builtinApps).toContain(feeds);
    const m = AppManifest.parse(feeds.manifest);
    expect(m.connections).toBe('multi');
    expect(m.install_steps.map((s) => InstallStep.parse(s).id)).toEqual(['feeds']);
    expect(feeds.background?.defaultSchedule).toEqual({ kind: 'interval', every: '1h' });
    expect(app.manifest).toBe(feeds.manifest);
  });

  it('feeds_recent returns recent posts across feeds, newest first, with failures reported', async () => {
    const c = conn('https://news.example.com/rss https://jo.example.org/atom.xml https://down.example/feed');
    const tools = app.foreground!(c);
    const list = await run(tools, 'feeds_list');
    expect(list.content).toContain('3 feed(s)');

    const r = await run(tools, FEEDS_RECENT_TOOL, { hours: 24 });
    expect(r.isError).toBeFalsy();
    const data = r.data as FeedsRecentResult;
    expect(data.items.map((i) => i.title)).toEqual([
      'Feeds are back',
      'Strix Halo boxes ship — finally',
      'Local models get faster',
    ]);
    expect(data.items[1]).toMatchObject({
      feed_url: 'https://news.example.com/rss',
      feed_title: 'Example News & Views',
      url: 'https://news.example.com/2026/12/08/strix-halo',
    });
    expect(data.feeds).toEqual([
      { url: 'https://news.example.com/rss', title: 'Example News & Views', ok: true, items: 2 },
      { url: 'https://jo.example.org/atom.xml', title: 'Jo’s blog', ok: true, items: 1 },
      expect.objectContaining({ url: 'https://down.example/feed', ok: false, items: 0 }),
    ]);
    expect(r.content).toContain('Unreadable: https://down.example/feed');
    expect(r.citations?.map((x) => x.uri)).toContain('https://jo.example.org/posts/feeds-are-back');

    const filtered = await run(tools, FEEDS_RECENT_TOOL, { feed: 'jo.example' });
    expect((filtered.data as FeedsRecentResult).items).toHaveLength(1);
    expect((await run(tools, FEEDS_RECENT_TOOL, { feed: 'nothing' })).content).toMatch(/No configured feed matches/);
  });

  it('feeds_recent fails when no feed can be read, and says when none are configured', async () => {
    expect((await run(app.foreground!(conn('https://down.example/feed')), FEEDS_RECENT_TOOL)).isError).toBe(true);
    const none = await run(app.foreground!(conn('')), FEEDS_RECENT_TOOL);
    expect(none.content).toBe('No feeds are configured.');
  });

  it('the cycle submits one digest per feed with new posts, then only what is new', async () => {
    const f = feedFetch();
    const c = conn('https://news.example.com/rss https://jo.example.org/atom.xml', f);
    const sink = fakeSink();
    const first = await app.background!.cycle(c, sink, new AbortController().signal);
    // First sync: only the last day counts (the week-old posts are marked seen).
    expect(first.items).toBe(2);
    expect(sink.items.map((i) => i.content.split('\n')[0])).toEqual([
      '2 new posts on the feed "Example News & Views" (https://news.example.com/rss):',
      '1 new post on the feed "Jo’s blog" (https://jo.example.org/atom.xml):',
    ]);
    expect(sink.items[0]).toMatchObject({
      app_id: FEEDS_BUNDLE_ID,
      connection_id: 'conn-1',
      priority: 'low',
      occurred_at: Date.UTC(2026, 11, 8, 7, 0),
      uris: ['https://news.example.com/2026/12/08/strix-halo', 'https://news.example.com/2026/12/07/local-models'],
    });
    expect(sink.items[0]!.content).toContain(
      '- Strix Halo boxes ship — finally — https://news.example.com/2026/12/08/strix-halo (by Ana Lima)',
    );
    expect(sink.items[0]!.external_id).toMatch(/^feeds:[\w-]{16}:[\w-]{16}$/);
    const pos = readCyclePosition(first.cursor);
    expect(pos.feeds['https://news.example.com/rss']).toMatchObject({ etag: '"n1"' });
    expect(pos.feeds['https://jo.example.org/atom.xml']!.seen).toHaveLength(2);

    // Second run: the RSS feed answers 304, the Atom feed has nothing new.
    c.cursor.set(first.cursor!);
    const second = await app.background!.cycle(c, sink, new AbortController().signal);
    expect(second.items).toBe(0);
    expect(sink.items).toHaveLength(2);
    expect(f.calls.filter((x) => x.url.host === 'news.example.com').at(-1)!.headers['if-none-match']).toBe('"n1"');
    expect(readCyclePosition(second.cursor)).toEqual(pos);
  });

  it('a post added later is new; a failing feed keeps its position; all failing is a cycle error', async () => {
    let body = fixture('feed-atom.xml');
    const f = fakeFetch(
      on('GET', 'jo.example.org/atom.xml', () => text(body, ATOM)),
      on('GET', 'down.example/feed', () => new Response('nope', { status: 503 })),
    );
    const c = conn('https://jo.example.org/atom.xml', f);
    const sink = fakeSink();
    c.cursor.set((await feedsCycle(c, sink, new AbortController().signal, net)).cursor!);
    body = body.replace(
      '<entry>',
      '<entry><title>Brand new</title><id>tag:new</id><link href="https://jo.example.org/new"/><updated>2026-12-08T11:00:00Z</updated></entry><entry>',
    );
    const r = await app.background!.cycle(c, sink, new AbortController().signal);
    expect(r.items).toBe(1);
    expect(sink.items.at(-1)!.content).toContain('1 new post on the feed "Jo’s blog"');
    expect(sink.items.at(-1)!.content).toContain('Brand new — https://jo.example.org/new');

    const down = conn('https://down.example/feed', f);
    down.cursor.set(JSON.stringify({ v: 1, feeds: { 'https://down.example/feed': { seen: ['abc'] } } }));
    const failed = await feedsCycle(down, sink, new AbortController().signal, net);
    expect(failed.error).toMatch(/no feed could be read/);
    expect(readCyclePosition(failed.cursor).feeds['https://down.example/feed']).toEqual({ seen: ['abc'] });
    expect(readCyclePosition('garbage')).toEqual({ v: 1, feeds: {} });
  });

  it('a website subscription polls its discovered feed with the feed validators, and rediscovers when it is gone', async () => {
    const FEED_LM = 'Mon, 08 Dec 2026 07:15:00 GMT';
    let advertised = '/atom.xml';
    let atomGone = false;
    const f = fakeFetch(
      // A static page older than the feed: it would answer 304 to the feed's Last-Modified.
      on('GET', /^blog\.example\/$/, (req) =>
        req.headers['if-modified-since'] || req.headers['if-none-match']
          ? new Response(null, { status: 304 })
          : text(
              `<html><head><link rel="alternate" type="application/atom+xml" href="${advertised}"></head></html>`,
              'text/html',
              200,
              {
                'last-modified': 'Mon, 01 Dec 2026 00:00:00 GMT',
              },
            ),
      ),
      on('GET', 'blog.example/atom.xml', (req) =>
        atomGone
          ? new Response('gone', { status: 410 })
          : req.headers['if-modified-since'] === FEED_LM
            ? new Response(null, { status: 304 })
            : text(fixture('feed-atom.xml'), ATOM, 200, { 'last-modified': FEED_LM }),
      ),
      on('GET', 'blog.example/new-feed.xml', () => text(fixture('feed-rss2.xml'), RSS, 200, { etag: '"r1"' })),
    );
    const c = conn('https://blog.example/', f);
    const sink = fakeSink();
    const cycle = () => app.background!.cycle(c, sink, new AbortController().signal);

    const first = await cycle();
    expect(first.items).toBe(1);
    expect(readCyclePosition(first.cursor).feeds['https://blog.example/']).toMatchObject({
      resolved: 'https://blog.example/atom.xml',
      last_modified: FEED_LM,
    });
    c.cursor.set(first.cursor!);

    // Second poll: straight to the feed, with the feed's validators; the page is not asked.
    f.calls.length = 0;
    const second = await cycle();
    expect(second.items).toBe(0);
    expect(f.calls.map((x) => [x.url.href, x.headers['if-modified-since']])).toEqual([
      ['https://blog.example/atom.xml', FEED_LM],
    ]);
    expect(readCyclePosition(second.cursor)).toEqual(readCyclePosition(first.cursor));

    // The feed moved: the page is read again without validators and the new feed is remembered.
    atomGone = true;
    advertised = '/new-feed.xml';
    f.calls.length = 0;
    const third = await cycle();
    expect(third.error).toBeUndefined();
    expect(f.calls.map((x) => x.url.href)).toEqual([
      'https://blog.example/atom.xml',
      'https://blog.example/',
      'https://blog.example/new-feed.xml',
    ]);
    expect(f.calls[1]!.headers['if-modified-since']).toBeUndefined();
    expect(f.calls[1]!.headers['if-none-match']).toBeUndefined();
    const pos = readCyclePosition(third.cursor).feeds['https://blog.example/']!;
    expect(pos).toMatchObject({ resolved: 'https://blog.example/new-feed.xml', etag: '"r1"' });
    expect(pos.last_modified).toBeUndefined();
  });

  it('a transient failure of the discovered feed keeps its position without reading the page', async () => {
    const f = fakeFetch(on('GET', 'blog.example/atom.xml', () => new Response('busy', { status: 503 })));
    const c = conn('https://blog.example/', f);
    const before = { seen: ['abc'], etag: '"a1"', resolved: 'https://blog.example/atom.xml' };
    c.cursor.set(JSON.stringify({ v: 1, feeds: { 'https://blog.example/': before } }));
    const r = await app.background!.cycle(c, fakeSink(), new AbortController().signal);
    expect(r.error).toMatch(/no feed could be read/);
    expect(f.calls.map((x) => x.url.href)).toEqual(['https://blog.example/atom.xml']);
    expect(f.calls[0]!.headers['if-none-match']).toBe('"a1"');
    expect(readCyclePosition(r.cursor).feeds['https://blog.example/']).toEqual(before);
  });
});
