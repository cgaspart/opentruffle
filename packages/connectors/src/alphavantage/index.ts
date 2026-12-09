import type { BuiltinApp, ConnectionCtx, ContextPriority, ContextSink, CycleResult, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { HttpError, type Query, requestJson } from '../web/http.js';
import { clip, defineTool, READ, requireSecret, ToolFailure } from '../web/kit.js';

// ---------------------------------------------------------------------------
// Alpha Vantage (§4.9: "Alpha Vantage … (simple HTTP)"): quotes, daily prices, symbol search,
// FX rates, company overviews and news sentiment. With a watchlist, a weekday evening cycle
// submits the day's moves as context (big movers at higher priority).
// ---------------------------------------------------------------------------

export const ALPHAVANTAGE_BUNDLE_ID = 'dev.opentruffle.alphavantage';
export const ALPHAVANTAGE_API = 'https://www.alphavantage.co/query';
/** The free tier allows 25 requests a day; the watchlist cycle stays well inside it. */
export const WATCHLIST_MAX = 10;

type AvBody = Record<string, unknown>;

/** Alpha Vantage answers 200 even for errors and rate limits; turn those into failures. */
export function checkAvBody(body: AvBody | undefined): AvBody {
  if (!body || typeof body !== 'object') throw new ToolFailure('Alpha Vantage sent an empty response');
  const err = body['Error Message'];
  if (typeof err === 'string') throw new ToolFailure(`Alpha Vantage: ${err}`);
  const info = body.Information ?? body.Note;
  if (typeof info === 'string' && Object.keys(body).length === 1) {
    if (/api ?key/i.test(info) && /invalid/i.test(info)) throw new HttpError(401, `Alpha Vantage: ${info}`);
    throw new ToolFailure(`Alpha Vantage limit reached: ${clip(info, 240)}`);
  }
  return body;
}

export function createAvClient(conn: ConnectionCtx) {
  return async (fn: string, params: Query, signal?: AbortSignal): Promise<AvBody> => {
    const apikey = await requireSecret(conn, 'api_key', 'Alpha Vantage');
    const body = await requestJson<AvBody>(conn.fetch, ALPHAVANTAGE_API, {
      query: { function: fn, ...params, apikey },
      what: 'Alpha Vantage',
      ...(signal ? { signal } : {}),
    });
    return checkAvBody(body);
  };
}

export interface Quote {
  symbol: string;
  price: number;
  change: number;
  change_percent: number;
  open: number;
  high: number;
  low: number;
  previous_close: number;
  volume: number;
  latest_trading_day: string;
}

const num = (v: unknown) => {
  const n = Number(String(v ?? '').replace('%', ''));
  return Number.isFinite(n) ? n : Number.NaN;
};

export function parseGlobalQuote(body: AvBody): Quote | null {
  const q = body['Global Quote'] as Record<string, string> | undefined;
  if (!q?.['01. symbol']) return null;
  return {
    symbol: q['01. symbol'],
    open: num(q['02. open']),
    high: num(q['03. high']),
    low: num(q['04. low']),
    price: num(q['05. price']),
    volume: num(q['06. volume']),
    latest_trading_day: q['07. latest trading day'] ?? '',
    previous_close: num(q['08. previous close']),
    change: num(q['09. change']),
    change_percent: num(q['10. change percent']),
  };
}

const sign = (n: number) => (n > 0 ? '+' : '');
export const fmtQuote = (q: Quote) =>
  `${q.symbol} ${q.price.toFixed(2)} (${sign(q.change)}${q.change.toFixed(2)}, ${sign(q.change_percent)}${q.change_percent.toFixed(
    2,
  )}%) on ${q.latest_trading_day}; range ${q.low.toFixed(2)}–${q.high.toFixed(2)}, volume ${q.volume.toLocaleString('en-US')}`;

const symbol = z
  .string()
  .min(1)
  .max(20)
  .transform((s) => s.trim().toUpperCase());

export function alphaVantageTools(conn: ConnectionCtx): Tool[] {
  const av = createAvClient(conn);
  const env = { service: 'Alpha Vantage', conn };
  return [
    defineTool(
      {
        name: 'av_quote',
        description: 'Latest price and daily change for a stock or ETF symbol (e.g. AAPL, VOO, SHOP.TRT).',
        args: z.object({ symbol }),
        annotations: READ,
        async run(a, ctx) {
          const q = parseGlobalQuote(await av('GLOBAL_QUOTE', { symbol: a.symbol }, ctx.signal));
          if (!q) throw new ToolFailure(`no quote for ${a.symbol}; check the symbol with av_symbol_search`);
          return { content: fmtQuote(q), data: q };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'av_symbol_search',
        description: 'Find ticker symbols by company name or keyword.',
        args: z.object({ keywords: z.string().min(1) }),
        annotations: READ,
        async run(a, ctx) {
          const body = await av('SYMBOL_SEARCH', { keywords: a.keywords }, ctx.signal);
          const matches = (body.bestMatches as Record<string, string>[] | undefined) ?? [];
          if (!matches.length) return `No symbols match "${a.keywords}".`;
          const rows = matches.slice(0, 10).map((m) => ({
            symbol: m['1. symbol'] ?? '',
            name: m['2. name'] ?? '',
            type: m['3. type'] ?? '',
            region: m['4. region'] ?? '',
            currency: m['8. currency'] ?? '',
          }));
          return {
            content: rows.map((r) => `${r.symbol}: ${r.name} (${r.type}, ${r.region}, ${r.currency})`).join('\n'),
            data: rows,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'av_daily',
        description: 'Daily closing prices for a symbol over the last N trading days (max 100).',
        args: z.object({ symbol, days: z.number().int().min(1).max(100).default(20) }),
        annotations: READ,
        async run(a, ctx) {
          const body = await av('TIME_SERIES_DAILY', { symbol: a.symbol, outputsize: 'compact' }, ctx.signal);
          const series = body['Time Series (Daily)'] as Record<string, Record<string, string>> | undefined;
          if (!series || typeof series !== 'object') throw new ToolFailure(`no daily prices for ${a.symbol}`);
          const rows = Object.entries(series)
            .sort(([x], [y]) => (x < y ? 1 : -1))
            .slice(0, a.days)
            .map(([date, v]) => ({
              date,
              open: num(v['1. open']),
              high: num(v['2. high']),
              low: num(v['3. low']),
              close: num(v['4. close']),
              volume: num(v['5. volume']),
            }));
          if (!rows.length) throw new ToolFailure(`no daily prices for ${a.symbol}`);
          const first = rows.at(-1)!;
          const last = rows[0]!;
          const change =
            Number.isFinite(first.close) && first.close !== 0 ? ((last.close - first.close) / first.close) * 100 : 0;
          return {
            content: [
              `${a.symbol}: ${first.date} ${first.close.toFixed(2)} → ${last.date} ${last.close.toFixed(2)} (${sign(change)}${change.toFixed(2)}%)`,
              ...rows.map(
                (r) => `${r.date}  close ${r.close.toFixed(2)}  range ${r.low.toFixed(2)}–${r.high.toFixed(2)}`,
              ),
            ].join('\n'),
            data: rows,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'av_fx_rate',
        description: 'Exchange rate between two currencies (physical or crypto), e.g. USD→EUR or BTC→USD.',
        args: z.object({
          from: z
            .string()
            .min(2)
            .max(10)
            .transform((s) => s.trim().toUpperCase()),
          to: z
            .string()
            .min(2)
            .max(10)
            .transform((s) => s.trim().toUpperCase()),
        }),
        annotations: READ,
        async run(a, ctx) {
          const body = await av('CURRENCY_EXCHANGE_RATE', { from_currency: a.from, to_currency: a.to }, ctx.signal);
          const r = body['Realtime Currency Exchange Rate'] as Record<string, string> | undefined;
          if (!r) throw new ToolFailure(`no exchange rate for ${a.from}/${a.to}`);
          const rate = num(r['5. Exchange Rate']);
          const at = `${r['6. Last Refreshed'] ?? ''} ${r['7. Time Zone'] ?? ''}`.trim();
          return {
            content: `1 ${a.from} = ${rate} ${a.to}${at ? ` (as of ${at})` : ''}`,
            data: { from: a.from, to: a.to, rate, refreshed: at },
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'av_company_overview',
        description: 'Company profile and key fundamentals (sector, market cap, P/E, dividend yield, 52-week range).',
        args: z.object({ symbol }),
        annotations: READ,
        async run(a, ctx) {
          const o = (await av('OVERVIEW', { symbol: a.symbol }, ctx.signal)) as Record<string, string>;
          if (!o.Symbol) throw new ToolFailure(`no company overview for ${a.symbol}`);
          const keys: [string, string][] = [
            ['Sector', 'Sector'],
            ['Industry', 'Industry'],
            ['Market cap', 'MarketCapitalization'],
            ['P/E', 'PERatio'],
            ['EPS', 'EPS'],
            ['Dividend yield', 'DividendYield'],
            ['52-week high', '52WeekHigh'],
            ['52-week low', '52WeekLow'],
            ['Analyst target', 'AnalystTargetPrice'],
          ];
          const facts = keys.filter(([, k]) => o[k] && o[k] !== 'None').map(([l, k]) => `${l}: ${o[k]}`);
          return {
            content: `${o.Name} (${o.Symbol}, ${o.Exchange ?? ''})\n${facts.join('\n')}\n\n${clip(o.Description ?? '', 1200)}`,
            data: o,
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'av_news',
        description: 'Recent market news with sentiment, optionally for specific tickers (comma-separated) or topics.',
        args: z.object({
          tickers: z.string().optional(),
          topics: z.string().optional(),
          limit: z.number().int().min(1).max(50).default(10),
        }),
        annotations: READ,
        async run(a, ctx) {
          const body = await av(
            'NEWS_SENTIMENT',
            {
              ...(a.tickers ? { tickers: a.tickers.toUpperCase().replace(/\s+/g, '') } : {}),
              ...(a.topics ? { topics: a.topics } : {}),
              sort: 'LATEST',
              limit: Math.max(a.limit, 50),
            },
            ctx.signal,
          );
          const feed = ((body.feed as Record<string, unknown>[] | undefined) ?? []).slice(0, a.limit);
          if (!feed.length) return 'No recent news.';
          const items = feed.map((f) => ({
            title: String(f.title ?? ''),
            url: String(f.url ?? ''),
            source: String(f.source ?? ''),
            published: String(f.time_published ?? ''),
            sentiment: String(f.overall_sentiment_label ?? ''),
            summary: clip(String(f.summary ?? ''), 280),
          }));
          return {
            content: items
              .map(
                (n) =>
                  `${n.published.slice(0, 8)} ${n.title} (${n.source}, ${n.sentiment})\n  ${n.url}\n  ${n.summary}`,
              )
              .join('\n'),
            data: items,
            citations: items.map((n) => ({ owner_type: 'web', owner_id: n.url, uri: n.url, title: n.title })),
          };
        },
      },
      env,
    ),
  ];
}

export function parseWatchlist(raw: string | undefined): string[] {
  return [
    ...new Set(
      (raw ?? '')
        .split(/[,\s]+/)
        .map((s) => s.trim().toUpperCase())
        .filter((s) => /^[A-Z0-9.^=-]{1,20}$/.test(s)),
    ),
  ].slice(0, WATCHLIST_MAX);
}

export function movePriority(changePct: number): ContextPriority {
  const m = Math.abs(changePct);
  if (m >= 8) return 'high';
  if (m >= 3) return 'normal';
  return 'low';
}

/** Weekday evening cycle: one context item with the watchlist's day (deduped by trading day). */
export async function alphaVantageCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
): Promise<CycleResult> {
  const symbols = parseWatchlist(await conn.secret('watchlist'));
  if (!symbols.length) return { items: 0 };
  const av = createAvClient(conn);
  const quotes: Quote[] = [];
  const problems: string[] = [];
  for (const s of symbols) {
    if (signal.aborted) break;
    try {
      const q = parseGlobalQuote(await av('GLOBAL_QUOTE', { symbol: s }, signal));
      if (q) quotes.push(q);
      else problems.push(`${s}: no quote`);
    } catch (err) {
      if (err instanceof HttpError && err.unauthorized) return { items: 0, auth_failure: true, error: err.message };
      if (err instanceof ToolFailure && /missing api_key/.test(err.message)) {
        return { items: 0, auth_failure: true, error: err.message };
      }
      problems.push(`${s}: ${(err as Error).message}`);
      if (/limit reached/.test((err as Error).message)) break;
    }
  }
  if (!quotes.length) return { items: 0, ...(problems.length ? { error: problems.join('; ') } : {}) };
  const day = quotes
    .map((q) => q.latest_trading_day)
    .sort()
    .at(-1)!;
  if (conn.cursor.get() === day) return { items: 0 };
  const sorted = [...quotes].sort((x, y) => Math.abs(y.change_percent) - Math.abs(x.change_percent));
  const top = sorted[0]!;
  const priority = movePriority(top.change_percent);
  const movers = sorted.filter((q) => Math.abs(q.change_percent) >= 3).map((q) => q.symbol);
  const content = [
    `Watchlist close for ${day}${movers.length ? ` — big moves: ${movers.join(', ')}` : ''}.`,
    ...sorted.map((q) => `- ${fmtQuote(q)}`),
    ...(problems.length ? [`(not updated: ${problems.join('; ')})`] : []),
  ].join('\n');
  await sink.submit({
    app_id: conn.appId,
    connection_id: conn.connectionId,
    external_id: `alphavantage:watchlist:${day}`,
    content,
    uris: [],
    priority,
    ...(Number.isNaN(Date.parse(day)) ? {} : { occurred_at: Date.parse(`${day}T21:00:00Z`) }),
  });
  return { items: 1, cursor: day };
}

export const alphavantage: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: ALPHAVANTAGE_BUNDLE_ID,
    name: 'Alpha Vantage',
    version: '1.0.0',
    description: 'Stock quotes, prices, FX rates, fundamentals and market news; optional evening watchlist summary.',
    phosphor_icon: 'ChartLineUp',
    connections: 'single',
    install_steps: [
      {
        type: 'secret',
        id: 'api_key',
        scope: 'connection',
        label: 'Alpha Vantage API key',
        help: 'Get a free key at alphavantage.co/support/#api-key (25 requests a day on the free tier).',
      },
      {
        type: 'text',
        id: 'watchlist',
        scope: 'connection',
        label: 'Watchlist',
        placeholder: 'AAPL, MSFT, VOO',
        help: `Optional: up to ${WATCHLIST_MAX} symbols; each weekday evening I'll note how they closed.`,
        optional: true,
      },
    ],
    permissions_default: 'read_only',
    network: { egress: ['www.alphavantage.co'] },
    categories: ['finance'],
    homepage: 'https://www.alphavantage.co/documentation/',
    requires_internet: true,
  },
  foreground: (conn) => alphaVantageTools(conn),
  background: {
    defaultSchedule: { kind: 'times', run_times: ['22:30'], allowed_days: ['mon', 'tue', 'wed', 'thu', 'fri'] },
    cycle: alphaVantageCycle,
  },
};
