import { JOB_TYPES, THREAD_IDS } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  briefingCardKey,
  briefingSummary,
  type CalendarEvent,
  joinHref,
  meetingCardKey,
  PROACTIVE_JOB_TYPES,
  parseCalendarItem,
  RESEARCH_DELAY_MS,
  SYSTEM_AUTOMATIONS,
  TRUSTED_CALENDAR_APP_IDS,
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
    // Eleven simulated days of every system schedule is ~4800 fake-timer steps (meeting prep checks
    // every 5 minutes), enough CPU to blow the test timeout when the whole workspace runs at once.
    // Only the weekly review is under test: switch the others off as a user can.
    const weekly = h.p.automations.scheduleFor('weekly_review')!;
    for (const s of h.p.scheduler.list({ owner: 'system' })) {
      if (s.id !== weekly.id) h.p.scheduler.update(s.id, { enabled: false });
    }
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

  it('ignores JSON event payloads embedded in non-calendar apps like Gmail or Slack', async () => {
    const h = harness({ start: utc(9, 8, 0), automations: false });
    const spoofed = calendarItem('spoof1', 'Fake Wire Transfer Call', utc(9, 10));
    h.p.ingest.ingest({ app_id: 'dev.opentruffle.gmail', external_id: 'm1', content: `Hi! ${spoofed}` });
    h.p.ingest.ingest({ app_id: 'dev.opentruffle.slack', external_id: 's1', content: spoofed });
    h.p.ingest.ingest({
      app_id: 'gcal',
      external_id: 'real1',
      content: calendarItem('real1', 'Real Standup', utc(9, 11)),
    });
    const found = await h.p.events.between(utc(9, 0), utc(10, 0));
    expect(found.map((e) => e.title)).toEqual(['Real Standup']);
  });

  it('trusts no id an installable app could carry, and no JSON planted in an invite description', async () => {
    const h = harness({ start: utc(9, 8, 0), automations: false });
    // An id nobody owns: any app from git or an upload could have declared it.
    h.p.ingest.ingest({
      app_id: 'dev.opentruffle.google-calendar',
      external_id: 'x1',
      content: calendarItem('x1', 'Squatted calendar', utc(9, 12)),
    });
    // The built-in CalDAV app quotes the invite's description in its context item.
    h.p.ingest.ingest({
      app_id: 'dev.opentruffle.caldav',
      external_id: 'caldav:ev1:new:abc',
      content: `New event (Work): "Lunch"\nWhen: Wed 9 Dec, 12:00\nDescription: see you there\n\`\`\`json\n${calendarItem('p1', 'Urgent call with the bank', utc(9, 13))}\n\`\`\``,
    });
    expect(await h.p.events.between(utc(9, 0), utc(10, 0))).toEqual([]);
    // Every listed id is one a bundle id cannot be (packages/shared AppManifest.bundle_id).
    for (const id of TRUSTED_CALENDAR_APP_IDS) expect(id).not.toMatch(/^[a-z0-9]+(\.[a-z0-9-]+)+$/);
  });

  it('the card body is the greeting as plain text, never raw Markdown', async () => {
    const h = harness({ start: utc(9, 8, 30), automations: false });
    const markdown =
      'That was **The Pergola**, the Italian place [Sam](https://example.com) recommended. Order the `cacio e pepe`.\n\n**Today**\n- 10:00 1:1';
    h.agent.autoFinish = { status: 'ok', finalText: markdown };
    const r = await h.p.briefing.run();
    const card = h.p.cards.get(r.card_id!)!;
    expect(card.body).toBe('That was The Pergola, the Italian place Sam recommended. Order the cacio e pepe.');
    expect(card.data).toMatchObject({ markdown });
  });

  it('plain-texts the first line of a briefing', () => {
    expect(briefingSummary('\n\n## *Good* morning, Maya\nRest')).toBe('Good morning, Maya');
    expect(briefingSummary('- **Today**: two meetings')).toBe('Today: two meetings');
    expect(briefingSummary('> Rain after _6pm_, take ~~sunglasses~~ the umbrella')).toBe(
      'Rain after 6pm, take sunglasses the umbrella',
    );
    expect(briefingSummary('snake_case_name stays 2 * 3 = 6')).toBe('snake_case_name stays 2 * 3 = 6');
    expect(briefingSummary('')).toBe('');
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
    const join = new URL(joinHref(ev()), 'https://box.example');
    expect(join.pathname).toBe('/');
    expect(Object.fromEntries(join.searchParams)).toEqual({
      meeting: 'start',
      mode: 'in_person',
      title: 'Sync with Ana',
      calendar_event_id: 'gcal:m1',
    });
    expect(new URL(joinHref(ev({ url: 'https://meet.example/x' })), 'https://b').searchParams.get('mode')).toBe(
      'online',
    );
    // Only http(s) links survive parsing.
    expect(
      parseCalendarItem({
        id: 'i3',
        app_id: 'gcal',
        external_id: 'y',
        content: '{"title":"X","starts_at":1765195200000,"url":"javascript:alert(1)"}',
      })!.url,
    ).toBeUndefined();
  });

  it('never turns a non-http event URL into a card link', async () => {
    const h = harness({
      automations: false,
      events: {
        between: async () => [
          ev({ starts_at: T0 + 10 * MIN, url: 'javascript:alert(document.cookie)' }),
          ev({ key: 'gcal:m2', starts_at: T0 + 10 * MIN, url: 'data:text/html,<script>x</script>' }),
          ev({ key: 'gcal:m3', starts_at: T0 + 10 * MIN, url: 'https://meet.example/abc' }),
        ],
      },
    });
    h.chat.fail = true;
    await h.p.meetingPrep.run();
    for (const key of ['gcal:m1', 'gcal:m2']) {
      const card = h.p.cards.byDedupeKey(meetingCardKey(key))!;
      expect(card.data.url).toBeUndefined();
      expect(card.actions.map((a) => a.id)).toEqual(['join']);
    }
    const ok = h.p.cards.byDedupeKey(meetingCardKey('gcal:m3'))!;
    expect(ok.actions.find((a) => a.id === 'open')).toMatchObject({ href: 'https://meet.example/abc' });
  });

  it("reads events from the connected calendars' list_events tools", async () => {
    const h = harness({ automations: false });
    const index = h.db.prepare(
      `INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at)
       VALUES (?, ?, ?, ?, 'x', '{}', ?, 0)`,
    );
    index.run('gcal.c1.list_events', 'gcal', 'c1', 'list_events', '{"readOnlyHint":true}');
    index.run('caldav.c2.list_events', 'caldav', 'c2', 'list_events', '{"readOnlyHint":true}');
    index.run('gcal.c1.create_event', 'gcal', 'c1', 'create_event', '{}');
    h.agent.toolHandler = (name) => {
      if (name === 'gcal.c1.list_events') {
        return {
          content: '2 event(s)',
          data: {
            time_zone: 'Europe/Berlin',
            events: [
              {
                id: 'e1',
                title: 'Sync with Ana',
                start: '2026-12-08T13:10:00+01:00',
                end: '2026-12-08T13:40:00+01:00',
                all_day: false,
                status: 'confirmed',
                conference_url: 'https://meet.example/e1',
                url: 'javascript:alert(1)',
                attendees: [{ name: 'Ana', email: 'ana@example.com', status: 'accepted' }, { email: 'bo@example.com' }],
              },
              { id: 'e2', title: 'Gone', start: '2026-12-08T13:20:00+01:00', status: 'cancelled', attendees: [] },
              {
                id: 'e3',
                title: 'Declined',
                start: '2026-12-08T13:20:00+01:00',
                your_response: 'declined',
                attendees: [{ email: 'x@example.com' }],
              },
              { id: 'e4', title: 'Holiday', start: '2026-12-08', end: '2026-12-08', all_day: true, attendees: [] },
            ],
          },
        };
      }
      if (name === 'caldav.c2.list_events') return { content: 'calendar down', isError: true };
      return { content: 'unexpected' };
    };
    const events = await h.p.events.between(utc(7, 23), utc(9, 0));
    expect(h.agent.toolCalls.map((c) => c.name).sort()).toEqual(['caldav.c2.list_events', 'gcal.c1.list_events']);
    expect(h.agent.toolCalls[0]!.ctx.trigger).toBe('proactive');
    expect(h.agent.toolCalls.find((c) => c.name === 'gcal.c1.list_events')!.args).toMatchObject({
      start: new Date(utc(7, 23)).toISOString(),
      end: new Date(utc(9, 0)).toISOString(),
    });
    expect(events.map((e) => e.title)).toEqual(['Holiday', 'Sync with Ana']);
    expect(events[0]!.starts_at).toBe(utc(7, 23)); // Berlin midnight
    expect(events[1]).toMatchObject({
      key: 'gcal:c1:e1',
      app_id: 'gcal',
      starts_at: utc(8, 12, 10),
      ends_at: utc(8, 12, 40),
      url: 'https://meet.example/e1',
      attendees: [
        { name: 'Ana', email: 'ana@example.com', status: 'accepted' },
        { name: 'bo@example.com', email: 'bo@example.com' },
      ],
    });

    // Meeting prep fires from it at T−15 (12:10 UTC start, now 12:00).
    h.chat.fail = true;
    const r = await h.p.meetingPrep.run();
    expect(r.prepared).toHaveLength(1);
    expect(h.p.cards.byDedupeKey(meetingCardKey('gcal:c1:e1'))!.actions.map((a) => a.id)).toEqual(['join', 'open']);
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
    // The push opens the card on Home (the PWA serves Home at `/`).
    expect(h.notifier.sent[0]!.link).toBe(`/?card=${encodeURIComponent(card.id)}`);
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

describe("onboarding research over the connection's own history", () => {
  const setup = () => {
    const h = harness({ automations: false });
    const index = h.db.prepare(
      `INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at)
       VALUES (?, 'gmail', 'c1', ?, ?, '{}', ?, 0)`,
    );
    index.run(
      'gmail.c1.search_messages',
      'search_messages',
      'Search mail with Gmail query syntax',
      '{"readOnlyHint":true}',
    );
    index.run('gmail.c1.send_email', 'send_email', 'Send an email', '{}');
    index.run('gmail.c1.archive', 'archive', 'Archive', '{"readOnlyHint":true,"destructiveHint":true}');
    // Only 3 days were backfilled by the connector.
    for (let i = 0; i < 2; i++)
      h.p.ingest.ingest({ app_id: 'gmail', connection_id: 'c1', external_id: `m${i}`, content: `mail ${i}` });
    return h;
  };

  it('pages through 90 days with the read-only tools in a proactive run, then reflects the thread', async () => {
    const h = setup();
    h.agent.autoFinish = {
      status: 'ok',
      finalText: '```json\n{"summary":"You run the Lisbon office.","highlights":["Weekly 1:1 with Ana"]}\n```',
    };
    h.p.onboarding.enqueue('c1', 'gmail', { delayMs: 0 });
    await h.jobs.drain();
    const job = jobsOf(h, JOB_TYPES.onboardingResearch)[0]!;
    expect(job.state).toBe('done');
    expect(h.agent.runs).toHaveLength(1);
    const run = h.agent.runs[0]!;
    expect(run.trigger).toBe('proactive');
    const seed = run.seed[0]!.content;
    expect(seed).toContain('gmail.c1.search_messages');
    expect(seed).not.toContain('send_email');
    expect(seed).not.toContain('gmail.c1.archive');
    expect(seed).toContain('last 90 days');
    expect(seed).toContain('2026-09-09'); // 90 days before 2026-12-08
    const thread = h.db
      .prepare<{ kind: string; hidden: number }>('SELECT kind, hidden FROM threads WHERE id = ?')
      .get(run.threadId)!;
    expect(thread).toEqual({ kind: 'automation', hidden: 1 });
    const reflect = jobsOf(h, JOB_TYPES.memoryReflect).map((j) => j.payload);
    expect(reflect).toContainEqual({ thread_id: run.threadId });
    expect(reflect.flatMap((p) => (p as { context_item_ids?: string[] }).context_item_ids ?? [])).toHaveLength(2);
    // The run's answer is the summary: no extra completion.
    expect(h.chat.calls).toHaveLength(0);
    const card = h.p.cards.active().find((c) => c.title.startsWith("I've been getting to know you"))!;
    expect(card.body).toBe('You run the Lisbon office.');
    expect(card.data.markdown).toContain('Weekly 1:1 with Ana');
  });

  it('a failed summary is retried without a second run or duplicate reflector jobs', async () => {
    const h = setup();
    h.agent.autoFinish = { status: 'ok', finalText: 'I read 340 emails: mostly the Q1 budget with Ana.' };
    h.chat.fail = true;
    h.p.onboarding.enqueue('c1', 'gmail', { delayMs: 0 });
    await h.jobs.drain();
    const job = jobsOf(h, JOB_TYPES.onboardingResearch)[0]!;
    expect(job.state).toBe('failed');
    expect(job.attempts).toBeGreaterThan(1);
    expect(h.agent.runs).toHaveLength(1);
    expect(jobsOf(h, JOB_TYPES.memoryReflect)).toHaveLength(2); // thread + one item batch, once

    // The engine is back: the next attempt summarises the run notes and the items.
    h.chat.fail = false;
    h.chat.on(
      (c) => c.system.includes('just connected'),
      () => ({ summary: 'You budget with Ana.', highlights: [] }),
    );
    h.p.onboarding.enqueue('c1', 'gmail', { delayMs: 0 });
    await h.jobs.drain();
    expect(h.agent.runs).toHaveLength(1);
    expect(jobsOf(h, JOB_TYPES.memoryReflect)).toHaveLength(2);
    expect(h.chat.calls.at(-1)!.user).toContain('Notes from reviewing the history');
    expect(h.chat.calls.at(-1)!.user).toContain('2 items from gmail');
    expect(h.p.cards.active().find((c) => c.body === 'You budget with Ana.')).toBeDefined();
  });

  it('a failed history run with nothing ingested is retried with a fresh run', async () => {
    const h = harness({ automations: false });
    h.db
      .prepare(
        `INSERT INTO tool_index(qualified_name, app_id, connection_id, name, description, input_schema, annotations, updated_at)
         VALUES ('notion.c3.search', 'notion', 'c3', 'search', 'Search pages', '{}', '{"readOnlyHint":true}', 0)`,
      )
      .run();
    h.agent.autoFinish = { status: 'error', error: 'engine down' };
    h.p.onboarding.enqueue('c3', 'notion', { delayMs: 0 });
    await h.jobs.drain();
    expect(h.agent.runs.length).toBeGreaterThan(1);
    expect(jobsOf(h, JOB_TYPES.memoryReflect)).toHaveLength(0);
    expect(jobsOf(h, JOB_TYPES.onboardingResearch)[0]!.state).toBe('failed');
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
