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
/** Transactions submitted per cycle (the rest wait for the next run). */
export const MERCURY_CYCLE_MAX = 50;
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

const publicAccount = (a: MercuryAccount) => {
  const { accountNumber, routingNumber: _r, ...rest } = a;
  return { ...rest, accountNumber: maskAccountNumber(accountNumber) };
};

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')
  .optional();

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
        args: z.object({ account_id: z.string().min(1).max(100) }),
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
          account_id: z.string().min(1).max(100),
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
            data: txs,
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

/**
 * Background cycle: transactions created since the cursor (an ISO timestamp), across all
 * accounts, one context item each (deduped by transaction id).
 */
export async function mercuryCycle(conn: ConnectionCtx, sink: ContextSink, signal: AbortSignal): Promise<CycleResult> {
  const api = createMercuryClient(conn);
  const since = conn.cursor.get();
  let accounts: MercuryAccount[];
  try {
    accounts = (await api<{ accounts?: MercuryAccount[] }>('/accounts', {}, signal)).accounts ?? [];
  } catch (err) {
    if (err instanceof HttpError && err.unauthorized) return { items: 0, auth_failure: true, error: err.message };
    if (err instanceof ToolFailure && /missing api_token/.test(err.message)) {
      return { items: 0, auth_failure: true, error: err.message };
    }
    throw err;
  }
  // First run: only the last day, not the whole history.
  const start = since ?? new Date(Date.now() - 86_400_000).toISOString();
  const found: { tx: MercuryTransaction; account: MercuryAccount }[] = [];
  for (const account of accounts) {
    if (signal.aborted) break;
    const body = await api<{ transactions?: MercuryTransaction[] }>(
      `/account/${encodeURIComponent(account.id)}/transactions`,
      { limit: MERCURY_CYCLE_MAX, order: 'desc', start: start.slice(0, 10) },
      signal,
    );
    for (const tx of body.transactions ?? []) {
      if (Date.parse(tx.createdAt) > Date.parse(start)) found.push({ tx, account });
    }
  }
  found.sort((x, y) => Date.parse(x.tx.createdAt) - Date.parse(y.tx.createdAt));
  const batch = found.slice(0, MERCURY_CYCLE_MAX);
  for (const { tx, account } of batch) {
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
  }
  const last = batch.at(-1)?.tx.createdAt;
  return { items: batch.length, cursor: last ?? start };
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
