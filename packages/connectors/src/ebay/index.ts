import { createHash } from 'node:crypto';
import { type BuiltinApp, type ConnectionCtx, stripUntrustedUserAction, type Tool } from '@opentruffle/shared';
import { z } from 'zod';
import {
  DEFAULT_MAX_JSON_BYTES,
  HttpError,
  MAX_ERROR_BODY_BYTES,
  type Query,
  readLimited,
  request,
  requestJson,
} from '../web/http.js';
import { clip, defineTool, READ, replaceTags, requireSecret, squash, ToolFailure } from '../web/kit.js';

// ---------------------------------------------------------------------------
// eBay Browse (§1.5 A24: "official APIs where public (… eBay Browse)"): search listings and read
// item details through eBay's public Buy → Browse API. It needs only an application token (OAuth
// client credentials grant with the developer app's client id and secret), never the user's eBay
// sign-in, so it cannot buy or bid: purchases go through the Browser and the permission gate.
// ---------------------------------------------------------------------------

export const EBAY_BUNDLE_ID = 'dev.opentruffle.ebay';
export const EBAY_API = 'https://api.ebay.com';
export const EBAY_SCOPE = 'https://api.ebay.com/oauth/api_scope';
export const EBAY_MARKETPLACES = [
  'EBAY_US',
  'EBAY_GB',
  'EBAY_DE',
  'EBAY_FR',
  'EBAY_IT',
  'EBAY_ES',
  'EBAY_CA',
  'EBAY_AU',
  'EBAY_AT',
  'EBAY_CH',
  'EBAY_IE',
  'EBAY_NL',
  'EBAY_PL',
] as const;
/** Refresh the application token this long before eBay says it expires. */
const TOKEN_MARGIN_MS = 60_000;

interface Price {
  value: string;
  currency: string;
}

export interface EbayItemSummary {
  itemId: string;
  title: string;
  price?: Price;
  condition?: string;
  itemWebUrl?: string;
  image?: { imageUrl?: string };
  seller?: { username?: string; feedbackPercentage?: string; feedbackScore?: number };
  buyingOptions?: string[];
  itemLocation?: { country?: string; postalCode?: string };
  shippingOptions?: { shippingCost?: Price; shippingCostType?: string }[];
  currentBidPrice?: Price;
  itemEndDate?: string;
}

export interface EbayItem extends EbayItemSummary {
  shortDescription?: string;
  description?: string;
  brand?: string;
  categoryPath?: string;
  estimatedAvailabilities?: { estimatedAvailabilityStatus?: string; estimatedAvailableQuantity?: number }[];
  returnTerms?: { returnsAccepted?: boolean; returnPeriod?: { value?: number; unit?: string } };
  localizedAspects?: { name: string; value: string }[];
}

/**
 * Application tokens by connection. The apps runtime builds a new ConnectionCtx for every tool
 * call and cycle, so the cache is keyed by the connection's id, with a fingerprint of the keyset
 * so a changed client id or secret gets a new token.
 */
const tokens = new Map<string, { token: string; expiresAt: number; fingerprint: string }>();
const tokenKey = (conn: ConnectionCtx) => `${conn.appId}\0${conn.connectionId}`;

function pruneTokens(now: number) {
  for (const [k, v] of tokens) if (v.expiresAt - TOKEN_MARGIN_MS <= now) tokens.delete(k);
}

/** An application access token (client credentials grant), cached per connection until it expires. */
export async function ebayAppToken(conn: ConnectionCtx, signal?: AbortSignal): Promise<string> {
  const clientId = await requireSecret(conn, 'client_id', 'eBay');
  const clientSecret = await requireSecret(conn, 'client_secret', 'eBay');
  const key = `${clientId}:${clientSecret}`;
  const fingerprint = createHash('sha256').update(key).digest('hex');
  pruneTokens(Date.now());
  const cached = tokens.get(tokenKey(conn));
  if (cached && cached.fingerprint === fingerprint) return cached.token;
  const body = await requestJson<{ access_token?: string; expires_in?: number }>(
    conn.fetch,
    `${EBAY_API}/identity/v1/oauth2/token`,
    {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(key).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: EBAY_SCOPE }),
      what: 'eBay sign-in',
      ...(signal ? { signal } : {}),
    },
  ).catch((err: unknown) => {
    // A rejected client id/secret is an auth failure (A5), whatever status eBay picks.
    if (err instanceof HttpError && (err.status === 400 || err.status === 401)) {
      throw new HttpError(401, `eBay rejected the client id or secret (${err.message})`, err.body);
    }
    throw err;
  });
  if (!body?.access_token) throw new ToolFailure('eBay did not issue an application token');
  const ttlSec = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : 7200;
  tokens.set(tokenKey(conn), {
    token: body.access_token,
    fingerprint,
    expiresAt: Date.now() + Math.max(60, ttlSec) * 1000,
  });
  return body.access_token;
}

export function createEbayClient(conn: ConnectionCtx) {
  return async <T>(path: string, query: Query, signal?: AbortSignal): Promise<T> => {
    const marketplace = (await conn.secret('marketplace'))?.trim() || 'EBAY_US';
    const call = async () =>
      request(conn.fetch, `${EBAY_API}${path}`, {
        query,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${await ebayAppToken(conn, signal)}`,
          'x-ebay-c-marketplace-id': marketplace,
          accept: 'application/json',
        },
        ...(signal ? { signal } : {}),
      });
    let res = await call();
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined);
      // The cached token expired early or was revoked: one fresh token, then give up.
      tokens.delete(tokenKey(conn));
      res = await call();
    }
    const out = await requestJsonFrom<T>(res);
    if (out === undefined) throw new ToolFailure('eBay sent an empty response');
    return out;
  };
}

async function requestJsonFrom<T>(res: Response): Promise<T | undefined> {
  const { text, truncated } = await readLimited(res, res.ok ? DEFAULT_MAX_JSON_BYTES : MAX_ERROR_BODY_BYTES);
  if (res.ok && truncated) {
    throw new HttpError(res.status, 'eBay response exceeded size limit');
  }
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const errors = (body as { errors?: { message?: string; longMessage?: string }[] } | undefined)?.errors;
    const detail = errors?.[0]?.longMessage || errors?.[0]?.message;
    throw new HttpError(
      res.status,
      res.status === 429 ? 'eBay is rate limited' : `eBay answered ${res.status}${detail ? `: ${detail}` : ''}`,
      body,
    );
  }
  return body as T | undefined;
}

const price = (p: Price | undefined) =>
  p
    ? `${Number(p.value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${p.currency}`
    : '';

function shipping(s: EbayItemSummary): string {
  const o = s.shippingOptions?.[0];
  if (!o) return '';
  if (o.shippingCostType === 'CALCULATED') return 'calculated shipping';
  const cost = o.shippingCost ? Number(o.shippingCost.value) : Number.NaN;
  if (cost === 0) return 'free shipping';
  return Number.isFinite(cost) ? `+${price(o.shippingCost)} shipping` : '';
}

export function fmtSummary(s: EbayItemSummary): string {
  const auction = s.buyingOptions?.includes('AUCTION') && !s.buyingOptions.includes('FIXED_PRICE');
  const parts = [
    auction ? `bid ${price(s.currentBidPrice ?? s.price)}` : price(s.price),
    shipping(s),
    s.condition,
    s.seller?.username
      ? `seller ${s.seller.username}${s.seller.feedbackPercentage ? ` (${s.seller.feedbackPercentage}%)` : ''}`
      : '',
    s.itemLocation?.country ? `ships from ${s.itemLocation.country}` : '',
    auction && s.itemEndDate ? `ends ${s.itemEndDate.slice(0, 16).replace('T', ' ')} UTC` : '',
  ].filter(Boolean);
  return `${squash(s.title)} — ${parts.join(', ')}\n  ${s.itemWebUrl ?? ''} [item ${s.itemId}]`;
}

const SORTS = { best: undefined, price: 'price', price_desc: '-price', newest: 'newlyListed', ending: 'endingSoonest' };

const CURRENCY_RE = /^[A-Za-z]{3}$/;
const ITEM_ID_RE = /^[A-Za-z0-9|._-]{3,100}$/;

/** Browse API `filter` from the tool's simple arguments. */
export function buildFilter(a: {
  min_price?: number | undefined;
  max_price?: number | undefined;
  currency?: string | undefined;
  condition?: 'new' | 'used' | undefined;
  buying?: 'buy_it_now' | 'auction' | undefined;
}): string | undefined {
  const f: string[] = [];
  if (a.min_price !== undefined || a.max_price !== undefined) {
    const currency = a.currency ?? 'USD';
    if (!CURRENCY_RE.test(currency)) throw new ToolFailure('currency must be a 3-letter ISO code');
    f.push(`price:[${a.min_price ?? ''}..${a.max_price ?? ''}]`);
    f.push(`priceCurrency:${currency.toUpperCase()}`);
  }
  if (a.condition) f.push(`conditions:{${a.condition === 'new' ? 'NEW' : 'USED'}}`);
  if (a.buying) f.push(`buyingOptions:{${a.buying === 'auction' ? 'AUCTION' : 'FIXED_PRICE'}}`);
  return f.length ? f.join(',') : undefined;
}

/** Explicit allowlist projection for `ebay_item` tool `data` (never passes raw remote JSON). */
const publicEbayItem = (it: EbayItem) =>
  stripUntrustedUserAction({
    item_id: it.itemId,
    title: it.title,
    price: it.price ?? null,
    current_bid_price: it.currentBidPrice ?? null,
    condition: it.condition ?? null,
    url: it.itemWebUrl ?? null,
    image: it.image?.imageUrl ?? null,
    seller: it.seller
      ? {
          username: it.seller.username ?? null,
          feedback_percentage: it.seller.feedbackPercentage ?? null,
          feedback_score: it.seller.feedbackScore ?? null,
        }
      : null,
    buying_options: it.buyingOptions ?? [],
    item_end_date: it.itemEndDate ?? null,
    brand: it.brand ?? null,
    category_path: it.categoryPath ?? null,
    short_description: it.shortDescription ?? null,
    availability: it.estimatedAvailabilities?.[0]
      ? {
          status: it.estimatedAvailabilities[0].estimatedAvailabilityStatus ?? null,
          quantity: it.estimatedAvailabilities[0].estimatedAvailableQuantity ?? null,
        }
      : null,
    return_terms: it.returnTerms
      ? {
          returns_accepted: it.returnTerms.returnsAccepted ?? null,
          return_period: it.returnTerms.returnPeriod
            ? {
                value: it.returnTerms.returnPeriod.value ?? null,
                unit: it.returnTerms.returnPeriod.unit ?? null,
              }
            : null,
        }
      : null,
    aspects: (it.localizedAspects ?? []).slice(0, 12).map((x) => ({ name: x.name, value: x.value })),
  });

export function ebayTools(conn: ConnectionCtx): Tool[] {
  const api = createEbayClient(conn);
  const env = { service: 'eBay', conn };
  return [
    defineTool(
      {
        name: 'ebay_search',
        description:
          'Search eBay listings. Optional price range (in currency, default USD), condition (new/used), buying format (buy_it_now/auction) and sort (best, price, price_desc, newest, ending).',
        args: z.object({
          query: z.string().min(1).max(350),
          min_price: z.number().nonnegative().optional(),
          max_price: z.number().positive().optional(),
          currency: z.string().regex(CURRENCY_RE, 'use a 3-letter ISO currency code').optional(),
          condition: z.enum(['new', 'used']).optional(),
          buying: z.enum(['buy_it_now', 'auction']).optional(),
          sort: z.enum(['best', 'price', 'price_desc', 'newest', 'ending']).default('best'),
          limit: z.number().int().min(1).max(50).default(10),
        }),
        annotations: READ,
        async run(a, ctx) {
          const body = await api<{ total?: number; itemSummaries?: EbayItemSummary[] }>(
            '/buy/browse/v1/item_summary/search',
            { q: a.query, limit: a.limit, filter: buildFilter(a), sort: SORTS[a.sort] },
            ctx.signal,
          );
          const items = body.itemSummaries ?? [];
          if (!items.length) return `No eBay listings match "${a.query}".`;
          return {
            content: [
              `${items.length} of ${body.total ?? items.length} listings for "${a.query}":`,
              ...items.map((s, i) => `${i + 1}. ${fmtSummary(s)}`),
            ].join('\n'),
            data: items.map((s) => ({
              item_id: s.itemId,
              title: s.title,
              price: s.price ?? null,
              condition: s.condition ?? null,
              url: s.itemWebUrl ?? null,
              image: s.image?.imageUrl ?? null,
              seller: s.seller?.username ?? null,
              buying_options: s.buyingOptions ?? [],
            })),
            citations: items
              .filter((s) => s.itemWebUrl)
              .map((s) => ({ owner_type: 'web', owner_id: s.itemWebUrl!, uri: s.itemWebUrl!, title: s.title })),
          };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'ebay_item',
        description: 'Details of one eBay listing by item id (from ebay_search, e.g. "v1|1234567890|0").',
        args: z.object({
          item_id: z
            .string()
            .regex(ITEM_ID_RE, 'invalid eBay item id')
            .refine((s) => s !== '.' && s !== '..' && !s.includes('..'), 'invalid eBay item id'),
        }),
        annotations: READ,
        async run(a, ctx) {
          const it = await api<EbayItem>(`/buy/browse/v1/item/${encodeURIComponent(a.item_id)}`, {}, ctx.signal);
          const aspects = (it.localizedAspects ?? []).slice(0, 12).map((x) => `${x.name}: ${x.value}`);
          const avail = it.estimatedAvailabilities?.[0];
          const ret = it.returnTerms;
          const lines = [
            fmtSummary(it),
            it.categoryPath ? `Category: ${it.categoryPath}` : '',
            avail?.estimatedAvailabilityStatus
              ? `Availability: ${avail.estimatedAvailabilityStatus.toLowerCase().replace(/_/g, ' ')}${
                  avail.estimatedAvailableQuantity ? ` (${avail.estimatedAvailableQuantity})` : ''
                }`
              : '',
            ret
              ? `Returns: ${ret.returnsAccepted ? `accepted${ret.returnPeriod?.value ? ` within ${ret.returnPeriod.value} ${String(ret.returnPeriod.unit ?? '').toLowerCase()}` : ''}` : 'not accepted'}`
              : '',
            aspects.length ? `Details: ${aspects.join('; ')}` : '',
            clip(
              squash(it.shortDescription || (it.description && replaceTags(it.description, /<[^>]+>/g, ' ')) || ''),
              1200,
            ),
          ].filter(Boolean);
          return {
            content: lines.join('\n'),
            data: publicEbayItem(it),
            ...(it.itemWebUrl
              ? { citations: [{ owner_type: 'web', owner_id: it.itemWebUrl, uri: it.itemWebUrl, title: it.title }] }
              : {}),
          };
        },
      },
      env,
    ),
  ];
}

export const ebay: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: EBAY_BUNDLE_ID,
    name: 'eBay',
    version: '1.0.0',
    description: 'Search eBay listings and read item details through eBay’s Browse API.',
    phosphor_icon: 'ShoppingBag',
    connections: 'single',
    install_steps: [
      {
        type: 'secret',
        id: 'client_id',
        scope: 'connection',
        label: 'eBay App ID (Client ID)',
        help: 'Create a production keyset at developer.ebay.com → My Account → Application Keys.',
      },
      {
        type: 'secret',
        id: 'client_secret',
        scope: 'connection',
        label: 'eBay Cert ID (Client Secret)',
      },
      {
        type: 'text',
        id: 'marketplace',
        scope: 'connection',
        label: 'Marketplace',
        placeholder: 'EBAY_US',
        help: 'The eBay site to search, e.g. EBAY_US, EBAY_GB or EBAY_DE.',
        validator: `^(${EBAY_MARKETPLACES.join('|')})$`,
        optional: true,
      },
    ],
    permissions_default: 'read_only',
    network: { egress: ['api.ebay.com'] },
    categories: ['shopping'],
    homepage: 'https://developer.ebay.com/api-docs/buy/browse/overview.html',
    requires_internet: true,
  },
  foreground: (conn) => ebayTools(conn),
};
