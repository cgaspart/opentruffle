import type { BuiltinApp, ConnectionCtx, ContextPriority, ContextSink, CycleResult, Tool } from '@opentruffle/shared';
import { z } from 'zod';
import { HttpError, type Query, requestJson } from '../web/http.js';
import { clip, defineTool, READ, requireSecret, squash, ToolFailure, toMs } from '../web/kit.js';

// ---------------------------------------------------------------------------
// Mercury (§1.5 A24: "official APIs where public (Mercury API token …)"): business banking through
// Mercury's public REST API with a read-only API token. Tools list accounts, read one account and
// search its transactions; a twice-daily cycle submits new transactions as context, large money
// movements at higher priority. Payments are deliberately not exposed: the token the install step
// asks for is read-only, and moving money stays in Mercury's own app.
// ---------------------------------------------------------------------------

export const MERCURY_BUNDLE_ID = 'dev.opentruffle.mercury';
export const MERCURY_API = 'https://api.mercury.com/api/v1';
/**
 * Transactions submitted per cycle. The cursor only moves past what was submitted, so the rest
 * are picked up by the next run.
 */
export const MERCURY_CYCLE_MAX = 200;
/** Page size of the cycle's transaction listing (oldest first, `offset` paging). */
export const MERCURY_PAGE = 100;
/** Pages read per account per cycle, so a runaway listing cannot stall the cycle. */
const MERCURY_MAX_PAGES = 20;
/** An absolute amount at or above this (USD) is a large movement. */
export const MERCURY_LARGE_USD = 5_000;

export interface MercuryAccount {
  id: string;
  name: string;
  nickname?: string | null;
  status: string;
  type?: string;
  kind?: string;
  availableBalance: number;
  currentBalance: number;
  accountNumber?: string;
  routingNumber?: string;
  createdAt?: string;
}

export interface MercuryTransaction {
  id: string;
  amount: number;
  status: string;
  kind?: string;
  counterpartyName?: string | null;
  bankDescription?: string | null;
  note?: string | null;
  externalMemo?: string | null;
  createdAt: string;
  postedAt?: string | null;
  dashboardLink?: string | null;
}

type Body = Record<string, unknown>;

export function createMercuryClient(conn: ConnectionCtx) {
  return async <T = Body>(path: string, query: Query = {}, signal?: AbortSignal): Promise<T> => {
    const token = await requireSecret(conn, 'api_token', 'Mercury');
    const body = await requestJson<T>(conn.fetch, `${MERCURY_API}${path}`, {
      query,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      what: 'Mercury',
      ...(signal ? { signal } : {}),
    });
    if (body === undefined) throw new ToolFailure('Mercury sent an empty response');
    return body;
  };
}

const money = (n: number) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Last four digits only: account numbers never go to the model in full. */
export const maskAccountNumber = (n: string | undefined) => (n && n.length >= 4 ? `••${n.slice(-4)}` : '');

export const fmtAccount = (a: MercuryAccount) =>
  `${a.nickname || a.name}${a.accountNumber ? ` (${maskAccountNumber(a.accountNumber)})` : ''}: available ${money(
    a.availableBalance,
  )}, current ${money(a.currentBalance)}${a.status && a.status !== 'active' ? `, ${a.status}` : ''} [id ${a.id}]`;

export function txParty(t: MercuryTransaction): string {
  return squash(t.counterpartyName || t.bankDescription || t.externalMemo || t.kind || 'unknown');
}

export const fmtTransaction = (t: MercuryTransaction) =>
  `${(t.postedAt || t.createdAt).slice(0, 10)}  ${money(t.amount).padStart(12)}  ${txParty(t)}${
    t.status !== 'sent' ? ` (${t.status})` : ''
  }${t.note ? ` — ${clip(t.note, 120)}` : ''}`;

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_SEEN_IDS = 2_000;

export interface MercuryAccountCursor {
  at: string;
  seenIds: string[];
  dayOffset?: { day: string; offset: number };
}

export interface MercuryCursorState {
  v: 1;
  defaultAt: string;
  accounts: Record<string, MercuryAccountCursor>;
}

/** Parse a Mercury cycle cursor (either structured v1 JSON or a legacy ISO timestamp string). */
export function readMercuryCursor(raw: string | undefined, nowMs = Date.now()): MercuryCursorState {
  const fallback = new Date(nowMs - 86_400_000).toISOString();
  if (!raw) return { v: 1, defaultAt: fallback, accounts: {} };
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<MercuryCursorState>;
      if (
        parsed &&
        parsed.v === 1 &&
        typeof parsed.defaultAt === 'string' &&
        Number.isFinite(Date.parse(parsed.defaultAt))
      ) {
        const accounts: Record<string, MercuryAccountCursor> = {};
        if (parsed.accounts && typeof parsed.accounts === 'object') {
          for (const [id, entry] of Object.entries(parsed.accounts)) {
            if (!ACCOUNT_ID_RE.test(id) || !entry || typeof entry !== 'object') continue;
            if (typeof entry.at !== 'string' || !Number.isFinite(Date.parse(entry.at))) continue;
            const seenIds = Array.isArray(entry.seenIds)
              ? entry.seenIds.filter((s): s is string => typeof s === 'string' && s.length > 0).slice(-MAX_SEEN_IDS)
              : [];
            const dayOffset =
              entry.dayOffset &&
              typeof entry.dayOffset === 'object' &&
              typeof entry.dayOffset.day === 'string' &&
              /^\d{4}-\d{2}-\d{2}$/.test(entry.dayOffset.day) &&
              typeof entry.dayOffset.offset === 'number' &&
              Number.isInteger(entry.dayOffset.offset) &&
              entry.dayOffset.offset >= 0
                ? { day: entry.dayOffset.day, offset: entry.dayOffset.offset }
                : undefined;
            accounts[id] = { at: entry.at, seenIds, ...(dayOffset ? { dayOffset } : {}) };
          }
        }
        return { v: 1, defaultAt: parsed.defaultAt, accounts };
      }
    } catch {
      // Corrupt cursor: fall back cleanly.
    }
    return { v: 1, defaultAt: fallback, accounts: {} };
  }
  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return { v: 1, defaultAt: trimmed, accounts: {} };
  }
  return { v: 1, defaultAt: fallback, accounts: {} };
}

const publicAccount = (a: MercuryAccount) => ({
  id: a.id,
  name: a.name,
  ...(a.nickname !== undefined ? { nickname: a.nickname } : {}),
  status: a.status,
  ...(a.type !== undefined ? { type: a.type } : {}),
  ...(a.kind !== undefined ? { kind: a.kind } : {}),
  availableBalance: a.availableBalance,
  currentBalance: a.currentBalance,
  accountNumber: maskAccountNumber(a.accountNumber),
  ...(a.createdAt !== undefined ? { createdAt: a.createdAt } : {}),
});

/**
 * What the model and the trace see of a transaction: an allowlist. Mercury's transaction objects
 * also carry counterparty routing and account numbers and addresses (`details.*RoutingInfo`,
 * `details.address`), which never leave the connector.
 */
export const publicTransaction = (t: MercuryTransaction) => ({
  id: t.id,
  amount: t.amount,
  status: t.status,
  ...(t.kind ? { kind: t.kind } : {}),
  counterpartyName: t.counterpartyName ?? null,
  bankDescription: t.bankDescription ?? null,
  note: t.note ?? null,
  externalMemo: t.externalMemo ?? null,
  createdAt: t.createdAt,
  postedAt: t.postedAt ?? null,
  dashboardLink: t.dashboardLink ?? null,
});

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')
  .optional();

const accountIdArg = z.string().regex(ACCOUNT_ID_RE, 'invalid Mercury account id');

export function mercuryTools(conn: ConnectionCtx): Tool[] {
  const api = createMercuryClient(conn);
  const env = { service: 'Mercury', conn };
  return [
    defineTool(
      {
        name: 'mercury_accounts',
        description: 'List the Mercury bank accounts with their available and current balances.',
        args: z.object({}),
        annotations: READ,
        async run(_a, ctx) {
          const body = await api<{ accounts?: MercuryAccount[] }>('/accounts', {}, ctx.signal);
          const accounts = body.accounts ?? [];
          if (!accounts.length) return 'No Mercury accounts.';
          return { content: accounts.map(fmtAccount).join('\n'), data: accounts.map(publicAccount) };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'mercury_account',
        description: 'One Mercury account by id (from mercury_accounts): balances and status.',
        args: z.object({ account_id: accountIdArg }),
        annotations: READ,
        async run(a, ctx) {
          const acct = await api<MercuryAccount>(`/account/${encodeURIComponent(a.account_id)}`, {}, ctx.signal);
          return { content: fmtAccount(acct), data: publicAccount(acct) };
        },
      },
      env,
    ),
    defineTool(
      {
        name: 'mercury_transactions',
        description:
          'Transactions of a Mercury account, newest first. Optional date range (YYYY-MM-DD), text search on the counterparty or description, and status (pending, sent, cancelled, failed).',
        args: z.object({
          account_id: accountIdArg,
          start: isoDate,
          end: isoDate,
          search: z.string().max(200).optional(),
          status: z.enum(['pending', 'sent', 'cancelled', 'failed']).optional(),
          limit: z.number().int().min(1).max(500).default(50),
        }),
        annotations: READ,
        async run(a, ctx) {
          const body = await api<{ total?: number; transactions?: MercuryTransaction[] }>(
            `/account/${encodeURIComponent(a.account_id)}/transactions`,
            {
              limit: a.limit,
              order: 'desc',
              start: a.start,
              end: a.end,
              search: a.search,
              status: a.status,
            },
            ctx.signal,
          );
          const txs = body.transactions ?? [];
          if (!txs.length) return 'No matching transactions.';
          const total = txs.reduce((s, t) => s + (t.status === 'cancelled' || t.status === 'failed' ? 0 : t.amount), 0);
          return {
            content: [
              `${txs.length}${body.total && body.total > txs.length ? ` of ${body.total}` : ''} transactions, net ${money(total)}:`,
              ...txs.map(fmtTransaction),
            ].join('\n'),
            data: txs.map(publicTransaction),
          };
        },
      },
      env,
    ),
  ];
}

export function txPriority(t: MercuryTransaction): ContextPriority {
  if (t.status === 'failed') return 'high';
  if (Math.abs(t.amount) >= MERCURY_LARGE_USD) return 'normal';
  return 'low';
}

const isMercuryAuthError = (err: unknown): err is Error =>
  (err instanceof HttpError && err.unauthorized) ||
  (err instanceof ToolFailure && /missing api_token/.test(err.message));

/**
 * Background cycle: tracks a per-account `{ at, seenIds, dayOffset }` cursor so multi-account
 * polling, timestamp ties, and saturated high-volume days never drop or loop on transactions.
 * Backward compatible with legacy ISO timestamp string cursors.
 */
export async function mercuryCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  const api = createMercuryClient(conn);
  const state = readMercuryCursor(conn.cursor.get());
  const nextState: MercuryCursorState = {
    v: 1,
    defaultAt: state.defaultAt,
    accounts: Object.fromEntries(
      Object.entries(state.accounts).map(([id, c]) => [
        id,
        { at: c.at, seenIds: [...c.seenIds], ...(c.dayOffset ? { dayOffset: { ...c.dayOffset } } : {}) },
      ]),
    ),
  };

  let accounts: MercuryAccount[];
  const found: { tx: MercuryTransaction; account: MercuryAccount; at: number }[] = [];
  // Track how many already-processed cursor-day transactions preceded new items for each account.
  const scanOffsets = new Map<string, { day: string; offset: number }>();

  try {
    accounts = (await api<{ accounts?: MercuryAccount[] }>('/accounts', {}, signal)).accounts ?? [];
    for (const account of accounts) {
      if (!ACCOUNT_ID_RE.test(account.id)) {
        conn.log.warn('ignoring Mercury account with invalid id', { accountId: account.id });
        continue;
      }
      const accCursor = nextState.accounts[account.id] ?? { at: state.defaultAt, seenIds: [] };
      const accStartMs = Date.parse(accCursor.at);
      const effectiveAt = Number.isFinite(accStartMs) ? accCursor.at : state.defaultAt;
      const effectiveMs = Date.parse(effectiveAt);
      const accDay = effectiveAt.slice(0, 10);
      const baseOffset = accCursor.dayOffset?.day === accDay ? accCursor.dayOffset.offset : 0;
      const seenAtCursor = new Set(accCursor.seenIds);

      let kept = 0;
      let oldPrefixOnDay = 0;
      let sawShortPage = false;

      for (let page = 0; page < MERCURY_MAX_PAGES && kept < MERCURY_CYCLE_MAX && !signal.aborted; page++) {
        const body = await api<{ transactions?: MercuryTransaction[] }>(
          `/account/${encodeURIComponent(account.id)}/transactions`,
          // `start` is a date: the listing also holds the cursor day's earlier transactions.
          { limit: MERCURY_PAGE, offset: baseOffset + page * MERCURY_PAGE, order: 'asc', start: accDay },
          signal,
        );
        const txs = body.transactions ?? [];
        for (const tx of txs) {
          const at = Date.parse(tx.createdAt);
          if (!Number.isFinite(at)) continue;
          const alreadyProcessed = at < effectiveMs || (at === effectiveMs && seenAtCursor.has(tx.id));
          if (alreadyProcessed) {
            if (kept === 0 && tx.createdAt.slice(0, 10) === accDay) oldPrefixOnDay++;
            continue;
          }
          found.push({ tx, account, at });
          kept++;
          if (kept >= MERCURY_CYCLE_MAX) break;
        }
        if (txs.length < MERCURY_PAGE) {
          sawShortPage = true;
          break;
        }
      }

      if (baseOffset + oldPrefixOnDay >= MERCURY_PAGE) {
        scanOffsets.set(account.id, { day: accDay, offset: baseOffset + oldPrefixOnDay });
      }
      if (kept === 0 && !sawShortPage && oldPrefixOnDay > 0) {
        // Saturated cursor day: advance the page offset so the next cycle continues past old rows.
        nextState.accounts[account.id] = {
          at: effectiveAt,
          seenIds: [...seenAtCursor].slice(-MAX_SEEN_IDS),
          dayOffset: { day: accDay, offset: baseOffset + oldPrefixOnDay },
        };
      } else if (!nextState.accounts[account.id]) {
        nextState.accounts[account.id] = { at: effectiveAt, seenIds: [...seenAtCursor].slice(-MAX_SEEN_IDS) };
      }
    }
  } catch (err) {
    if (isMercuryAuthError(err)) return { items: 0, auth_failure: true, error: err.message };
    throw err;
  }

  if (signal.aborted) return { items: 0, cursor: JSON.stringify(state) };
  found.sort((x, y) => x.at - y.at || x.tx.id.localeCompare(y.tx.id));
  const batch = found.slice(0, MERCURY_CYCLE_MAX);
  let items = 0;
  for (const { tx, account, at } of batch) {
    if (signal.aborted) break;
    const direction = tx.amount < 0 ? 'Paid' : 'Received';
    const occurred = toMs(tx.postedAt || tx.createdAt);
    await sink.submit({
      app_id: conn.appId,
      connection_id: conn.connectionId,
      external_id: `mercury:tx:${tx.id}`,
      content: `Mercury ${account.nickname || account.name}: ${direction} ${money(Math.abs(tx.amount))} ${
        tx.amount < 0 ? 'to' : 'from'
      } ${txParty(tx)} (${tx.status}).${tx.note ? ` Note: ${clip(tx.note, 200)}` : ''}`,
      uris: tx.dashboardLink ? [tx.dashboardLink] : [],
      priority: txPriority(tx),
      ...(occurred !== undefined ? { occurred_at: occurred } : {}),
    });
    const cur = nextState.accounts[account.id] ?? { at: state.defaultAt, seenIds: [] };
    const curMs = Date.parse(cur.at);
    const txDay = tx.createdAt.slice(0, 10);
    const scan = scanOffsets.get(account.id);
    if (!Number.isFinite(curMs) || at > curMs) {
      nextState.accounts[account.id] = {
        at: tx.createdAt,
        seenIds: [tx.id],
        ...(scan && scan.day === txDay ? { dayOffset: scan } : {}),
      };
    } else if (at === curMs) {
      const merged = cur.seenIds.includes(tx.id) ? cur.seenIds : [...cur.seenIds, tx.id].slice(-MAX_SEEN_IDS);
      nextState.accounts[account.id] = {
        at: cur.at,
        seenIds: merged,
        ...(scan && scan.day === txDay
          ? { dayOffset: scan }
          : cur.dayOffset?.day === txDay
            ? { dayOffset: cur.dayOffset }
            : {}),
      };
    }
    items++;
  }
  return { items, cursor: JSON.stringify(nextState) };
}

export const mercury: BuiltinApp = {
  manifest: {
    manifest_version: 1,
    bundle_id: MERCURY_BUNDLE_ID,
    name: 'Mercury',
    version: '1.0.0',
    description: 'Business bank accounts, balances and transactions through Mercury’s API (read-only token).',
    phosphor_icon: 'Bank',
    connections: 'multi',
    install_steps: [
      {
        type: 'secret',
        id: 'api_token',
        scope: 'connection',
        label: 'Mercury API token',
        help: 'In Mercury: Settings → Developers → API Tokens → Generate (choose Read Only). It is stored encrypted on this box.',
      },
    ],
    permissions_default: 'read_only',
    network: { egress: ['api.mercury.com'] },
    categories: ['finance'],
    homepage: 'https://docs.mercury.com/reference',
    requires_internet: true,
  },
  foreground: (conn) => mercuryTools(conn),
  background: {
    defaultSchedule: { kind: 'times', run_times: ['08:00', '18:00'] },
    cycle: mercuryCycle,
  },
};
