import { AppManifest, InstallStep } from '@opentruffle/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertFeedUrl,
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
import { fakeConn, fakeFetch, fakeSink, fixture, on, run, text } from './helpers.js';

const NOW = Date.UTC(2026, 11, 8, 12, 0);
const RSS = 'application/rss+xml; charset=utf-8';
const ATOM = 'application/atom+xml';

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
    const r = await fetchFeed(f, 'https://jo.example.org/');
    expect(r).toMatchObject({ status: 'ok', url: 'https://jo.example.org/atom.xml', validators: { etag: '"v1"' } });
    await expect(fetchFeed(f, 'https://evil.example/rss')).rejects.toThrow(/this box/);
    expect(f.calls.map((c) => c.url.href)).toEqual([
      'https://jo.example.org/',
      'https://jo.example.org/atom.xml',
      'https://evil.example/rss',
    ]);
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
  });

  it('feeds_recent returns recent posts across feeds, newest first, with failures reported', async () => {
    const c = conn('https://news.example.com/rss https://jo.example.org/atom.xml https://down.example/feed');
    const tools = feeds.foreground!(c);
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
    expect((await run(feeds.foreground!(conn('https://down.example/feed')), FEEDS_RECENT_TOOL)).isError).toBe(true);
    const none = await run(feeds.foreground!(conn('')), FEEDS_RECENT_TOOL);
    expect(none.content).toBe('No feeds are configured.');
  });

  it('the cycle submits one digest per feed with new posts, then only what is new', async () => {
    const f = feedFetch();
    const c = conn('https://news.example.com/rss https://jo.example.org/atom.xml', f);
    const sink = fakeSink();
    const first = await feedsCycle(c, sink, new AbortController().signal);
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
    const second = await feedsCycle(c, sink, new AbortController().signal);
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
    c.cursor.set((await feedsCycle(c, sink, new AbortController().signal)).cursor!);
    body = body.replace(
      '<entry>',
      '<entry><title>Brand new</title><id>tag:new</id><link href="https://jo.example.org/new"/><updated>2026-12-08T11:00:00Z</updated></entry><entry>',
    );
    const r = await feedsCycle(c, sink, new AbortController().signal);
    expect(r.items).toBe(1);
    expect(sink.items.at(-1)!.content).toContain('1 new post on the feed "Jo’s blog"');
    expect(sink.items.at(-1)!.content).toContain('Brand new — https://jo.example.org/new');

    const down = conn('https://down.example/feed', f);
    down.cursor.set(JSON.stringify({ v: 1, feeds: { 'https://down.example/feed': { seen: ['abc'] } } }));
    const failed = await feedsCycle(down, sink, new AbortController().signal);
    expect(failed.error).toMatch(/no feed could be read/);
    expect(readCyclePosition(failed.cursor).feeds['https://down.example/feed']).toEqual({ seen: ['abc'] });
    expect(readCyclePosition('garbage')).toEqual({ v: 1, feeds: {} });
  });
});
