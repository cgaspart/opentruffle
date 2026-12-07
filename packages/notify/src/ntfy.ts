import type { Urgency } from '@opentruffle/shared';
import { type ChannelResult, classifyHttpStatus, mapUrgency, parseRetryAfter } from './policy.js';

/**
 * ntfy fallback channel (§3.5): JSON publish (`POST <server>/` with `{topic, title, message,
 * priority, tags, click}`) to a self-hosted or public ntfy server. URL and topic come from
 * `settings.notify_channels`; optional credentials (access token, or user + password) from the
 * vault.
 */

export type NtfyAuth = { token: string } | { username: string; password: string };

export interface NtfyMessage {
  title: string;
  body: string;
  urgency: Urgency;
  /** Absolute URL opened when the notification is tapped. */
  link?: string | undefined;
}

export interface NtfyOptions {
  /** Server root, e.g. `https://ntfy.sh` or `http://192.168.1.10:8090/ntfy`. */
  url: string;
  topic: string;
  auth?: NtfyAuth | undefined;
  fetch: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

/** ntfy rejects messages above 4 KiB unless attachments are enabled; keep well below. */
export const NTFY_MAX_MESSAGE = 3800;

/** ntfy topics: 1–64 characters of `[-_A-Za-z0-9]`. */
export const isValidNtfyTopic = (t: string): boolean => /^[-_A-Za-z0-9]{1,64}$/.test(t);

export function ntfyAuthHeader(auth: NtfyAuth | undefined): string | undefined {
  if (!auth) return undefined;
  if ('token' in auth) return `Bearer ${auth.token}`;
  return `Basic ${Buffer.from(`${auth.username}:${auth.password}`, 'utf8').toString('base64')}`;
}

/** The JSON body ntfy's publish-as-JSON endpoint takes. */
export function ntfyPublishBody(m: NtfyMessage, topic: string): Record<string, unknown> {
  const u = mapUrgency(m.urgency);
  const message = m.body || m.title;
  return {
    topic,
    title: m.title,
    message: message.length > NTFY_MAX_MESSAGE ? `${message.slice(0, NTFY_MAX_MESSAGE - 1)}…` : message,
    priority: u.ntfyPriority,
    ...(u.ntfyTags.length ? { tags: u.ntfyTags } : {}),
    ...(m.link ? { click: m.link } : {}),
  };
}

/** True when the server is on this box or the LAN (usable in air-gap mode). */
export function isLocalUrl(raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.home.arpa')) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
    );
  }
  return host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
}

/** Publish one notification. Never throws. */
export async function sendNtfy(m: NtfyMessage, o: NtfyOptions): Promise<ChannelResult> {
  if (!isValidNtfyTopic(o.topic)) return { ok: false, transient: false, error: `invalid ntfy topic: ${o.topic}` };
  let url: string;
  try {
    const u = new URL(o.url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('unsupported protocol');
    // JSON publishing posts to the server root (which may sit under a path prefix).
    url = u.toString().replace(/\/?$/, '/');
  } catch {
    return { ok: false, transient: false, error: `invalid ntfy url: ${o.url}` };
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const authorization = ntfyAuthHeader(o.auth);
  if (authorization) headers.authorization = authorization;
  let res: Response;
  try {
    res = await o.fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(ntfyPublishBody(m, o.topic)),
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    });
  } catch (err) {
    return { ok: false, transient: true, error: `ntfy request failed: ${(err as Error).message}` };
  }
  const text = await res.text().catch(() => '');
  const kind = classifyHttpStatus(res.status);
  if (kind === 'ok') return { ok: true, status: res.status };
  let detail = text.slice(0, 200);
  try {
    const j = JSON.parse(text) as { error?: string };
    if (j.error) detail = j.error;
  } catch {
    // plain-text error body
  }
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'), (o.now ?? Date.now)());
  return {
    ok: false,
    transient: kind === 'transient',
    error: `ntfy answered ${res.status}${detail ? `: ${detail}` : ''}`,
    status: res.status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}
