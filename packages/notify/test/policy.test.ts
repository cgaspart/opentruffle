import { describe, expect, it } from 'vitest';
import {
  classifyHttpStatus,
  DEDUPE_WINDOW_MS,
  decide,
  inQuietHours,
  localMinutes,
  mapUrgency,
  nextLocalTime,
  parseRetryAfter,
  planChannels,
  quietHoursEnd,
  urgencyAtLeast,
} from '../src/policy.js';

const QUIET = { enabled: true, start: '23:00', end: '07:30' };
const utc = (iso: string) => Date.parse(iso);

describe('quiet hours', () => {
  it('covers a window that wraps past midnight, in the user timezone', () => {
    expect(inQuietHours(utc('2026-12-08T22:59:00Z'), QUIET, 'UTC')).toBe(false);
    expect(inQuietHours(utc('2026-12-08T23:00:00Z'), QUIET, 'UTC')).toBe(true);
    expect(inQuietHours(utc('2026-12-09T03:00:00Z'), QUIET, 'UTC')).toBe(true);
    expect(inQuietHours(utc('2026-12-09T07:29:59Z'), QUIET, 'UTC')).toBe(true);
    expect(inQuietHours(utc('2026-12-09T07:30:00Z'), QUIET, 'UTC')).toBe(false);
    // 23:30 in Rome (UTC+1 in December) is 22:30Z.
    expect(inQuietHours(utc('2026-12-08T22:30:00Z'), QUIET, 'Europe/Rome')).toBe(true);
    expect(inQuietHours(utc('2026-12-08T22:30:00Z'), QUIET, 'America/New_York')).toBe(false);
  });

  it('handles same-day windows, disabled and empty windows, and unknown zones', () => {
    const nap = { enabled: true, start: '13:00', end: '15:00' };
    expect(inQuietHours(utc('2026-12-08T14:00:00Z'), nap, 'UTC')).toBe(true);
    expect(inQuietHours(utc('2026-12-08T15:00:00Z'), nap, 'UTC')).toBe(false);
    expect(inQuietHours(utc('2026-12-08T23:30:00Z'), { ...QUIET, enabled: false }, 'UTC')).toBe(false);
    expect(inQuietHours(utc('2026-12-08T23:30:00Z'), { enabled: true, start: '23:00', end: '23:00' }, 'UTC')).toBe(
      false,
    );
    expect(inQuietHours(utc('2026-12-08T23:30:00Z'), QUIET, 'Not/AZone')).toBe(true);
  });

  it('computes when quiet hours end', () => {
    expect(quietHoursEnd(utc('2026-12-08T23:30:00Z'), QUIET, 'UTC')).toBe(utc('2026-12-09T07:30:00Z'));
    expect(quietHoursEnd(utc('2026-12-09T05:10:20Z'), QUIET, 'UTC')).toBe(utc('2026-12-09T07:30:00Z'));
    expect(quietHoursEnd(utc('2026-12-09T12:00:00Z'), QUIET, 'UTC')).toBeNull();
    // Tokyo (UTC+9): 07:30 JST = 22:30Z the previous day.
    expect(quietHoursEnd(utc('2026-12-08T15:00:00Z'), QUIET, 'Asia/Tokyo')).toBe(utc('2026-12-08T22:30:00Z'));
  });

  it('is correct across DST changes', () => {
    // New York falls back on 2026-11-01: 23:30 EDT (03:30Z) → 07:30 EST (12:30Z).
    expect(quietHoursEnd(utc('2026-11-01T03:30:00Z'), QUIET, 'America/New_York')).toBe(utc('2026-11-01T12:30:00Z'));
    // …and springs forward on 2027-03-14: 23:30 EST (04:30Z) → 07:30 EDT (11:30Z).
    expect(quietHoursEnd(utc('2027-03-14T04:30:00Z'), QUIET, 'America/New_York')).toBe(utc('2027-03-14T11:30:00Z'));
    // A wall time skipped by the gap (02:30 does not exist that night) resolves to the gap's end.
    expect(nextLocalTime(utc('2027-03-14T05:00:00Z'), '02:30', 'America/New_York')).toBe(utc('2027-03-14T07:00:00Z'));
    expect(localMinutes(utc('2027-03-14T07:00:00Z'), 'America/New_York')).toBe(180);
  });

  it('nextLocalTime is always strictly in the future', () => {
    const t = utc('2026-12-09T07:30:00Z');
    expect(nextLocalTime(t, '07:30', 'UTC')).toBe(utc('2026-12-10T07:30:00Z'));
    expect(nextLocalTime(t - 1, '07:30', 'UTC')).toBe(t);
  });
});

describe('decide', () => {
  const at = (iso: string, urgency: 'low' | 'normal' | 'high' | 'urgent', extra = {}) =>
    decide({ urgency, now: utc(iso), quietHours: QUIET, timeZone: 'UTC', lastDeliveredForTag: null, ...extra });

  it('urgent bypasses quiet hours; high and normal wait for the end; low is dropped', () => {
    const night = '2026-12-09T02:00:00Z';
    const end = utc('2026-12-09T07:30:00Z');
    expect(at(night, 'urgent')).toEqual({ action: 'send' });
    expect(at(night, 'high')).toEqual({ action: 'defer', until: end, reason: 'quiet_hours' });
    expect(at(night, 'normal')).toEqual({ action: 'defer', until: end, reason: 'quiet_hours' });
    expect(at(night, 'low')).toEqual({ action: 'drop', reason: 'quiet_hours' });
    for (const u of ['low', 'normal', 'high', 'urgent'] as const) {
      expect(at('2026-12-09T12:00:00Z', u)).toEqual({ action: 'send' });
    }
  });

  it('drops a tag delivered within the last 10 minutes, even when urgent', () => {
    const now = utc('2026-12-09T12:00:00Z');
    const recent = { tag: 'card:abc', lastDeliveredForTag: now - DEDUPE_WINDOW_MS + 1 };
    expect(at('2026-12-09T12:00:00Z', 'urgent', recent)).toEqual({ action: 'drop', reason: 'deduped' });
    const old = { tag: 'card:abc', lastDeliveredForTag: now - DEDUPE_WINDOW_MS };
    expect(at('2026-12-09T12:00:00Z', 'normal', old)).toEqual({ action: 'send' });
    // Without a tag there is nothing to dedupe on.
    expect(at('2026-12-09T12:00:00Z', 'normal', { lastDeliveredForTag: now })).toEqual({ action: 'send' });
  });
});

describe('urgency mapping', () => {
  it('maps to Web Push, ntfy and Telegram settings', () => {
    expect(mapUrgency('low')).toMatchObject({ webPush: 'low', ntfyPriority: 2, telegramSilent: true });
    expect(mapUrgency('normal')).toMatchObject({ webPush: 'normal', ntfyPriority: 3, telegramSilent: false });
    expect(mapUrgency('high')).toMatchObject({ webPush: 'high', ntfyPriority: 4 });
    expect(mapUrgency('urgent')).toMatchObject({ webPush: 'high', ntfyPriority: 5, ntfyTags: ['rotating_light'] });
    expect(urgencyAtLeast('urgent', 'high')).toBe(true);
    expect(urgencyAtLeast('normal', 'high')).toBe(false);
  });
});

describe('planChannels', () => {
  const base = {
    urgency: 'high' as const,
    pushTargets: 0,
    configured: ['telegram', 'ntfy'] as const,
    minUrgencyOutsidePush: 'high' as const,
    airgap: false,
  };

  it('prefers push and keeps fallbacks for when push reaches no device', () => {
    expect(planChannels({ ...base, pushTargets: 2 })).toEqual({ push: true, fallbacks: ['telegram', 'ntfy'] });
    expect(planChannels(base)).toEqual({ push: false, fallbacks: ['telegram', 'ntfy'] });
    expect(planChannels({ ...base, configured: ['ntfy'] })).toEqual({ push: false, fallbacks: ['ntfy'] });
  });

  it('applies min_urgency_outside_push to implicit fallbacks only', () => {
    expect(planChannels({ ...base, urgency: 'normal' })).toEqual({
      push: false,
      fallbacks: [],
      blocked: 'below_min_urgency',
    });
    expect(planChannels({ ...base, urgency: 'normal', pushTargets: 1 })).toEqual({ push: true, fallbacks: [] });
    expect(planChannels({ ...base, urgency: 'low', requested: ['telegram'] })).toEqual({
      push: false,
      fallbacks: ['telegram'],
    });
  });

  it('honours an explicit channel list', () => {
    expect(planChannels({ ...base, pushTargets: 1, requested: ['push'] })).toEqual({ push: true, fallbacks: [] });
    expect(planChannels({ ...base, pushTargets: 1, requested: ['ntfy'] })).toEqual({
      push: false,
      fallbacks: ['ntfy'],
    });
    expect(planChannels({ ...base, requested: ['push'] })).toEqual({
      push: false,
      fallbacks: [],
      blocked: 'no_channel',
    });
  });

  it('keeps only LAN-local channels in air-gap mode', () => {
    expect(planChannels({ ...base, pushTargets: 1, airgap: true })).toEqual({
      push: false,
      fallbacks: [],
      blocked: 'airgap',
    });
    expect(planChannels({ ...base, pushTargets: 1, airgap: true, localOnly: ['ntfy'] })).toEqual({
      push: false,
      fallbacks: ['ntfy'],
    });
    expect(planChannels({ ...base, configured: [], airgap: true })).toEqual({
      push: false,
      fallbacks: [],
      blocked: 'no_channel',
    });
  });
});

describe('HTTP status helpers', () => {
  it('classifies delivery responses', () => {
    expect(classifyHttpStatus(201)).toBe('ok');
    expect(classifyHttpStatus(410)).toBe('gone');
    expect(classifyHttpStatus(404)).toBe('gone');
    expect(classifyHttpStatus(429)).toBe('transient');
    expect(classifyHttpStatus(503)).toBe('transient');
    expect(classifyHttpStatus(400)).toBe('permanent');
    expect(classifyHttpStatus(413)).toBe('permanent');
  });

  it('parses Retry-After', () => {
    const now = utc('2026-12-09T12:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('Wed, 09 Dec 2026 12:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter('soon', now)).toBeUndefined();
  });
});
