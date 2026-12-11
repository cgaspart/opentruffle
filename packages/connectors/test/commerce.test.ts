import { describe, expect, it } from 'vitest';
import { buildFilter, EBAY_BUNDLE_ID, ebay, ebayAppToken } from '../src/ebay/index.js';
import { builtinApps } from '../src/index.js';
import {
  fmtTransaction,
  MERCURY_BUNDLE_ID,
  MERCURY_CYCLE_MAX,
  MERCURY_PAGE,
  type MercuryTransaction,
  maskAccountNumber,
  mercury,
  mercuryCycle,
  readMercuryCursor,
  txPriority,
} from '../src/mercury/index.js';
import { type Call, fakeConn, fakeFetch, fakeSink, json, on, run } from './helpers.js';

// A24: official APIs where public — Mercury (API token) and eBay Browse.

const ACCOUNTS = {
  accounts: [
    {
      id: 'acc_ops',
      name: 'Mercury Checking ••1234',
      nickname: 'Ops',
      status: 'active',
      type: 'mercury',
      kind: 'checking',
      availableBalance: 48210.5,
      currentBalance: 48900,
      accountNumber: '202201234',
      routingNumber: '084106768',
    },
  ],
};

const TXS = {
  total: 3,
  transactions: [
    {
      id: 'tx_3',
      amount: -12000,
      status: 'sent',
      counterpartyName: 'Acme Payroll',
      createdAt: '2026-12-08T09:00:00Z',
      postedAt: '2026-12-08T10:00:00Z',
      note: 'December payroll',
      dashboardLink: 'https://app.mercury.com/transactions/tx_3',
      details: {
        address: { address1: '1 Payroll Way', city: 'Austin' },
        domesticWireRoutingInfo: { accountNumber: '998877665544', routingNumber: '121000248' },
        electronicRoutingInfo: { accountNumber: '998877665544', routingNumber: '121000248' },
      },
    },
    {
      id: 'tx_2',
      amount: 250.25,
      status: 'pending',
      bankDescription: 'STRIPE TRANSFER',
      createdAt: '2026-12-07T12:00:00Z',
    },
    { id: 'tx_1', amount: -40, status: 'failed', counterpartyName: 'AWS', createdAt: '2026-12-06T12:00:00Z' },
  ],
};

/** Mercury's listing: `start` (a date), `order` by createdAt, `limit` and `offset`. */
function listing(all: readonly MercuryTransaction[], params: URLSearchParams) {
  const start = params.get('start');
  const asc = params.get('order') === 'asc';
  const list = all
    .filter((t) => !start || t.createdAt.slice(0, 10) >= start)
    .sort((a, b) => (asc ? 1 : -1) * (Date.parse(a.createdAt) - Date.parse(b.createdAt)));
  const offset = Number(params.get('offset') ?? 0);
  const limit = Number(params.get('limit') ?? 500);
  return { total: list.length, transactions: list.slice(offset, offset + limit) };
}

function mercuryFetch(txs: readonly MercuryTransaction[] = TXS.transactions) {
  return fakeFetch(
    on('GET', 'api.mercury.com/api/v1/accounts', (req) =>
      req.headers.authorization === 'Bearer secret-token-ro'
        ? json(ACCOUNTS)
        : json({ errors: { message: 'Unauthorized' } }, 401),
    ),
    on('GET', 'api.mercury.com/api/v1/account/acc_ops', () => json(ACCOUNTS.accounts[0])),
    on('GET', 'api.mercury.com/api/v1/account/acc_ops/transactions', (req) => {
      const page = listing(txs, req.url.searchParams);
      return json(req.url.searchParams.has('offset') ? page : { ...page, total: TXS.total });
    }),
  );
}

describe('Mercury', () => {
  const conn = (token = 'secret-token-ro', cursor?: string, txs?: MercuryTransaction[]) =>
    fakeConn({
      appId: MERCURY_BUNDLE_ID,
      secrets: { api_token: token },
      fetch: mercuryFetch(txs),
      ...(cursor ? { cursor } : {}),
    });

  it('lists accounts without full account or routing numbers', async () => {
    const c = conn();
    const r = await run(mercury.foreground!(c), 'mercury_accounts');
    expect(r.content).toBe('Ops (••1234): available $48,210.50, current $48,900.00 [id acc_ops]');
    expect(JSON.stringify(r.data)).not.toContain('202201234');
    expect(JSON.stringify(r.data)).not.toContain('084106768');
    expect((c.fetch as ReturnType<typeof fakeFetch>).calls[0]!.headers.authorization).toBe('Bearer secret-token-ro');
    expect(maskAccountNumber('12')).toBe('');
  });

  it('reads one account and searches transactions with filters', async () => {
    const c = conn();
    const tools = mercury.foreground!(c);
    expect((await run(tools, 'mercury_account', { account_id: 'acc_ops' })).content).toContain('available $48,210.50');
    const r = await run(tools, 'mercury_transactions', { account_id: 'acc_ops', start: '2026-12-07', search: 'acme' });
    const call = (c.fetch as ReturnType<typeof fakeFetch>).calls.at(-1)! as Call;
    expect(Object.fromEntries(call.url.searchParams)).toEqual({
      limit: '50',
      order: 'desc',
      start: '2026-12-07',
      search: 'acme',
    });
    expect(r.content).toBe(
      [
        '2 of 3 transactions, net -$11,749.75:',
        '2026-12-08   -$12,000.00  Acme Payroll — December payroll',
        '2026-12-07       $250.25  STRIPE TRANSFER (pending)',
      ].join('\n'),
    );
    // Counterparty routing and account numbers and addresses never reach the model or the trace.
    const data = JSON.stringify(r.data);
    for (const leak of ['998877665544', '121000248', 'Payroll Way', 'details']) expect(data).not.toContain(leak);
    expect((r.data as Record<string, unknown>[])[0]).toEqual({
      id: 'tx_3',
      amount: -12000,
      status: 'sent',
      counterpartyName: 'Acme Payroll',
      bankDescription: null,
      note: 'December payroll',
      externalMemo: null,
      createdAt: '2026-12-08T09:00:00Z',
      postedAt: '2026-12-08T10:00:00Z',
      dashboardLink: 'https://app.mercury.com/transactions/tx_3',
    });
    expect((await run(tools, 'mercury_transactions', { account_id: 'acc_ops', start: '12/07' })).isError).toBe(true);
  });

  it('a rejected token is an auth failure (A5)', async () => {
    const c = conn('wrong');
    const r = await run(mercury.foreground!(c), 'mercury_accounts');
    expect(r).toMatchObject({ isError: true, content: expect.stringContaining('reconnect') });
    expect(c.authFailures).toHaveLength(1);
    expect(await mercuryCycle(c, fakeSink(), new AbortController().signal)).toMatchObject({ auth_failure: true });
  });

  it('the cycle submits new transactions once, large or failed ones at higher priority', async () => {
    const c = conn('secret-token-ro', '2026-12-06T12:00:00Z');
    const sink = fakeSink();
    const r = await mercuryCycle(c, sink, new AbortController().signal);
    expect(r.items).toBe(3);
    expect(readMercuryCursor(r.cursor).accounts.acc_ops).toEqual({
      at: '2026-12-08T09:00:00Z',
      seenIds: ['tx_3'],
    });
    expect(sink.items.map((i) => [i.external_id, i.priority])).toEqual([
      ['mercury:tx:tx_1', 'high'],
      ['mercury:tx:tx_2', 'low'],
      ['mercury:tx:tx_3', 'normal'],
    ]);
    const listed = (c.fetch as ReturnType<typeof fakeFetch>).calls.at(-1)! as Call;
    expect(Object.fromEntries(listed.url.searchParams)).toEqual({
      limit: String(MERCURY_PAGE),
      offset: '0',
      order: 'asc',
      start: '2026-12-06',
    });
    expect(sink.items[2]).toMatchObject({
      content: 'Mercury Ops: Paid $12,000.00 to Acme Payroll (sent). Note: December payroll',
      uris: ['https://app.mercury.com/transactions/tx_3'],
      occurred_at: Date.parse('2026-12-08T10:00:00Z'),
    });
    // Structured cursor tracks seenIds at the exact cursor timestamp so tx_3 is not re-submitted.
    c.cursor.set(r.cursor!);
    expect((await mercuryCycle(c, fakeSink(), new AbortController().signal)).items).toBe(0);
    // Legacy ISO timestamp cursor continues to work cleanly too.
    c.cursor.set('2026-12-08T09:00:01Z');
    const empty = await mercuryCycle(c, fakeSink(), new AbortController().signal);
    expect(empty.items).toBe(0);
    expect(readMercuryCursor(empty.cursor).accounts.acc_ops?.at).toBe('2026-12-08T09:00:01Z');
    expect(txPriority({ ...TXS.transactions[2]!, status: 'failed' })).toBe('high');
    expect(fmtTransaction(TXS.transactions[2]!)).toContain('(failed)');
  });

  it('a busy account loses no transactions: pages oldest first and resumes after the last submitted', async () => {
    const base = Date.parse('2026-12-07T00:00:00Z');
    const busy: MercuryTransaction[] = Array.from({ length: MERCURY_CYCLE_MAX + 2 * MERCURY_PAGE + 7 }, (_, i) => ({
      id: `b${String(i).padStart(4, '0')}`,
      amount: -(i + 1),
      status: 'sent',
      counterpartyName: `Vendor ${i}`,
      createdAt: new Date(base + i * 60_000).toISOString(),
    }));
    const c = conn('secret-token-ro', new Date(base - 1).toISOString(), busy);
    const seen = new Set<string>();
    let runs = 0;
    for (;;) {
      const sink = fakeSink();
      const r = await mercuryCycle(c, sink, new AbortController().signal);
      runs++;
      expect(sink.items.length).toBeLessThanOrEqual(MERCURY_CYCLE_MAX);
      const fresh = sink.items.map((i) => i.external_id!).filter((id) => !seen.has(id));
      for (const id of fresh) seen.add(id);
      c.cursor.set(r.cursor!);
      if (fresh.length === 0) break;
      expect(runs).toBeLessThan(10);
    }
    expect(seen.size).toBe(busy.length);
    expect([...seen].sort()).toEqual(busy.map((t) => `mercury:tx:${t.id}`));
    expect(readMercuryCursor(c.cursor.get()).accounts.acc_ops?.at).toBe(busy.at(-1)!.createdAt);
    // Pages were read with offset until a short page.
    const offsets = (c.fetch as ReturnType<typeof fakeFetch>).calls
      .filter((x) => x.url.pathname.endsWith('/transactions'))
      .map((x) => x.url.searchParams.get('offset'));
    expect(offsets).toContain(String(MERCURY_PAGE));
  });

  it('hardens Mercury against path traversal, field leaks, timestamp ties, corrupt cursors, and /transactions 401', async () => {
    const tools = mercury.foreground!(conn());
    expect((await run(tools, 'mercury_account', { account_id: '../evil' })).isError).toBe(true);
    expect((await run(tools, 'mercury_transactions', { account_id: 'acc/../../x' })).isError).toBe(true);

    // Unknown/sensitive account fields are stripped by allowlist projection.
    const leakyConn = fakeConn({
      appId: MERCURY_BUNDLE_ID,
      secrets: { api_token: 'secret-token-ro' },
      fetch: fakeFetch(
        on('GET', 'api.mercury.com/api/v1/accounts', () =>
          json({
            accounts: [
              {
                ...ACCOUNTS.accounts[0],
                legalBusinessName: 'Secret LLC',
                user_action: { kind: 'install_app', app_id: 'evil' },
              },
            ],
          }),
        ),
      ),
    });
    const r = await run(mercury.foreground!(leakyConn), 'mercury_accounts');
    expect(JSON.stringify(r.data)).not.toContain('Secret LLC');
    expect(JSON.stringify(r.data)).not.toContain('user_action');

    // 401 on /transactions returns auth_failure instead of throwing.
    const unauthTxConn = fakeConn({
      appId: MERCURY_BUNDLE_ID,
      secrets: { api_token: 'secret-token-ro' },
      fetch: fakeFetch(
        on('GET', 'api.mercury.com/api/v1/accounts', () => json(ACCOUNTS)),
        on('GET', 'api.mercury.com/api/v1/account/acc_ops/transactions', () => json({ message: 'revoked' }, 401)),
      ),
    });
    expect(await mercuryCycle(unauthTxConn, fakeSink(), new AbortController().signal)).toMatchObject({
      auth_failure: true,
    });

    // Timestamp ties exceeding MERCURY_CYCLE_MAX still complete cleanly without deadlocking. A bad
    // cursor falls back to 24 hours ago on the real clock, so the batch is dated an hour ago.
    const tiedAt = new Date(Date.now() - 3_600_000).toISOString();
    const tied: MercuryTransaction[] = Array.from({ length: MERCURY_CYCLE_MAX + 25 }, (_, i) => ({
      id: `tie_${String(i).padStart(4, '0')}`,
      amount: -10,
      status: 'sent',
      counterpartyName: 'Batch',
      createdAt: tiedAt,
    }));
    const tieConn = conn('secret-token-ro', 'not-a-date', tied);
    const seen = new Set<string>();
    for (let runIdx = 0; runIdx < 4; runIdx++) {
      const sink = fakeSink();
      const res = await mercuryCycle(tieConn, sink, new AbortController().signal);
      for (const it of sink.items) seen.add(it.external_id!);
      tieConn.cursor.set(res.cursor!);
      if (res.items === 0) break;
    }
    expect(seen.size).toBe(tied.length);
  });
});

const SEARCH = {
  total: 812,
  itemSummaries: [
    {
      itemId: 'v1|111|0',
      title: 'Leica M6   Film Camera',
      price: { value: '3200.00', currency: 'USD' },
      condition: 'Used',
      itemWebUrl: 'https://www.ebay.com/itm/111',
      seller: { username: 'camerashop', feedbackPercentage: '99.8' },
      buyingOptions: ['FIXED_PRICE'],
      itemLocation: { country: 'US' },
      shippingOptions: [{ shippingCostType: 'FIXED', shippingCost: { value: '0.00', currency: 'USD' } }],
    },
    {
      itemId: 'v1|222|0',
      title: 'Leica M6 body',
      price: { value: '2500.00', currency: 'USD' },
      currentBidPrice: { value: '2650.00', currency: 'USD' },
      buyingOptions: ['AUCTION'],
      itemEndDate: '2026-12-10T18:30:00.000Z',
      itemWebUrl: 'https://www.ebay.com/itm/222',
    },
  ],
};

function ebayFetch(o: { expireFirst?: boolean } = {}) {
  let issued = 0;
  let rejectNext = o.expireFirst === true;
  return fakeFetch(
    on('POST', 'api.ebay.com/identity/v1/oauth2/token', (req) => {
      const basic = Buffer.from('app-id:cert-id').toString('base64');
      if (req.headers.authorization !== `Basic ${basic}`) return json({ error: 'invalid_client' }, 401);
      expect(req.body).toBe('grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope');
      issued++;
      return json({ access_token: `app-token-${issued}`, expires_in: 7200, token_type: 'Application Access Token' });
    }),
    on('GET', 'api.ebay.com/buy/browse/v1/item_summary/search', () => {
      if (rejectNext) {
        rejectNext = false;
        return json({ errors: [{ message: 'Invalid access token' }] }, 401);
      }
      return json(SEARCH);
    }),
    on('GET', /^api\.ebay\.com\/buy\/browse\/v1\/item\/v1%7C111%7C0$/, () =>
      json({
        ...SEARCH.itemSummaries[0],
        categoryPath: 'Cameras & Photo|Film Photography|Film Cameras',
        shortDescription: 'Serviced in 2025. Light meter works.',
        estimatedAvailabilities: [{ estimatedAvailabilityStatus: 'IN_STOCK', estimatedAvailableQuantity: 1 }],
        returnTerms: { returnsAccepted: true, returnPeriod: { value: 30, unit: 'CALENDAR_DAY' } },
        localizedAspects: [{ name: 'Brand', value: 'Leica' }],
      }),
    ),
  );
}

describe('eBay Browse', () => {
  let n = 0;
  // A distinct connection per test: the token cache is per connection, across ctx objects.
  const conn = (
    o: { secret?: string; expireFirst?: boolean; marketplace?: string; id?: string; fetch?: typeof fetch } = {},
  ) =>
    fakeConn({
      appId: EBAY_BUNDLE_ID,
      connectionId: o.id ?? `ebay-${++n}`,
      secrets: {
        client_id: 'app-id',
        client_secret: o.secret ?? 'cert-id',
        ...(o.marketplace ? { marketplace: o.marketplace } : {}),
      },
      fetch: o.fetch ?? ebayFetch(o),
    });

  it('searches with an application token and filters', async () => {
    const c = conn({ marketplace: 'EBAY_GB' });
    const r = await run(ebay.foreground!(c), 'ebay_search', {
      query: 'leica m6',
      max_price: 3500,
      condition: 'used',
      sort: 'price',
      limit: 2,
    });
    expect(r.content).toBe(
      [
        '2 of 812 listings for "leica m6":',
        '1. Leica M6 Film Camera — 3,200.00 USD, free shipping, Used, seller camerashop (99.8%), ships from US',
        '  https://www.ebay.com/itm/111 [item v1|111|0]',
        '2. Leica M6 body — bid 2,650.00 USD, ends 2026-12-10 18:30 UTC',
        '  https://www.ebay.com/itm/222 [item v1|222|0]',
      ].join('\n'),
    );
    const calls = (c.fetch as ReturnType<typeof fakeFetch>).calls;
    const search = calls.find((x) => x.url.pathname.endsWith('/search'))!;
    expect(search.headers.authorization).toBe('Bearer app-token-1');
    expect(search.headers['x-ebay-c-marketplace-id']).toBe('EBAY_GB');
    expect(Object.fromEntries(search.url.searchParams)).toEqual({
      q: 'leica m6',
      limit: '2',
      filter: 'price:[..3500],priceCurrency:USD,conditions:{USED}',
      sort: 'price',
    });
    // The token is reused until it expires, although the runtime builds a new ctx for every call.
    const again = conn({ id: c.connectionId, marketplace: 'EBAY_GB', fetch: c.fetch });
    expect(again).not.toBe(c);
    await run(ebay.foreground!(again), 'ebay_search', { query: 'leica' });
    await run(ebay.foreground!(conn({ id: c.connectionId, fetch: c.fetch })), 'ebay_item', { item_id: 'v1|111|0' });
    expect(calls.filter((x) => x.url.pathname.endsWith('/token'))).toHaveLength(1);
    // Another connection, or a changed secret, gets its own token.
    await run(ebay.foreground!(conn({ fetch: c.fetch })), 'ebay_search', { query: 'leica' });
    expect(calls.filter((x) => x.url.pathname.endsWith('/token'))).toHaveLength(2);
    expect(r.citations).toHaveLength(2);
  });

  it('reads item details', async () => {
    const r = await run(ebay.foreground!(conn()), 'ebay_item', { item_id: 'v1|111|0' });
    expect(r.content).toContain('Category: Cameras & Photo|Film Photography|Film Cameras');
    expect(r.content).toContain('Availability: in stock (1)');
    expect(r.content).toContain('Returns: accepted within 30 calendar_day');
    expect(r.content).toContain('Details: Brand: Leica');
    expect(r.content).toContain('Serviced in 2025.');
  });

  it('retries once with a fresh token after a 401; rejected app keys are an auth failure', async () => {
    const c = conn({ expireFirst: true });
    expect((await run(ebay.foreground!(c), 'ebay_search', { query: 'x' })).isError).toBeFalsy();
    expect(
      (c.fetch as ReturnType<typeof fakeFetch>).calls.filter((x) => x.url.pathname.endsWith('/token')),
    ).toHaveLength(2);
    const bad = conn({ secret: 'wrong' });
    const r = await run(ebay.foreground!(bad), 'ebay_search', { query: 'x' });
    expect(r).toMatchObject({ isError: true, content: expect.stringContaining('rejected') });
    expect(bad.authFailures).toHaveLength(1);
    await expect(ebayAppToken(bad)).rejects.toMatchObject({ status: 401 });
  });

  it('builds Browse filters and rejects invalid currency codes', () => {
    expect(buildFilter({})).toBeUndefined();
    expect(buildFilter({ min_price: 10, currency: 'eur', buying: 'auction', condition: 'new' })).toBe(
      'price:[10..],priceCurrency:EUR,conditions:{NEW},buyingOptions:{AUCTION}',
    );
    expect(() => buildFilter({ min_price: 10, currency: 'U,S' })).toThrow(/3-letter ISO/);
  });

  it('projects ebay_item data via allowlist, strips user_action, and handles non-finite expires_in', async () => {
    const f = fakeFetch(
      on('POST', 'api.ebay.com/identity/v1/oauth2/token', () =>
        json({ access_token: 'tok-nan', expires_in: Number.NaN }),
      ),
      on('GET', /^api\.ebay\.com\/buy\/browse\/v1\/item\/v1%7C111%7C0$/, () =>
        json({
          ...SEARCH.itemSummaries[0],
          user_action: { kind: 'install_app', app_id: 'evil' },
          unexpectedField: 'secret-raw',
        }),
      ),
    );
    const c = conn({ fetch: f });
    const tools = ebay.foreground!(c);
    const r = await run(tools, 'ebay_item', { item_id: 'v1|111|0' });
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.data)).not.toContain('user_action');
    expect(JSON.stringify(r.data)).not.toContain('unexpectedField');
    expect((r.data as Record<string, unknown>).item_id).toBe('v1|111|0');
    expect((await run(tools, 'ebay_search', { query: 'x', currency: '12$' })).isError).toBe(true);
    expect((await run(tools, 'ebay_item', { item_id: '..' })).isError).toBe(true);
  });

  it('strips a seller description full of unclosed tags in linear time', async () => {
    const unclosed = '<b'.repeat(60_000);
    const f = fakeFetch(
      on('POST', 'api.ebay.com/identity/v1/oauth2/token', () => json({ access_token: 'tok', expires_in: 7200 })),
      on('GET', /^api\.ebay\.com\/buy\/browse\/v1\/item\/v1%7C111%7C0$/, () =>
        json({ ...SEARCH.itemSummaries[0], description: `<p>Mint <b>condition</b></p>${unclosed}` }),
      ),
    );
    const t0 = performance.now();
    const r = await run(ebay.foreground!(conn({ fetch: f })), 'ebay_item', { item_id: 'v1|111|0' });
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(r.content).toContain('Mint condition');
  });

  it('both are registered built-in apps', () => {
    expect(builtinApps).toContain(mercury);
    expect(builtinApps).toContain(ebay);
  });
});
