import type { ConnectionCtx, ContextItemDraft, ContextSink, CycleResult } from '@opentruffle/shared';
import type { Api } from 'grammy';
import {
  createTelegramApi,
  TelegramAuthError,
  TelegramConflictError,
  type TelegramRuntimeOptions,
  telegramToken,
  tgCall,
  tgSignal,
} from './client.js';
import {
  chatInfo,
  contextLine,
  messageLink,
  type TgMessage,
  type TgUpdate,
  type TgUser,
  telegramPriority,
  toStoredMessage,
  truncate,
} from './format.js';
import { TelegramStore, upsertMessage } from './store.js';

export interface TelegramCycleOptions extends TelegramRuntimeOptions {
  /** getUpdates batches (100 updates each) per cycle (default 10). */
  maxBatches?: number;
}

export const ALLOWED_UPDATES = ['message', 'edited_message', 'channel_post', 'edited_channel_post'] as const;
const MAX_ITEM_CHARS = 4000;

/** Optional `allowed_chats` setting: chat ids or @usernames. Empty → every chat the bot is in. */
export function parseAllowedChats(raw: string | undefined): Set<string> | null {
  const parts = (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  return parts.length ? new Set(parts) : null;
}

export function chatAllowed(m: TgMessage, allowed: Set<string> | null): boolean {
  if (!allowed) return true;
  const keys = [String(m.chat.id), m.chat.username?.toLowerCase()];
  if (m.chat.type === 'private') keys.push(m.from?.username?.toLowerCase(), m.from ? String(m.from.id) : undefined);
  return keys.some((k) => k !== undefined && allowed.has(k));
}

export function parseUpdateCursor(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  return Number(raw);
}

/** The bot's own user (`getMe`); a 401/404 here means the token is wrong or revoked. */
export async function botUser(api: Api, signal?: AbortSignal): Promise<TgUser> {
  return (await tgCall(() => api.getMe(tgSignal(signal)), signal ? { signal } : {})) as TgUser;
}

/** One background cycle: drain pending bot updates into the local log and the context sink. */
export async function telegramCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: TelegramCycleOptions = {},
): Promise<CycleResult> {
  let items = 0;
  let last = parseUpdateCursor(conn.cursor.get());
  const cursor = () => (last !== undefined ? { cursor: String(last) } : {});
  try {
    const token = await telegramToken(conn);
    const api = createTelegramApi(token, conn.fetch, o);
    const me = await botUser(api, signal);
    const allowed = parseAllowedChats(await conn.secret('allowed_chats'));
    const store = new TelegramStore(conn.dataDir);
    const callOpts = { signal, ...(o.sleep ? { sleep: o.sleep } : {}) };

    for (let batch = 0; batch < (o.maxBatches ?? 10); batch++) {
      if (signal.aborted) break;
      const updates = (await tgCall(
        () =>
          api.getUpdates(
            {
              ...(last !== undefined ? { offset: last + 1 } : {}),
              limit: 100,
              timeout: 0,
              allowed_updates: [...ALLOWED_UPDATES],
            },
            tgSignal(signal),
          ),
        callOpts,
      )) as unknown as TgUpdate[];
      if (!updates.length) break;

      const accepted: { m: TgMessage; edited: boolean }[] = [];
      for (const u of updates) {
        const m = u.message ?? u.channel_post ?? u.edited_message ?? u.edited_channel_post;
        const edited = Boolean(u.edited_message ?? u.edited_channel_post);
        if (m && chatAllowed(m, allowed)) accepted.push({ m, edited });
      }
      if (accepted.length) {
        await store.update((d) => {
          for (const { m } of accepted) {
            upsertMessage(d, chatInfo(m.chat), toStoredMessage(m, { outgoing: m.from?.id === me.id }));
          }
        });
      }
      for (const { m, edited } of accepted) {
        const item = toContextItem(conn, m, edited, me);
        if (!item) continue;
        await sink.submit(item);
        items++;
      }
      // Follow the batch, even downwards: after a week without updates Telegram restarts update ids at
      // a random number, and holding on to an older, higher id would never confirm the new ones.
      last = Math.max(...updates.map((u) => u.update_id));
      conn.cursor.set(String(last));
      if (updates.length < 100) break;
    }
    if (signal.aborted) return { items, error: 'cycle aborted', ...cursor() };
    return { items, ...cursor() };
  } catch (err) {
    if (err instanceof TelegramAuthError) {
      return { items, auth_failure: true, error: err.message, ...cursor() };
    }
    if (signal.aborted) return { items, error: 'cycle aborted', ...cursor() };
    if (err instanceof TelegramConflictError) return { items, error: err.message, ...cursor() };
    conn.log.warn('telegram cycle failed', { error: String(err) });
    return { items, error: (err as Error).message ?? String(err), ...cursor() };
  }
}

function toContextItem(conn: ConnectionCtx, m: TgMessage, edited: boolean, me: TgUser): ContextItemDraft | null {
  if (m.from?.id === me.id) return null;
  const line = contextLine(m, edited);
  if (!line.replace(/^\[[^\]]*\][^:]*:\s*/, '').trim()) return null;
  const link = messageLink(m.chat, m.message_id);
  return {
    app_id: conn.appId,
    connection_id: conn.connectionId,
    external_id: edited ? `${m.chat.id}:${m.message_id}:edit:${m.edit_date ?? m.date}` : `${m.chat.id}:${m.message_id}`,
    content: truncate(line, MAX_ITEM_CHARS),
    uris: link ? [link] : [],
    priority: telegramPriority(m, me),
    occurred_at: (m.edit_date ?? m.date) * 1000,
  };
}
