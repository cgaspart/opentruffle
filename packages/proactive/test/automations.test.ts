import { JOB_TYPES, THREAD_IDS } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  briefingCardKey,
  type CalendarEvent,
  joinHref,
  meetingCardKey,
  PROACTIVE_JOB_TYPES,
  parseCalendarItem,
  RESEARCH_DELAY_MS,
  SYSTEM_AUTOMATIONS,
} from '../src/index.js';
import { DAY, HOUR, harness, jobsOf, MIN, settle, T0 } from './helpers.js';

const utc = (d: number, h: number, m = 0) => Date.UTC(2026, 11, d, h, m);

describe('system automations', () => {
  it('creates every system schedule once, owned by the system', () => {
    const h = harness();
    const system = h.p.scheduler.list({ owner: 'system' });
    expect(system.map((s) => s.name).sort()).toEqual(SYSTEM_AUTOMATIONS.map((d) => d.name).sort());
    h.p.automations.ensure();
    expect(h.p.scheduler.list({ owner: 'system' })).toHaveLength(system.length);
    expect(h.p.automations.scheduleFor('weekly_review')).toMatchObject({
      spec: { kind: 'times', run_times: ['02:00'], allowed_days: ['sun'] },
      action: { type: 'job', job: JOB_TYPES.memoryWeeklyReview },
    });
  });

  it('enqueues memory.weekly_review on Sunday 02:00 in the user timezone', async () => {
    const h = harness({ startScheduler: true, settings: { timezone: 'Europe/Berlin' } });
    // Tue 12:00 UTC → Sun 13 02:00 Berlin = Sat 13 01:00 UTC.
    await h.clock.advanceAsync(utc(13, 0, 59) - T0);
    expect(jobsOf(h, JOB_TYPES.memoryWeeklyReview)).toHaveLength(0);
    await h.clock.advanceAsync(MIN);
    const jobs = jobsOf(h, JOB_TYPES.memoryWeeklyReview);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.created_at).toBe(utc(13, 1));
    expect(h.p.automations.scheduleFor('weekly_review')!.next_run_at).toBe(utc(20, 1));
    // Nothing else during the week.
    await h.clock.advanceAsync(6 * DAY);
    expect(jobsOf(h, JOB_TYPES.memoryWeeklyReview)).toHaveLength(1);
  });

  it('other system jobs fire on their cadence', async () => {
    const h = harness({ startScheduler: true });
    h.agent.autoFinish = { status: 'ok', finalText: 'Morning!' };
    await h.clock.advanceAsync(DAY);
    expect(jobsOf(h, JOB_TYPES.backup)).toHaveLength(1);
    expect(jobsOf(h, JOB_TYPES.appUpdateCheck)).toHaveLength(1);
    const maps = jobsOf(h, JOB_TYPES.mapRebuild).map((j) => j.payload);
    expect(maps).toContainEqual({ full: true });
    expect(maps).toContainEqual({ full: false });
    // Registered proactive jobs ran (curation, meeting prep) without piling up.
    await h.jobs.drain();
    expect(h.jobs.list({ type: JOB_TYPES.cardCuration, state: 'queued' })).toHaveLength(0);
    expect(h.p.cards.byDedupeKey(briefingCardKey('2026-12-09'))?.state).toBe('active');
  });

  it('adopts an existing system schedule for the same job (apps update check)', () => {
    const base = harness({ automations: false });
    const existing = base.p.scheduler.create({
      name: 'App updates',
      spec: { kind: 'times', run_times: ['04:45'] },
      action: { type: 'job', job: JOB_TYPES.appUpdateCheck },
      owner: 'system',
    });
    base.p.automations.ensure();
    const all = base.p.scheduler
      .list({ owner: 'system' })
      .filter((s) => s.action.type === 'job' && s.action.job === JOB_TYPES.appUpdateCheck);
    expect(all.map((s) => s.id)).toEqual([existing.id]);
  });

  it('follows briefing and map settings; the user can disable but not delete', () => {
    const h = harness({ startScheduler: true });
    const b = h.p.automations.scheduleFor('briefing')!;
    expect(b).toMatchObject({ enabled: true, spec: { run_times: ['08:30'] }, next_run_at: utc(9, 8, 30) });
    h.settings.set('briefing', { enabled: true, time: '07:15' });
    expect(h.p.scheduler.get(b.id)).toMatchObject({ spec: { run_times: ['07:15'] }, next_run_at: utc(9, 7, 15) });
    h.settings.set('briefing', { enabled: false, time: '07:15' });
    expect(h.p.scheduler.get(b.id)).toMatchObject({ enabled: false, next_run_at: null });
    h.settings.set('map_rebuild_every', '2h');
    expect(h.p.automations.scheduleFor('map_rebuild')!.spec).toEqual({ kind: 'interval', every: '2h' });

    const backup = h.p.automations.scheduleFor('backup')!;
    expect(() => h.p.scheduler.removeUser(backup.id)).toThrow(/cannot be deleted/);
    h.p.scheduler.update(backup.id, { enabled: false });
    h.p.automations.ensure();
    expect(h.p.scheduler.get(backup.id)!.enabled).toBe(false);
  });
});

describe('morning briefing', () => {
  const calendarItem = (id: string, title: string, start: number, attendees: string[] = []) =>
    JSON.stringify({
      event: { id, title, starts_at: new Date(start).toISOString(), ends_at: start + 30 * MIN, attendees },
    });

  it('runs in a hidden automation thread and posts a text card for the day', async () => {
    const h = harness({ start: utc(9, 8, 0), startScheduler: true });
    h.agent.autoFinish = { status: 'ok', finalText: '# Good morning\nYou have one meeting.' };
    h.p.ingest.ingest({ app_id: 'gcal', external_id: 'e1', content: calendarItem('e1', 'Design review', utc(9, 15)) });
    await h.clock.advanceAsync(30 * MIN);
    expect(jobsOf(h, PROACTIVE_JOB_TYPES.briefing)).toHaveLength(1);
    await h.jobs.drain();

    const run = h.agent.runs.find((r) => r.seed[0]?.data?.purpose === 'briefing')!;
    expect(run.trigger).toBe('schedule');
    expect(h.agent.findThread({ kind: 'automation' })).toMatchObject({
      id: run.threadId,
      title: 'Morning briefing',
      hidden: true,
    });
    expect(run.seed[0]!.content).toContain('15:00–15:30 Design review');
    const card = h.p.cards.byDedupeKey(briefingCardKey('2026-12-09'))!;
    expect(card).toMatchObject({
      kind: 'text',
      state: 'active',
      body: 'Good morning',
      data: { markdown: '# Good morning\nYou have one meeting.' },
      expires_at: utc(10, 0),
    });
    // Once a day.
    expect(await h.p.briefing.run()).toMatchObject({ skipped: 'already briefed today' });
  });

  it('a failed run is retried; it is dropped after 14:00', async () => {
    const h = harness({ start: utc(9, 8, 30), automations: false });
    h.agent.autoFinish = { status: 'error', error: 'engine down' };
    await expect(h.p.briefing.run()).rejects.toThrow(/engine down/);
    expect(await harness({ settings: { briefing: { enabled: false, time: '08:30' } } }).p.briefing.run()).toEqual({
      skipped: 'disabled',
    });
    h.clock.set(utc(9, 14, 30));
    h.jobs.enqueue(PROACTIVE_JOB_TYPES.briefing, {}, { maxAttempts: 5 });
    await h.jobs.drain();
    expect(h.jobs.list({ type: PROACTIVE_JOB_TYPES.briefing })[0]!.state).toBe('failed');
  });
});

describe('meeting prep', () => {
  const ev = (o: Partial<CalendarEvent> = {}): CalendarEvent => ({
    key: 'gcal:m1',
    app_id: 'gcal',
    title: 'Sync with Ana',
    starts_at: T0 + 20 * MIN,
    ends_at: T0 + 50 * MIN,
    attendees: [{ name: 'Ana', email: 'ana@example.com' }],
    ...o,
  });

  it('parses calendar items', () => {
    expect(
      parseCalendarItem({
        id: 'i1',
        app_id: 'gcal',
        external_id: 'x',
        content: 'New event:\n```json\n{"summary":"Lunch","start":"2026-12-08T13:00:00Z","attendees":["Bo"]}\n```',
      }),
    ).toMatchObject({ key: 'gcal:x', title: 'Lunch', starts_at: utc(8, 13), attendees: [{ name: 'Bo' }] });
    expect(
      parseCalendarItem({
        id: 'i2',
        app_id: 'gcal',
        external_id: null,
        content: '{"title":"X","starts_at":1,"status":"cancelled"}',
      }),
    ).toBeNull();
    expect(joinHref(ev())).toContain('/meetings/new?calendar_event_id=gcal%3Am1');
  });

  it('posts an event card with a Join button at T−15, once per start time', async () => {
    const list: CalendarEvent[] = [ev(), ev({ key: 'gcal:solo', title: 'Focus', attendees: [] })];
    const h = harness({
      automations: false,
      events: { between: async (f, t) => list.filter((e) => e.starts_at >= f && e.starts_at < t) },
    });
    h.retriever.hits = [{ owner: { type: 'node', id: '1' }, text: 'Ana asked about the Q1 budget', score: 1 } as never];
    h.chat.on(
      (c) => c.system.includes('prepare the user for a meeting'),
      () => ({ brief: 'Ana owns the budget.', talking_points: ['Q1 budget'] }),
    );
    expect((await h.p.meetingPrep.run()).prepared).toHaveLength(0); // T−20: not yet
    h.clock.advance(5 * MIN);
    const r = await h.p.meetingPrep.run();
    expect(r.prepared).toHaveLength(1);
    const card = h.p.cards.byDedupeKey(meetingCardKey('gcal:m1'))!;
    expect(card).toMatchObject({ kind: 'event', priority: 85, expires_at: T0 + 50 * MIN });
    expect(card.body).toContain('Ana owns the budget.');
    expect(card.body).toContain('- Q1 budget');
    expect(card.actions[0]).toMatchObject({ type: 'navigate', label: 'Join to take notes' });
    expect(h.retriever.searches[0]).toContain('Sync with Ana with Ana');
    await settle();
    expect(h.notifier.sent).toHaveLength(1);
    expect((await h.p.meetingPrep.run()).prepared).toHaveLength(0);
    // Rescheduled → prepared again.
    list[0] = ev({ starts_at: T0 + 15 * MIN });
    expect((await h.p.meetingPrep.run()).prepared).toHaveLength(1);
  });

  it('falls back to related notes when the model fails', async () => {
    const h = harness({ automations: false, events: { between: async () => [ev({ starts_at: T0 + 10 * MIN })] } });
    h.chat.fail = true;
    h.retriever.hits = [{ owner: { type: 'node', id: '1' }, text: 'Last call notes', score: 1 } as never];
    await h.p.meetingPrep.run();
    expect(h.p.cards.byDedupeKey(meetingCardKey('gcal:m1'))!.body).toContain('Last call notes');
  });
});

describe('onboarding research', () => {
  it('waits for items, then reflects them and posts a getting-to-know-you card', async () => {
    const h = harness({ automations: false });
    h.chat.on(
      (c) => c.system.includes('just connected'),
      (c) => ({ summary: `You use ${/connected (\w+)/.exec(c.system)?.[1]} a lot.`, highlights: ['Works with Ana'] }),
    );
    h.bus.emit('app.installed', { app_id: 'gmail', version: '1.0.0', connection_id: 'c1' });
    await settle();
    expect(jobsOf(h, JOB_TYPES.onboardingResearch)[0]!.run_at).toBe(T0 + RESEARCH_DELAY_MS);
    h.clock.advance(RESEARCH_DELAY_MS);
    await h.jobs.drain(); // nothing ingested yet → retry later
    expect(jobsOf(h, JOB_TYPES.onboardingResearch)[0]!.state).toBe('queued');

    for (let i = 0; i < 3; i++)
      h.p.ingest.ingest({ app_id: 'gmail', connection_id: 'c1', external_id: `m${i}`, content: `mail ${i}` });
    h.clock.advance(RESEARCH_DELAY_MS);
    await h.jobs.drain();
    expect(jobsOf(h, JOB_TYPES.onboardingResearch)[0]!.state).toBe('done');
    const reflect = jobsOf(h, JOB_TYPES.memoryReflect).map((j) => j.payload as { context_item_ids: string[] });
    expect(reflect.flatMap((p) => p.context_item_ids)).toHaveLength(3);
    const card = h.p.cards.active().find((c) => c.title.startsWith("I've been getting to know you"))!;
    expect(card.title).toBe("I've been getting to know you from gmail");

    // A second app within the week joins the same card.
    h.p.ingest.ingest({ app_id: 'slack', connection_id: 'c2', content: 'hi' });
    h.p.onboarding.enqueue('c2', 'slack', { delayMs: 0 });
    await h.jobs.drain();
    const again = h.p.cards.get(card.id)!;
    expect(again.title).toBe("I've been getting to know you from gmail and slack");
    // Already researched connections are not redone.
    h.bus.emit('app.installed', { app_id: 'gmail', version: '1.0.1', connection_id: 'c1' });
    await settle();
    expect(h.jobs.list({ type: JOB_TYPES.onboardingResearch, state: 'queued' })).toHaveLength(0);
  });
});

describe('bulletin and curation', () => {
  it('a proactive.run job starts one Bulletin run with the active cards', async () => {
    const h = harness({ automations: false });
    h.agent.autoFinish = { status: 'ok', finalText: 'done' };
    h.p.cards.upsert({ kind: 'text', title: 'Pinned', data: {}, dedupe_key: 'pin' });
    h.jobs.enqueue(JOB_TYPES.proactiveRun, { reason: 'triage' }, { dedupeKey: JOB_TYPES.proactiveRun });
    h.jobs.enqueue(JOB_TYPES.proactiveRun, { reason: 'triage' }, { dedupeKey: JOB_TYPES.proactiveRun });
    await h.jobs.drain();
    expect(h.agent.runs).toHaveLength(1);
    expect(h.agent.runs[0]).toMatchObject({ threadId: THREAD_IDS.bulletin, trigger: 'proactive' });
    expect(h.agent.runs[0]!.seed[0]).toMatchObject({ data: { purpose: 'proactive_check' } });
    expect(h.agent.runs[0]!.seed[0]!.content).toContain('dedupe_key pin');
  });

  it('a run that lost its slot is retried', async () => {
    const h = harness({ automations: false });
    h.agent.autoFinish = { status: 'fence_lost' };
    await expect(h.p.bulletin.run()).rejects.toThrow(/slot/);
  });

  it('curation expires, rescores and reports engagement to memory at most daily', () => {
    const h = harness({ automations: false });
    for (let i = 0; i < 4; i++) {
      const c = h.p.cards.upsert({ kind: 'text', title: `t${i}`, data: {}, dedupe_key: `t${i}`, app_id: 'news' });
      if (i < 3) h.p.cards.dismiss(c.id);
    }
    h.p.cards.upsert({ kind: 'text', title: 'soon', data: {}, dedupe_key: 'soon', expires_at: T0 + HOUR });
    h.clock.advance(2 * HOUR);
    const r = h.p.curation.run();
    expect(r).toMatchObject({ expired: 1, observation: true });
    const node = h.agent.appended.find((a) => a.threadId === THREAD_IDS.system)!;
    expect(node.node.content).toContain('text cards from news: 4 shown');
    expect(jobsOf(h, JOB_TYPES.memoryReflect).map((j) => j.payload)).toEqual([
      { thread_id: THREAD_IDS.system, since_node: node.id },
    ]);
    const c = h.p.cards.byDedupeKey('t3')!;
    h.p.cards.dismiss(c.id);
    expect(h.p.curation.run().observation).toBe(false); // changed, but within a day
    h.clock.advance(DAY);
    expect(h.p.curation.run().observation).toBe(true);
  });
});
