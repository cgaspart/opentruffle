import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { defaultSettings, type Settings } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { guardedLookup } from '../src/web/fetch.js';
import { ensureOk, requestJson } from '../src/web/http.js';
import {
  classifyIp,
  createWebTools,
  dedupeHits,
  extractPage,
  formatSearch,
  normalizeUrl,
  parseBrave,
  parseExa,
  parseSearxng,
  type WebPage,
  webFetch,
  webSearch,
} from '../src/web/index.js';
import { stripTags } from '../src/web/providers.js';
import { fakeFetch, fixture, fixtureJson, json, on, run, silentLogger, text, toolCtx } from './helpers.js';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

describe('SearXNG parser', () => {
  const r = parseSearxng(fixtureJson('searxng.json'), 'fallback');

  it('maps results, drops non-http URLs and merges duplicates', () => {
    expect(r.provider).toBe('searxng');
    expect(r.query).toBe('strix halo llama.cpp');
    expect(r.hits.map((h) => h.url)).toEqual([
      'https://github.com/ggml-org/llama.cpp/discussions/12345',
      'https://news.example.org/strix',
      'https://www.phoronix.com/review/amd-strix-halo-llm',
    ]);
    const gh = r.hits[0]!;
    expect(gh.title).toBe('Vulkan performance on Strix Halo');
    expect(gh.source).toBe('google, duckduckgo');
    expect(gh.published).toBe(Date.parse('2026-10-02T00:00:00Z'));
    expect(gh.score).toBe(4.5);
    const phoronix = r.hits[2]!;
    // the duplicate's engine is merged in; its empty snippet does not replace the first one
    expect(phoronix.source).toBe('bing, brave');
    expect(phoronix.snippet).toContain('Framework Desktop');
    expect(phoronix.thumbnail).toBe('https://www.phoronix.com/assets/thumb.jpg');
    expect(phoronix.published).toBeUndefined();
  });

  it('keeps answers, the infobox, suggestions and failing engines', () => {
    expect(r.answers).toEqual(["Strix Halo is AMD's Ryzen AI Max series."]);
    expect(r.infobox).toEqual({
      title: 'AMD Ryzen AI Max',
      content: 'Series of APUs codenamed Strix Halo.',
      url: 'https://en.wikipedia.org/wiki/Ryzen_AI_Max',
      attributes: [{ label: 'Release', value: '2025' }],
    });
    expect(r.suggestions).toEqual(['strix halo rocm', 'strix halo vulkan']);
    expect(r.unresponsive).toEqual(['qwant (timeout)', 'startpage (CAPTCHA)']);
  });

  it('accepts legacy string answers and tolerates garbage', () => {
    expect(parseSearxng({ answers: ['42'] }, 'q').answers).toEqual(['42']);
    const empty = parseSearxng('not json', 'q');
    expect(empty).toMatchObject({ query: 'q', hits: [], answers: [], suggestions: [], unresponsive: [] });
    expect(parseSearxng({ results: [{ url: 'https://a.example/', title: '' }] }, 'q').hits[0]!.title).toBe(
      'https://a.example/',
    );
  });

  it('normalizes URLs for dedupe', () => {
    expect(normalizeUrl('https://www.Example.com/a/?utm_source=x&b=1#frag')).toBe('example.com/a?b=1');
    expect(normalizeUrl('http://example.com/a')).toBe('example.com/a');
    expect(normalizeUrl('ftp://example.com')).toBeNull();
    expect(normalizeUrl('not a url')).toBeNull();
    expect(dedupeHits([{ title: 'a', url: 'https://x.org/p?fbclid=1', snippet: '' }])[0]!.url).toBe('https://x.org/p');
  });

  it('formats results for the model', () => {
    const out = formatSearch(r);
    expect(out).toContain('Web results for "strix halo llama.cpp" (searxng):');
    expect(out).toContain("Answer: Strix Halo is AMD's Ryzen AI Max series.");
    expect(out).toContain('[1] Vulkan performance on Strix Halo (2026-10-02)');
    expect(out).toContain('Related searches: strix halo rocm; strix halo vulkan');
    expect(formatSearch({ ...r, hits: [], answers: [], infobox: undefined } as never)).toContain(
      'Engines that failed: qwant (timeout)',
    );
  });
});

describe('hosted providers', () => {
  it('parses Brave', () => {
    const r = parseBrave(fixtureJson('brave.json'), 'q');
    expect(r.query).toBe('sourdough hydration');
    expect(r.hits).toHaveLength(2);
    expect(r.hits[0]).toMatchObject({
      title: 'The Sourdough Hydration Guide',
      snippet: 'How much water? A guide to hydration & crumb. … 75% is a good start.',
      source: 'Bread Example',
      thumbnail: 'https://imgs.search.brave.com/x.jpg',
    });
    expect(r.hits[1]!.snippet).toBe("Compute 'baker's percentages'.");
    expect(r.suggestions).toEqual(['sourdough bread hydration']);
  });

  it('parses Exa', () => {
    const r = parseExa(fixtureJson('exa.json'), 'lora');
    expect(r.query).toBe('lora');
    expect(r.hits[0]).toMatchObject({
      title: 'LoRA: Low-Rank Adaptation of Large Language Models',
      source: 'Edward J. Hu',
      snippet: 'We propose Low-Rank Adaptation, or LoRA, … which freezes the pretrained model weights',
    });
    expect(r.hits[1]!.title).toBe('https://example.com/blog');
    expect(r.hits[1]!.snippet).toContain('adapters');
  });
});

describe('webSearch', () => {
  it('queries SearXNG with format=json and limits results', async () => {
    const f = fakeFetch(on('GET', '127.0.0.1:7304/search', () => json(fixtureJson('searxng.json'))));
    const r = await webSearch('strix halo', {
      fetch: f,
      provider: 'searxng',
      searxngUrl: 'http://127.0.0.1:7304/',
      limit: 2,
      language: 'en-US',
    });
    expect(r.hits).toHaveLength(2);
    const q = f.calls[0]!.url.searchParams;
    expect(q.get('q')).toBe('strix halo');
    expect(q.get('format')).toBe('json');
    expect(q.get('language')).toBe('en-US');
  });

  it('explains a SearXNG without the JSON format', async () => {
    const f = fakeFetch(on('GET', '127.0.0.1:7304/search', () => text('Forbidden', 'text/plain', 403)));
    await expect(
      webSearch('x', { fetch: f, provider: 'searxng', searxngUrl: 'http://127.0.0.1:7304' }),
    ).rejects.toThrow(/search\.formats/);
  });

  it('uses Brave with the key, and falls back to SearXNG without one', async () => {
    const f = fakeFetch(
      on('GET', 'api.search.brave.com/res/v1/web/search', () => json(fixtureJson('brave.json'))),
      on('GET', '127.0.0.1:7304/search', () => json(fixtureJson('searxng.json'))),
    );
    const brave = await webSearch('bread', {
      fetch: f,
      provider: 'brave',
      apiKey: 'k1',
      searxngUrl: 'http://127.0.0.1:7304',
    });
    expect(brave.provider).toBe('brave');
    expect(f.calls[0]!.headers['x-subscription-token']).toBe('k1');
    const fallback = await webSearch('bread', { fetch: f, provider: 'brave', searxngUrl: 'http://127.0.0.1:7304' });
    expect(fallback.provider).toBe('searxng');
    expect(fallback.note).toMatch(/no API key/);
  });

  it('posts to Exa', async () => {
    const f = fakeFetch(on('POST', 'api.exa.ai/search', () => json(fixtureJson('exa.json'))));
    const r = await webSearch('lora', { fetch: f, provider: 'exa', apiKey: 'e1', searxngUrl: 'http://x', limit: 3 });
    expect(r.hits).toHaveLength(2);
    expect(f.calls[0]!.headers['x-api-key']).toBe('e1');
    expect(JSON.parse(f.calls[0]!.body!)).toMatchObject({ query: 'lora', numResults: 3 });
  });
});

describe('page extraction', () => {
  it('reads OpenGraph metadata and the article text', () => {
    const p = extractPage(fixture('article.html'), 'https://kitchen.example.com/ragu?ref=1');
    expect(p.article).toBe(true);
    expect(p.meta).toMatchObject({
      title: 'Slow Cooking the Perfect Ragù',
      description: 'Why three hours on a low flame makes all the difference.',
      siteName: 'The Kitchen Journal',
      image: 'https://kitchen.example.com/images/ragu.jpg',
      published: Date.parse('2026-09-12T10:00:00Z'),
      author: 'Giulia Rossi',
      lang: 'en',
      canonical: 'https://kitchen.example.com/ragu',
    });
    expect(p.text).toContain('## The soffritto');
    expect(p.text).toMatch(/- 1 onion\n- 2 carrots/);
    expect(p.text).toContain('```\nsimmer(hours=3, flame="low")\n```');
    expect(p.text).not.toContain('window.tracking');
    expect(p.text).not.toContain('All rights reserved');
    expect(p.text).not.toContain('Recipes');
  });

  it('flattens non-article pages without their chrome', () => {
    const html =
      '<html><head><title>Tiny</title></head><body><nav>Menu</nav><div>Hello <b>world</b></div><footer>foot</footer></body></html>';
    const p = extractPage(html, 'https://t.example/');
    expect(p.article).toBe(false);
    expect(p.title).toBe('Tiny');
    expect(p.text).toBe('Hello world');
  });
});

describe('web_fetch address checks', () => {
  it('classifies addresses', () => {
    expect(classifyIp('127.0.0.1')).toBe('local');
    expect(classifyIp('169.254.169.254')).toBe('local');
    expect(classifyIp('0.0.0.0')).toBe('local');
    expect(classifyIp('::1')).toBe('local');
    expect(classifyIp('::ffff:127.0.0.1')).toBe('local');
    expect(classifyIp('::ffff:7f00:1')).toBe('local');
    expect(classifyIp('fe80::1%eth0')).toBe('local');
    expect(classifyIp('10.1.2.3')).toBe('private');
    expect(classifyIp('172.20.0.1')).toBe('private');
    expect(classifyIp('192.168.1.10')).toBe('private');
    expect(classifyIp('100.100.1.1')).toBe('private');
    expect(classifyIp('fd12::1')).toBe('private');
    expect(classifyIp('8.8.8.8')).toBe('public');
    expect(classifyIp('2606:4700::1111')).toBe('public');
    // IPv4 embedded in IPv6: NAT64, IPv4-compatible, 6to4, Teredo
    expect(classifyIp('64:ff9b::7f00:1')).toBe('local');
    expect(classifyIp('64:ff9b::127.0.0.1')).toBe('local');
    expect(classifyIp('64:ff9b::a9fe:a9fe')).toBe('local');
    expect(classifyIp('64:ff9b::c0a8:101')).toBe('private');
    expect(classifyIp('64:ff9b::808:808')).toBe('public');
    expect(classifyIp('64:ff9b:1::808:808')).toBe('private');
    expect(classifyIp('::127.0.0.1')).toBe('local');
    expect(classifyIp('::7f00:1')).toBe('local');
    expect(classifyIp('::a00:1')).toBe('private');
    expect(classifyIp('::')).toBe('local');
    expect(classifyIp('2002:7f00:1::')).toBe('local');
    expect(classifyIp('2002:c0a8:101::1')).toBe('private');
    expect(classifyIp('2002:808:808::1')).toBe('public');
    expect(classifyIp('2001:0:4136:e378:8000:63bf:80ff:fffe')).toBe('local');
    expect(classifyIp('0:0:0:0:0:ffff:7f00:1')).toBe('local');
    expect(classifyIp('ff02::1')).toBe('local');
    expect(classifyIp('fec0::1')).toBe('private');
    // not an address: never public
    expect(classifyIp('1.2.3')).toBe('local');
    expect(classifyIp('::g')).toBe('local');
  });

  it('checks every address at connect time', async () => {
    const lookup = guardedLookup({
      lookup: async (h) =>
        h === 'ok.example'
          ? [
              { address: '93.184.216.34', family: 4 },
              { address: '2606:2800::1', family: 6 },
            ]
          : [
              { address: '93.184.216.34', family: 4 },
              { address: '127.0.0.1', family: 4 },
            ],
    });
    const call = (host: string, options: Record<string, unknown>) =>
      new Promise<unknown[]>((resolve) => {
        (lookup as unknown as (h: string, o: unknown, cb: (...a: unknown[]) => void) => void)(host, options, (...a) =>
          resolve(a),
        );
      });
    expect(await call('ok.example', { all: true })).toEqual([
      null,
      [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800::1', family: 6 },
      ],
    ]);
    expect(await call('ok.example', { family: 6 })).toEqual([null, '2606:2800::1', 6]);
    const [err] = await call('mixed.example', { all: true });
    expect(String(err)).toMatch(/mixed.example resolves to a local address \(127.0.0.1\)/);
  });

  it('refuses a DNS answer that turns local between the check and the connection (rebinding)', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits++;
      res.end('llama-server slots');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    let lookups = 0;
    const rebinding = async () => [
      lookups++ === 0 ? { address: '93.184.216.34', family: 4 } : { address: '127.0.0.1', family: 4 },
    ];
    try {
      await expect(webFetch(`http://rebind.example:${port}/slots`, { lookup: rebinding })).rejects.toThrow(
        /resolves to a local address \(127.0.0.1\)/,
      );
      expect(lookups).toBeGreaterThanOrEqual(2);
      expect(hits).toBe(0);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('refuses loopback, LAN and non-http targets, including through redirects', async () => {
    const f = fakeFetch(
      on(
        'GET',
        'redirect.example/',
        () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:7301/slots' } }),
      ),
    );
    const o = { fetch: f, lookup: publicLookup };
    await expect(webFetch('http://127.0.0.1:7301/slots', o)).rejects.toThrow(/local address/);
    await expect(webFetch('http://localhost:7300/api', o)).rejects.toThrow(/local address/);
    await expect(webFetch('http://192.168.1.1/', o)).rejects.toThrow(/private address/);
    await expect(webFetch('file:///etc/passwd', o)).rejects.toThrow(/only http/);
    await expect(
      webFetch('https://rebind.example/', { fetch: f, lookup: async () => [{ address: '10.0.0.5', family: 4 }] }),
    ).rejects.toThrow(/private address/);
    await expect(webFetch('https://redirect.example/', o)).rejects.toThrow(/local address/);
    expect(f.calls).toHaveLength(1);
  });

  it('allows the LAN when configured', async () => {
    const f = fakeFetch(on('GET', '192.168.1.1/', () => text('router page', 'text/plain')));
    const p = await webFetch('http://192.168.1.1/', { fetch: f, allowPrivateNetworks: true });
    expect(p.text).toBe('router page');
  });
});

describe('webFetch', () => {
  const site = fakeFetch(
    on('GET', 'kitchen.example.com/old', () => new Response(null, { status: 301, headers: { location: '/ragu' } })),
    on('GET', 'kitchen.example.com/ragu', () => text(fixture('article.html'), 'text/html; charset=utf-8')),
    on('GET', 'kitchen.example.com/data.json', () => json({ a: 1 })),
    on(
      'GET',
      'kitchen.example.com/photo.jpg',
      () =>
        new Response(new Uint8Array([0xff, 0xd8]), {
          headers: { 'content-type': 'image/jpeg', 'content-length': '2' },
        }),
    ),
    on('GET', 'kitchen.example.com/missing', () => text('nope', 'text/html', 404)),
  );

  it('follows redirects and extracts the article with a link preview', async () => {
    const p = await webFetch('https://kitchen.example.com/old', { fetch: site, lookup: publicLookup });
    expect(p.final_url).toBe('https://kitchen.example.com/ragu');
    expect(p.title).toBe('Slow Cooking the Perfect Ragù');
    expect(p.byline).toBeTruthy();
    expect(p.link_preview).toEqual({
      url: 'https://kitchen.example.com/ragu',
      title: 'Slow Cooking the Perfect Ragù',
      description: 'Why three hours on a low flame makes all the difference.',
      image_url: 'https://kitchen.example.com/images/ragu.jpg',
      site_name: 'The Kitchen Journal',
    });
    expect(p.truncated).toBe(false);
  });

  it('clips to max_chars', async () => {
    const p = await webFetch('https://kitchen.example.com/ragu', { fetch: site, lookup: publicLookup, maxChars: 300 });
    expect(p.text.length).toBe(300);
    expect(p.length).toBeGreaterThan(300);
    expect(p.truncated).toBe(true);
  });

  it('returns text formats raw and refuses binaries and errors', async () => {
    const j = await webFetch('https://kitchen.example.com/data.json', { fetch: site, lookup: publicLookup });
    expect(j.text).toBe('{"a":1}');
    expect(j.content_type).toBe('application/json');
    await expect(
      webFetch('https://kitchen.example.com/photo.jpg', { fetch: site, lookup: publicLookup }),
    ).rejects.toThrow(/image\/jpeg \(2 bytes\)/);
    await expect(
      webFetch('https://kitchen.example.com/missing', { fetch: site, lookup: publicLookup }),
    ).rejects.toThrow(/answered 404/);
  });
});

describe('web tools provider', () => {
  const settings = (over: Partial<Settings> = {}) => {
    const s = { ...defaultSettings(), ...over };
    return { get: <K extends keyof Settings>(k: K) => s[k] };
  };
  const f = fakeFetch(
    on('GET', 'search.local/search', () => json(fixtureJson('searxng.json'))),
    on('GET', 'kitchen.example.com/ragu', () => text(fixture('article.html'), 'text/html')),
  );
  const provider = (over: Partial<Settings> = {}, secret?: (k: string) => Promise<string | undefined>) =>
    createWebTools({
      settings: settings(over),
      config: { engines: { searxng_url: 'http://search.local' } },
      log: silentLogger(),
      fetch: f,
      lookup: publicLookup,
      ...(secret ? { secret } : {}),
    });

  it('exposes web_search and web_fetch as read-only tools with stable schemas', () => {
    const tools = provider().tools({ threadKind: 'main' });
    expect(tools.map((t) => t.name)).toEqual(['web_search', 'web_fetch']);
    for (const t of tools) expect(t.annotations.readOnlyHint).toBe(true);
    expect(tools[0]!.inputSchema).toMatchObject({ type: 'object', required: ['q'] });
    expect(tools[1]!.inputSchema).toMatchObject({ type: 'object', required: ['url'] });
  });

  it('web_search returns text, data and web citations', async () => {
    const ctx = toolCtx();
    const r = await run(provider().tools({ threadKind: 'main' }), 'web_search', { q: 'strix halo', limit: 1 }, ctx);
    expect(r.isError).toBeUndefined();
    expect(r.content).toContain('[1] Vulkan performance on Strix Halo');
    expect(r.citations).toEqual([
      expect.objectContaining({
        owner_type: 'web',
        uri: 'https://github.com/ggml-org/llama.cpp/discussions/12345',
        title: 'Vulkan performance on Strix Halo',
      }),
    ]);
    expect(ctx.progressed[0]).toContain('strix halo');
  });

  it('web_fetch returns the page and its citation', async () => {
    const r = await run(provider().tools({ threadKind: 'main' }), 'web_fetch', {
      url: 'https://kitchen.example.com/ragu',
      max_chars: 500,
    });
    expect(r.content).toMatch(/^Title: Slow Cooking the Perfect Ragù\nURL: https:\/\/kitchen.example.com\/ragu/);
    expect(r.content).toContain('Site: The Kitchen Journal');
    expect(r.content).toContain('[truncated: showing 500 of');
    expect((r.data as WebPage).link_preview.site_name).toBe('The Kitchen Journal');
    expect(r.citations?.[0]?.uri).toBe('https://kitchen.example.com/ragu');
  });

  it('validates arguments and refuses in air-gap mode', async () => {
    const tools = provider().tools({ threadKind: 'main' });
    expect((await run(tools, 'web_search', {})).isError).toBe(true);
    const air = provider({ airgap: true }).tools({ threadKind: 'main' });
    const r = await run(air, 'web_fetch', { url: 'https://kitchen.example.com/ragu' });
    expect(r).toEqual({ content: 'web access is disabled in air-gap mode', isError: true });
  });

  it('asks the vault for the hosted provider key', async () => {
    const asked: string[] = [];
    const tools = provider({ web_search: { provider: 'exa' } }, async (k) => {
      asked.push(k);
      return undefined;
    }).tools({ threadKind: 'main' });
    const r = await run(tools, 'web_search', { q: 'x' });
    expect(asked).toEqual(['exa_api_key']);
    expect(r.content).toContain('exa is selected but no API key is stored');
  });

  it('bounds ensureOk/requestJson reads, handles deep HTML & unsafe schemes, validates code points & IPv6 ranges', async () => {
    // EnsureOk bounds non-2xx body reads and requestJson rejects oversized payloads.
    const hugeErr = new Response('x'.repeat(200_000), { status: 500 });
    await expect(ensureOk(hugeErr, 'test')).rejects.toThrow(/test answered 500/);
    const bigFetch = fakeFetch(on('GET', 'api.example.com/big', () => json({ pad: 'a'.repeat(4096) })));
    await expect(requestJson(bigFetch, 'https://api.example.com/big', { what: 'api', maxBytes: 512 })).rejects.toThrow(
      /exceeded 512 bytes/,
    );

    // Deep nesting and nested <ul> do not overflow stack or blow up quadratically; javascript:/data: URLs dropped.
    const deep = `${'<div>'.repeat(160)}${'<ul>'.repeat(80)}<li>ok</li>${'</ul>'.repeat(80)}${'</div>'.repeat(160)}`;
    const html = `<html><head><link rel="canonical" href="javascript:alert(1)"><meta property="og:image" content="data:image/svg+xml,boom"></head><body>${deep}</body></html>`;
    const extracted = extractPage(html, 'https://example.com/page');
    expect(extracted.meta.canonical).toBeUndefined();
    expect(extracted.meta.image).toBeUndefined();

    // Out-of-range numeric entities do not throw RangeError (left unexpanded).
    expect(stripTags('hello &#999999999; &#x110000; &#xD800; world')).toBe(
      'hello &#999999999; &#x110000; &#xD800; world',
    );

    // Additional special IPv4/IPv6 ranges classified as local.
    expect(classifyIp('192.0.0.1')).toBe('local');
    expect(classifyIp('198.18.0.1')).toBe('local');
    expect(classifyIp('::ffff:0:127.0.0.1')).toBe('local');
    expect(classifyIp('100::1')).toBe('local');
    expect(classifyIp('fd00:ec2::254')).toBe('local');
  });

  it('strips tags from a snippet full of unclosed tags in linear time', () => {
    // archive.org descriptions are written by uploaders; `<b<b<b…` took seconds here.
    const unclosed = '<b'.repeat(60_000);
    const t0 = performance.now();
    expect(stripTags(`<strong>Strix</strong> &amp; more ${unclosed}`)).toBe(`Strix & more ${unclosed}`);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});
