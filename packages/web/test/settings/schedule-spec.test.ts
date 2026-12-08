import type { Schedule } from '@opentruffle/shared';
import { ScheduleCreate } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  createBody,
  describeDays,
  describeEvery,
  describeSpec,
  draftFromSchedule,
  emptyDraft,
  filterSchedules,
  formatWhen,
  fromLocalInput,
  looksLikeCron,
  parseDuration,
  type ScheduleDraft,
  sortSchedules,
  specFromDraft,
  toLocalInput,
  updateBody,
  validateDraft,
} from '../../src/views/settings/schedules/spec.ts';
import { seedSchedules } from './fake-data.ts';

const NOW = new Date(2026, 11, 8, 10, 0).getTime();
const draft = (p: Partial<ScheduleDraft>): ScheduleDraft => ({
  ...emptyDraft(NOW),
  name: 'Test',
  prompt: 'Do it',
  ...p,
});

describe('durations and words', () => {
  it('parses durations', () => {
    expect(parseDuration('15m')).toEqual({ value: 15, unit: 'm' });
    expect(parseDuration('6h')).toEqual({ value: 6, unit: 'h' });
    expect(parseDuration('1500ms')).toEqual({ value: 2, unit: 's' });
    expect(parseDuration('every hour')).toBeNull();
  });

  it('describes intervals and days', () => {
    expect(describeEvery('1h')).toBe('every hour');
    expect(describeEvery('15m')).toBe('every 15 minutes');
    expect(describeDays(['fri', 'mon', 'wed', 'tue', 'thu'])).toBe('on weekdays');
    expect(describeDays(['sun', 'sat'])).toBe('on weekends');
    expect(describeDays(undefined, ['sat', 'sun'])).toBe('on weekdays');
    expect(describeDays(['mon', 'wed'])).toBe('on Mon, Wed');
    expect(describeDays([])).toBe('every day');
  });

  it('describes whole specs', () => {
    expect(describeSpec({ kind: 'interval', every: '15m', daily_window: ['07:00', '23:00'] })).toBe(
      'Every 15 minutes, 07:00–23:00',
    );
    expect(describeSpec({ kind: 'times', run_times: ['18:00', '08:00'], allowed_days: ['sat', 'sun'] })).toBe(
      'At 08:00 and 18:00 on weekends',
    );
    expect(describeSpec({ kind: 'cron', expr: '0 9 * * 1-5' })).toBe('Cron 0 9 * * 1-5');
    expect(describeSpec({ kind: 'always' })).toBe('Always running');
  });

  it('labels nearby times relative to today', () => {
    expect(formatWhen(new Date(2026, 11, 8, 15, 30).getTime(), NOW, 'en-US')).toBe('Today 3:30 PM');
    expect(formatWhen(new Date(2026, 11, 9, 7, 0).getTime(), NOW, 'en-US')).toBe('Tomorrow 7:00 AM');
    expect(formatWhen(new Date(2026, 11, 7, 7, 0).getTime(), NOW, 'en-US')).toBe('Yesterday 7:00 AM');
    expect(formatWhen(new Date(2027, 0, 20, 7, 0).getTime(), NOW, 'en-US')).toMatch(/^Jan 20, 2027/);
  });

  it('shows times in the box’s zone, so they match "At 00:30 every day"', () => {
    // Box in New York, device anywhere: 2026-12-09T05:30Z is 00:30 in New York (13:30 in Manila).
    const now = Date.UTC(2026, 11, 8, 15, 0); // Dec 8, 10:00 AM in New York
    const run = Date.UTC(2026, 11, 9, 5, 30);
    expect(formatWhen(run, now, 'en-US', 'America/New_York')).toBe('Tomorrow 12:30 AM');
    expect(formatWhen(run, now, 'en-US', 'Asia/Manila')).toBe('Tomorrow 1:30 PM');
    expect(formatWhen(Date.UTC(2026, 11, 8, 4, 0), now, 'en-US', 'America/New_York')).toBe('Yesterday 11:00 PM');
    expect(formatWhen(Date.UTC(2026, 11, 11, 17, 0), now, 'en-US', 'America/New_York')).toBe('Fri, Dec 11 12:00 PM');
    expect(describeSpec({ kind: 'once', at: run }, 'en-US', 'America/New_York')).toBe('Once, Dec 9, 2026, 12:30 AM');
  });
});

describe('the builder model', () => {
  it('round-trips every seeded schedule through a draft', () => {
    for (const s of seedSchedules(NOW)) {
      const d = draftFromSchedule(s, NOW);
      expect(specFromDraft(d)).toEqual(s.spec);
      expect(updateBody(d).action).toEqual(s.action);
    }
  });

  it('builds valid create bodies', () => {
    const body = createBody(
      draft({ kind: 'interval', everyValue: 30, everyUnit: 'm', windowOn: true, days: ['sat', 'mon'], threadId: 4 }),
    );
    expect(ScheduleCreate.parse(body)).toMatchObject({
      spec: { kind: 'interval', every: '30m', daily_window: ['08:00', '22:00'], allowed_days: ['mon', 'sat'] },
      action: { type: 'prompt', prompt: 'Do it', thread_id: 4 },
      gate_tool: null,
    });
    // Seven days is the same as no filter.
    expect(specFromDraft(draft({ kind: 'times', runTimes: ['09:00', '09:00', '07:30'] }))).toEqual({
      kind: 'times',
      run_times: ['07:30', '09:00'],
    });
  });

  it('keeps app and system actions untouched', () => {
    const slack = seedSchedules(NOW).find((s) => s.id === 'sch_slack')!;
    const d = draftFromSchedule(slack, NOW);
    expect(d.actionKind).toBe('keep');
    expect(validateDraft(d, NOW)).toEqual({});
    expect(createBody({ ...d, prompt: 'ignored' }).action).toEqual(slack.action);
  });

  it('validates', () => {
    expect(validateDraft(draft({ name: ' ' }), NOW).name).toBeTruthy();
    expect(validateDraft(draft({ prompt: '' }), NOW).prompt).toBeTruthy();
    expect(validateDraft(draft({ kind: 'times', runTimes: [] }), NOW).runTimes).toBeTruthy();
    expect(validateDraft(draft({ kind: 'times', runTimes: ['25:00'] }), NOW).runTimes).toBeTruthy();
    expect(validateDraft(draft({ kind: 'times', days: [] }), NOW).days).toBeTruthy();
    expect(validateDraft(draft({ kind: 'interval', everyValue: 0 }), NOW).every).toBeTruthy();
    expect(validateDraft(draft({ kind: 'interval', everyValue: 1.5 }), NOW).every).toBeTruthy();
    expect(
      validateDraft(draft({ kind: 'interval', windowOn: true, windowStart: '08:00', windowEnd: '08:00' }), NOW).window,
    ).toBeTruthy();
    expect(validateDraft(draft({ kind: 'once', onceAt: toLocalInput(NOW - 60_000) }), NOW).onceAt).toBeTruthy();
    expect(validateDraft(draft({ kind: 'once', onceAt: toLocalInput(NOW + 3_600_000) }), NOW)).toEqual({});
    expect(validateDraft(draft({ kind: 'cron', cron: 'every day' }), NOW).cron).toBeTruthy();
    expect(validateDraft(draft({ kind: 'cron', cron: '0 9 * * 1-5' }), NOW)).toEqual({});
  });

  it('cron shape and local datetime inputs', () => {
    expect(looksLikeCron('*/5 * * * *')).toBe(true);
    expect(looksLikeCron('0 0 9 ? * MON-FRI')).toBe(true);
    expect(looksLikeCron('0 9 * *')).toBe(false);
    const ts = new Date(2026, 2, 13, 9, 5).getTime();
    expect(toLocalInput(ts)).toBe('2026-03-13T09:05');
    expect(fromLocalInput('2026-03-13T09:05')).toBe(ts);
    expect(fromLocalInput('tomorrow')).toBeNull();
  });

  it('reads and writes a one-off’s date and time in the box’s zone', () => {
    const at = Date.UTC(2026, 11, 9, 5, 30); // 00:30 in New York
    expect(toLocalInput(at, 'America/New_York')).toBe('2026-12-09T00:30');
    expect(fromLocalInput('2026-12-09T00:30', 'America/New_York')).toBe(at);
    // Across the March DST change (EDT, UTC-4) and in a zone east of UTC.
    expect(fromLocalInput('2026-03-13T09:05', 'America/New_York')).toBe(Date.UTC(2026, 2, 13, 13, 5));
    expect(fromLocalInput('2026-12-09T13:30', 'Asia/Manila')).toBe(at);
    const once: Schedule = {
      ...seedSchedules(NOW)[0]!,
      spec: { kind: 'once', at },
    };
    const d = draftFromSchedule(once, NOW, 'America/New_York');
    expect(d.onceAt).toBe('2026-12-09T00:30');
    expect(specFromDraft(d)).toEqual({ kind: 'once', at });
  });
});

describe('list filtering and sorting', () => {
  const list: Schedule[] = seedSchedules(NOW);

  it('filters by owner, state and text', () => {
    expect(filterSchedules(list, { q: '', owner: 'app', state: 'all' }).map((s) => s.id)).toEqual(['sch_slack']);
    expect(filterSchedules(list, { q: '', owner: 'all', state: 'paused' }).map((s) => s.id)).toEqual(['sch_review']);
    expect(filterSchedules(list, { q: 'INBOX', owner: 'all', state: 'enabled' }).map((s) => s.id)).toEqual([
      'sch_inbox',
    ]);
    expect(filterSchedules(list, { q: 'com.slack', owner: 'all', state: 'all' }).map((s) => s.id)).toEqual([
      'sch_slack',
    ]);
  });

  it('sorts by next run (paused last), name and last run', () => {
    expect(sortSchedules(list, 'next').map((s) => s.id)).toEqual(['sch_slack', 'sch_map', 'sch_inbox', 'sch_review']);
    expect(sortSchedules(list, 'name').map((s) => s.name)).toEqual([
      'Map rebuild',
      'Morning inbox sweep',
      'Slack sync',
      'Weekly review',
    ]);
    expect(sortSchedules(list, 'last')[0]!.id).toBe('sch_slack');
    expect(sortSchedules(list, 'last').at(-1)!.id).toBe('sch_review');
  });
});
