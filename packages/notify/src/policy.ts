import type { QuietHours, Urgency } from '@opentruffle/shared';

/**
 * Notification policy (§3.5): urgency mapping (urgent bypasses quiet hours), quiet hours
 * (default 23:00–07:30 in the user's timezone), a 10-minute dedupe window per tag, and the
 * choice of fallback channels (Telegram / ntfy) when no push subscription took the message.
 *
 * Everything here is pure: the notifier feeds in the clock, settings and delivery history.
 */

/** Same-tag notifications within this window after a delivered one are dropped (§3.5). */
export const DEDUPE_WINDOW_MS = 10 * 60_000;

export type ChannelName = 'push' | 'telegram' | 'ntfy';
export type FallbackChannel = Exclude<ChannelName, 'push'>;
export const CHANNELS: readonly ChannelName[] = ['push', 'telegram', 'ntfy'];
export const FALLBACK_CHANNELS: readonly FallbackChannel[] = ['telegram', 'ntfy'];

export const URGENCY_RANK: Readonly<Record<Urgency, number>> = { low: 0, normal: 1, high: 2, urgent: 3 };

export const urgencyAtLeast = (u: Urgency, min: Urgency): boolean => URGENCY_RANK[u] >= URGENCY_RANK[min];

export const maxUrgency = (a: Urgency, b: Urgency): Urgency => (URGENCY_RANK[a] >= URGENCY_RANK[b] ? a : b);

/** RFC 8030 §5.3 `Urgency` header values. */
export type WebPushUrgency = 'very-low' | 'low' | 'normal' | 'high';

export interface ChannelUrgency {
  /** Web Push `Urgency` header: how eagerly the push service wakes the device. */
  webPush: WebPushUrgency;
  /** Web Push `TTL` (seconds): how long the push service keeps it for an offline device. */
  ttlSeconds: number;
  /** ntfy priority 1 (min) … 5 (max). */
  ntfyPriority: 1 | 2 | 3 | 4 | 5;
  /** ntfy tags (emoji shortcodes) shown next to the title. */
  ntfyTags: string[];
  /** Telegram `disable_notification` (delivers without sound). */
  telegramSilent: boolean;
}

/** Per-channel rendering of our four urgency levels. */
export function mapUrgency(u: Urgency): ChannelUrgency {
  switch (u) {
    case 'low':
      return { webPush: 'low', ttlSeconds: 12 * 3600, ntfyPriority: 2, ntfyTags: [], telegramSilent: true };
    case 'normal':
      return { webPush: 'normal', ttlSeconds: 24 * 3600, ntfyPriority: 3, ntfyTags: [], telegramSilent: false };
    case 'high':
      return { webPush: 'high', ttlSeconds: 24 * 3600, ntfyPriority: 4, ntfyTags: ['bell'], telegramSilent: false };
    case 'urgent':
      return {
        webPush: 'high',
        ttlSeconds: 24 * 3600,
        ntfyPriority: 5,
        ntfyTags: ['rotating_light'],
        telegramSilent: false,
      };
  }
}

// ---------------------------------------------------------------------------
// Time of day in the user's timezone
// ---------------------------------------------------------------------------

/** `HH:MM` → minutes after midnight. */
export function parseTimeOfDay(hhmm: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new Error(`invalid time of day: ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      // An unknown IANA zone in settings must not break notifications: fall back to UTC.
      f = formatterFor('UTC');
    }
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock time at `ts` in `timeZone`, as minutes (with fractional seconds) after local midnight. */
export function localMinutes(ts: number, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(new Date(ts));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (get('hour') % 24) * 60 + get('minute') + get('second') / 60;
}

/** True when local minute-of-day `m` falls in the window [from, to) (wrapping past midnight). */
export function inDailyWindow(m: number, from: number, to: number): boolean {
  if (from === to) return false;
  return from < to ? m >= from && m < to : m >= from || m < to;
}

/** Is `ts` inside the quiet hours window? */
export function inQuietHours(ts: number, quiet: QuietHours, timeZone: string): boolean {
  if (!quiet.enabled) return false;
  return inDailyWindow(localMinutes(ts, timeZone), parseTimeOfDay(quiet.start), parseTimeOfDay(quiet.end));
}

/**
 * The first instant after `ts` at which the local wall clock in `timeZone` reads `hhmm`.
 * Fast path: estimate from the current wall time and correct for an offset change (DST). If the
 * wall time is skipped that day (spring-forward gap) or the estimate does not settle, scan
 * minute by minute for the first instant the wall clock reaches or passes `hhmm`.
 */
export function nextLocalTime(ts: number, hhmm: string, timeZone: string): number {
  const target = parseTimeOfDay(hhmm);
  // Wall-clock parts have one-second resolution, so estimate from the start of ts's second.
  const base = Math.floor(ts / 1000) * 1000;
  let delta = target - localMinutes(base, timeZone);
  if (delta <= 0) delta += 1440;
  let candidate = Math.round(base + delta * 60_000);
  for (let i = 0; i < 3; i++) {
    const diff = target - localMinutes(candidate, timeZone);
    // Wrap into (-720, 720] so a 23:59 vs 00:00 mismatch reads as −1, not +1439.
    const wrapped = ((((diff + 720) % 1440) + 1440) % 1440) - 720;
    if (Math.abs(wrapped) < 1 / 120) return candidate > ts ? candidate : scanForLocalTime(ts, target, timeZone);
    candidate = Math.round(candidate + wrapped * 60_000);
  }
  return scanForLocalTime(ts, target, timeZone);
}

/** Minute-step scan (≤ 26 h) for the first instant whose wall time reaches `target` minutes. */
function scanForLocalTime(ts: number, target: number, timeZone: string): number {
  const minute = 60_000;
  let t = Math.floor(ts / minute) * minute + minute;
  let prev = localMinutes(t - minute, timeZone);
  for (let i = 0; i < 26 * 60; i++, t += minute) {
    const cur = localMinutes(t, timeZone);
    const crossed =
      cur >= prev
        ? prev < target && target <= cur
        : // Wall clock went backwards: past midnight (big jump) or a fall-back hour (small jump).
          prev - cur > 720 && (target > prev || target <= cur);
    if (crossed) return t;
    prev = cur;
  }
  return ts + 24 * 3600_000;
}

/** When the current quiet period ends, or null when `ts` is not in quiet hours. */
export function quietHoursEnd(ts: number, quiet: QuietHours, timeZone: string): number | null {
  if (!inQuietHours(ts, quiet, timeZone)) return null;
  return nextLocalTime(ts, quiet.end, timeZone);
}

// ---------------------------------------------------------------------------
// Delivery decision
// ---------------------------------------------------------------------------

export type PolicyDecision =
  | { action: 'send' }
  | { action: 'defer'; until: number; reason: 'quiet_hours' }
  | { action: 'drop'; reason: 'quiet_hours' | 'deduped' };

export interface PolicyInput {
  urgency: Urgency;
  tag?: string | undefined;
  now: number;
  quietHours: QuietHours;
  timeZone: string;
  /** When a notification with the same tag was last delivered (any channel), or null. */
  lastDeliveredForTag: number | null;
}

/**
 * Decide what to do with one notification:
 * - same tag delivered within DEDUPE_WINDOW_MS → drop (`deduped`), whatever the urgency;
 * - `urgent` → send now (bypasses quiet hours);
 * - inside quiet hours: `low` → drop, `normal`/`high` → defer to the end of quiet hours;
 * - otherwise → send now.
 */
export function decide(p: PolicyInput): PolicyDecision {
  if (p.tag && p.lastDeliveredForTag !== null && p.now - p.lastDeliveredForTag < DEDUPE_WINDOW_MS) {
    return { action: 'drop', reason: 'deduped' };
  }
  if (p.urgency === 'urgent') return { action: 'send' };
  const end = quietHoursEnd(p.now, p.quietHours, p.timeZone);
  if (end === null) return { action: 'send' };
  if (p.urgency === 'low') return { action: 'drop', reason: 'quiet_hours' };
  return { action: 'defer', until: end, reason: 'quiet_hours' };
}

// ---------------------------------------------------------------------------
// Channel plan
// ---------------------------------------------------------------------------

export interface ChannelPlanInput {
  urgency: Urgency;
  /** Channels the caller restricted the notification to (undefined = all eligible). */
  requested?: readonly ChannelName[] | undefined;
  /** Number of devices with notify=1 and a push subscription. */
  pushTargets: number;
  /** Fallback channels that are fully configured (chat id + token, url + topic). */
  configured: readonly FallbackChannel[];
  /** settings.notify_channels.min_urgency_outside_push (applies to implicit fallback only). */
  minUrgencyOutsidePush: Urgency;
  /** Air-gap mode: internet channels are unavailable. */
  airgap: boolean;
  /** For air-gap mode: fallback channels that only talk to the LAN (e.g. a local ntfy). */
  localOnly?: readonly FallbackChannel[];
}

export interface ChannelPlan {
  /** Try Web Push to every subscribed device first. */
  push: boolean;
  /** Used only when push delivered to no device (or push is not planned). */
  fallbacks: FallbackChannel[];
  /** Why nothing can be delivered (when push is false and fallbacks is empty). */
  blocked?: 'no_channel' | 'airgap' | 'below_min_urgency';
}

/**
 * Which channels to try. Web Push goes to every device with a subscription; Telegram and ntfy are
 * fallbacks used only when no push subscription took the message (§3.5). Implicit fallbacks
 * (no `requested` list) also require `urgency ≥ min_urgency_outside_push`; an explicit channel
 * list is honoured as asked. In air-gap mode only LAN-local fallbacks remain.
 */
export function planChannels(p: ChannelPlanInput): ChannelPlan {
  const allowed = (c: ChannelName) => !p.requested || p.requested.includes(c);
  const localOnly = new Set(p.localOnly ?? []);
  const push = allowed('push') && p.pushTargets > 0 && !p.airgap;
  let fallbacks = FALLBACK_CHANNELS.filter((c) => allowed(c) && p.configured.includes(c));
  let blocked: ChannelPlan['blocked'];
  if (p.airgap) {
    const before = fallbacks.length;
    fallbacks = fallbacks.filter((c) => localOnly.has(c));
    if (!push && fallbacks.length === 0 && (before > 0 || (allowed('push') && p.pushTargets > 0))) blocked = 'airgap';
  }
  if (!p.requested && !urgencyAtLeast(p.urgency, p.minUrgencyOutsidePush) && fallbacks.length > 0) {
    fallbacks = [];
    if (!push) blocked = 'below_min_urgency';
  }
  if (!push && fallbacks.length === 0 && !blocked) blocked = 'no_channel';
  return blocked ? { push, fallbacks, blocked } : { push, fallbacks };
}

// ---------------------------------------------------------------------------
// Channel results
// ---------------------------------------------------------------------------

export type ChannelResult =
  | { ok: true; status?: number }
  | {
      ok: false;
      /** Worth retrying later (network error, 429, 5xx). */
      transient: boolean;
      error: string;
      status?: number;
      /** Web Push: the subscription no longer exists (404/410) and must be removed. */
      gone?: boolean;
      /** Server-requested delay (Retry-After / Telegram retry_after), ms. */
      retryAfterMs?: number;
    };

/** Classify an HTTP status from a delivery endpoint. */
export function classifyHttpStatus(status: number): 'ok' | 'gone' | 'transient' | 'permanent' {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 404 || status === 410) return 'gone';
  if (status === 408 || status === 425 || status === 429 || status >= 500) return 'transient';
  return 'permanent';
}

/** Parse a `Retry-After` header (delta-seconds or HTTP date) into ms from `now`. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}
