import type { Urgency } from '@opentruffle/shared';
import { type ChannelResult, classifyHttpStatus, mapUrgency, parseRetryAfter } from './policy.js';
import { readBoundedText } from './webpush.js';

/**
 * Telegram fallback channel (§3.5): a bot message to the owner's chat through the Bot API
 * `sendMessage` method. The bot token lives in the vault; the chat id in
 * `settings.notify_channels.telegram_chat_id`.
 */

export const TELEGRAM_API_BASE = 'https://api.telegram.org';
/** Telegram's hard limit for message text (after entity parsing). */
export const TELEGRAM_MAX_TEXT = 4096;

export interface TelegramMessage {
  title: string;
  body: string;
  urgency: Urgency;
  /** Absolute URL. */
  link?: string | undefined;
}

export interface TelegramOptions {
  token: string;
  chatId: string;
  fetch: typeof fetch;
  apiBase?: string;
  timeoutMs?: number;
  now?: () => number;
}

/** Escape text for Telegram's HTML parse mode (only `&`, `<`, `>` and quotes in attributes matter). */
export const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** HTML-escape `text`, cutting it (never inside an entity) so the result fits `budget` characters. */
function fitEscaped(text: string, budget: number): string {
  const escaped = escapeHtml(text);
  if (escaped.length <= budget) return escaped;
  let out = '';
  for (const ch of text) {
    const e = escapeHtml(ch);
    if (out.length + e.length > budget - 1) break;
    out += e;
  }
  return `${out}…`;
}

/** `<b>title</b>`, the body, and an "Open" link; trimmed to Telegram's 4096-character limit. */
export function formatTelegramText(m: TelegramMessage): string {
  const head = `<b>${fitEscaped(m.title, 512)}</b>`;
  const tail = m.link ? `\n\n<a href="${escapeHtml(m.link)}">Open</a>` : '';
  const body = fitEscaped(m.body, TELEGRAM_MAX_TEXT - head.length - tail.length - 1);
  return body ? `${head}\n${body}${tail}` : `${head}${tail}`;
}

interface TelegramResponse {
  ok: boolean;
  description?: string;
  error_code?: number;
  parameters?: { retry_after?: number; migrate_to_chat_id?: number };
}

/** Send one notification. Never throws. */
export async function sendTelegram(m: TelegramMessage, o: TelegramOptions): Promise<ChannelResult> {
  if (!o.token || /[\s/?#\\]/.test(o.token)) {
    return { ok: false, transient: false, error: 'invalid telegram bot token format' };
  }
  const url = `${(o.apiBase ?? TELEGRAM_API_BASE).replace(/\/+$/, '')}/bot${o.token}/sendMessage`;
  let res: Response;
  try {
    res = await o.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify({
        chat_id: o.chatId,
        text: formatTelegramText(m),
        parse_mode: 'HTML',
        disable_notification: mapUrgency(m.urgency).telegramSilent,
        link_preview_options: { is_disabled: true },
      }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
  } catch (err) {
    // Never echo the URL: it contains the bot token.
    return { ok: false, transient: true, error: `telegram request failed: ${redact((err as Error).message, o.token)}` };
  }
  let data: TelegramResponse | null = null;
  try {
    const text = await readBoundedText(res, 64 * 1024);
    data = text ? (JSON.parse(text) as TelegramResponse) : null;
  } catch {
    data = null;
  }
  if (res.ok && data?.ok) return { ok: true, status: res.status };
  const kind = classifyHttpStatus(res.status);
  const description = redact(data?.description ?? res.statusText ?? '', o.token);
  const rawRetry = data?.parameters?.retry_after;
  const retryAfterMs =
    typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry >= 0
      ? rawRetry * 1000
      : parseRetryAfter(res.headers.get('retry-after'), (o.now ?? Date.now)());
  return {
    ok: false,
    // 404 from the Bot API means a bad token, which retrying will not fix.
    transient: kind === 'transient',
    error: `telegram answered ${res.status}${description ? `: ${description}` : ''}`,
    status: res.status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

const redact = (s: string, token: string) => (token ? s.split(token).join('<token>') : s);
