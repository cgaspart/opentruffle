import { afterEach, describe, expect, it } from 'vitest';
import { createGoogleCalendarApp, GCAL_APP_ID } from '../../src/google/index.js';
import { call, fakeConn, memorySink, mockHttp } from '../mail-helpers.js';

const ORIGIN = 'https://www.googleapis.com';
const BASE = '/calendar/v3';
const JSON_HDR = { headers: { 'content-type': 'application/json' } };
const NOW = Date.UTC(2026, 11, 8, 9); // Tue 8 Dec 2026, 10:00 Berlin
const starts = (prefix: string) => (p: string) => p === prefix || p.startsWith(`${prefix}?`);

const CALENDARS = {
  items: [
    {
      id: 'me@example.com',
      summary: 'me@example.com',
      primary: true,
      timeZone: 'Europe/Berlin',
      accessRole: 'owner',
      selected: true,
    },
    { id: 'family@group', summary: 'Family', timeZone: 'Europe/Berlin', accessRole: 'writer', selected: true },
    { id: 'hidden@group', summary: 'Old', accessRole: 'reader', hidden: true },
  ],
};

function gevent(id: string, o: Record<string, unknown> = {}) {
  return {
    id,
    status: 'confirmed',
    htmlLink: `https://calendar.google.com/event?eid=${id}`,
    updated: '2026-12-07T08:00:00.000Z',
    summary: `Event ${id}`,
    start: { dateTime: '2026-12-09T10:00:00+01:00', timeZone: 'Europe/Berlin' },
    end: { dateTime: '2026-12-09T11:00:00+01:00', timeZone: 'Europe/Berlin' },
    ...o,
  };
}

let mocks: ReturnType<typeof mockHttp>[] = [];
afterEach(async () => {
  for (const m of mocks) await m.agent.close();
  mocks = [];
});

function setup(cursor?: string, o: { maxPerCycle?: number } = {}) {
  const http = mockHttp();
  mocks.push(http);
  const conn = fakeConn({
    appId: GCAL_APP_ID,
    secrets: { access_token: 'tok' },
    fetch: http.fetch,
    ...(cursor ? { cursor } : {}),
  });
  let now = NOW;
  const app = createGoogleCalendarApp({ retryBaseMs: 1, now: () => now, timeZone: () => 'UTC', ...o });
  const pool = http.agent.get(ORIGIN);
  pool
    .intercept({ path: starts(`${BASE}/users/me/calendarList`), method: 'GET' })
    .reply(200, JSON.stringify(CALENDARS), JSON_HDR)
    .persist();
  return {
    http,
    conn,
    app,
    pool,
    tools: app.foreground!(conn),
    setNow: (n: number) => {
      now = n;
    },
  };
}

describe('Google Calendar tools', () => {
  it('lists events across visible calendars in the calendar time zone', async () => {
    const { pool, tools } = setup();
    const seen: string[] = [];
    pool.intercept({ path: starts(`${BASE}/calendars/me%40example.com/events`), method: 'GET' }).reply((opts) => {
      seen.push(opts.path);
      return {
        statusCode: 200,
        data: JSON.stringify({
          items: [
            gevent('a', {
              location: 'Room 1',
              attendees: [
                { email: 'me@example.com', self: true, responseStatus: 'needsAction' },
                { email: 'bob@example.com', displayName: 'Bob', responseStatus: 'accepted' },
                { email: 'room@resource.calendar.google.com', displayName: 'Big Room', resource: true },
              ],
              hangoutLink: 'https://meet.google.com/abc-defg-hij',
            }),
          ],
        }),
        responseOptions: JSON_HDR,
      };
    });
    pool.intercept({ path: starts(`${BASE}/calendars/family%40group/events`), method: 'GET' }).reply(
      200,
      JSON.stringify({
        items: [gevent('b', { summary: 'Birthday', start: { date: '2026-12-10' }, end: { date: '2026-12-11' } })],
      }),
      JSON_HDR,
    );
    const r = await call(tools, 'list_events', { start: '2026-12-08', end: '2026-12-12' });
    expect(r.isError).toBeFalsy();
    const q = new URL(`https://x${seen[0]}`).searchParams;
    expect(q.get('singleEvents')).toBe('true');
    expect(q.get('timeMin')).toBe('2026-12-07T23:00:00.000Z'); // midnight Berlin
    expect(r.content).toContain('"Event a"');
    expect(r.content).toContain('Where: Room 1; Big Room');
    expect(r.content).toContain('Video call: https://meet.google.com/abc-defg-hij');
    expect(r.content).toContain('Bob <bob@example.com> (accepted)');
    expect(r.content).toContain('Your response: no response');
    expect(r.content).toContain('Thu 10 Dec 2026 (all day)');
    const data = r.data as { events: { id: string; start: string; all_day: boolean }[] };
    expect(data.events.map((e) => [e.id, e.start, e.all_day])).toEqual([
      ['a', '2026-12-09T10:00:00+01:00', false],
      ['b', '2026-12-10', true],
    ]);
  });

  it('creates an event with guests and a Meet link in the calendar zone', async () => {
    const { pool, tools } = setup();
    let body: Record<string, unknown> = {};
    let path = '';
    pool.intercept({ path: starts(`${BASE}/calendars/me%40example.com/events`), method: 'POST' }).reply((opts) => {
      body = JSON.parse(String(opts.body));
      path = opts.path;
      return {
        statusCode: 200,
        data: JSON.stringify(gevent('new', { summary: body.summary, start: body.start, end: body.end })),
        responseOptions: JSON_HDR,
      };
    });
    const r = await call(tools, 'create_event', {
      title: 'Dentist',
      start: '2026-12-15T14:30',
      duration_minutes: 45,
      attendees: 'Ann <ann@example.com>',
      add_video_call: true,
    });
    expect(r.isError).toBeFalsy();
    expect(body.start).toEqual({ dateTime: '2026-12-15T14:30:00+01:00', timeZone: 'Europe/Berlin' });
    expect(body.end).toEqual({ dateTime: '2026-12-15T15:15:00+01:00', timeZone: 'Europe/Berlin' });
    expect(body.attendees).toEqual([{ email: 'ann@example.com' }]);
    expect(
      (body.conferenceData as { createRequest: { conferenceSolutionKey: { type: string } } }).createRequest
        .conferenceSolutionKey.type,
    ).toBe('hangoutsMeet');
    const q = new URL(`https://x${path}`).searchParams;
    expect(q.get('sendUpdates')).toBe('all');
    expect(q.get('conferenceDataVersion')).toBe('1');
  });

  it('creates all-day events with an inclusive last day', async () => {
    const { pool, tools } = setup();
    let body: Record<string, unknown> = {};
    pool.intercept({ path: starts(`${BASE}/calendars/family%40group/events`), method: 'POST' }).reply((opts) => {
      body = JSON.parse(String(opts.body));
      return {
        statusCode: 200,
        data: JSON.stringify(gevent('trip', { start: body.start, end: body.end })),
        responseOptions: JSON_HDR,
      };
    });
    await call(tools, 'create_event', {
      title: 'Trip',
      start: '2026-12-20',
      end: '2026-12-22',
      calendar_id: 'Family',
      notify_attendees: false,
    });
    expect(body.start).toEqual({ date: '2026-12-20' });
    expect(body.end).toEqual({ date: '2026-12-23' });
  });

  it('moves an event keeping its duration and edits guests', async () => {
    const { pool, tools } = setup();
    pool
      .intercept({ path: starts(`${BASE}/calendars/me%40example.com/events/a`), method: 'GET' })
      .reply(
        200,
        JSON.stringify(gevent('a', { attendees: [{ email: 'bob@example.com' }, { email: 'carl@example.com' }] })),
        JSON_HDR,
      );
    let body: Record<string, unknown> = {};
    pool.intercept({ path: starts(`${BASE}/calendars/me%40example.com/events/a`), method: 'PATCH' }).reply((opts) => {
      body = JSON.parse(String(opts.body));
      return { statusCode: 200, data: JSON.stringify(gevent('a', body)), responseOptions: JSON_HDR };
    });
    const r = await call(tools, 'update_event', {
      event_id: 'a',
      start: '2026-12-09T15:00',
      add_attendees: ['dee@example.com'],
      remove_attendees: 'carl@example.com',
    });
    expect(r.isError).toBeFalsy();
    expect(body.start).toEqual({ dateTime: '2026-12-09T15:00:00+01:00', timeZone: 'Europe/Berlin' });
    expect(body.end).toEqual({ dateTime: '2026-12-09T16:00:00+01:00', timeZone: 'Europe/Berlin' });
    expect(body.attendees).toEqual([{ email: 'bob@example.com' }, { email: 'dee@example.com' }]);
    expect(body.summary).toBeUndefined();
  });

  it('RSVPs by updating the self attendee', async () => {
    const { pool, tools } = setup();
    pool.intercept({ path: starts(`${BASE}/calendars/me%40example.com/events/a`), method: 'GET' }).reply(
      200,
      JSON.stringify(
        gevent('a', {
          attendees: [
            { email: 'boss@example.com', organizer: true },
            { email: 'me@example.com', self: true, responseStatus: 'needsAction' },
          ],
        }),
      ),
      JSON_HDR,
    );
    let body: { attendees: { email: string; responseStatus?: string }[] } = { attendees: [] };
    pool.intercept({ path: starts(`${BASE}/calendars/me%40example.com/events/a`), method: 'PATCH' }).reply((opts) => {
      body = JSON.parse(String(opts.body));
      return { statusCode: 200, data: JSON.stringify(gevent('a', body)), responseOptions: JSON_HDR };
    });
    const r = await call(tools, 'respond_to_invitation', { event_id: 'a', response: 'declined' });
    expect(r.content).toContain('Responded "declined"');
    expect(body.attendees.find((a) => a.email === 'me@example.com')?.responseStatus).toBe('declined');
  });

  it('finds free time from free/busy data within working hours', async () => {
    const { pool, tools } = setup();
    let req: { items: { id: string }[]; timeZone: string } | undefined;
    pool.intercept({ path: `${BASE}/freeBusy`, method: 'POST' }).reply((opts) => {
      req = JSON.parse(String(opts.body));
      return {
        statusCode: 200,
        data: JSON.stringify({
          calendars: {
            'me@example.com': { busy: [{ start: '2026-12-09T08:00:00Z', end: '2026-12-09T12:00:00Z' }] },
            'family@group': { busy: [{ start: '2026-12-09T13:00:00Z', end: '2026-12-09T16:30:00Z' }] },
          },
        }),
        responseOptions: JSON_HDR,
      };
    });
    const r = await call(tools, 'find_free_time', { start: '2026-12-09', end: '2026-12-09', duration_minutes: 60 });
    expect(req?.items.map((i) => i.id)).toEqual(['me@example.com', 'family@group']);
    expect(req?.timeZone).toBe('Europe/Berlin');
    const data = r.data as { slots: { start: string; end: string }[] };
    expect(data.slots).toEqual([{ start: '2026-12-09T13:00:00+01:00', end: '2026-12-09T14:00:00+01:00' }]);
  });

  it('explains unknown calendars', async () => {
    const { tools } = setup();
    const r = await call(tools, 'get_event', { event_id: 'x', calendar_id: 'Work' });
    expect(r.isError).toBe(true);
    expect(r.content).toContain('unknown calendar "Work"');
    expect(r.content).toContain('Family (family@group)');
  });
});

describe('Google Calendar background cycle', () => {
  it('seeds upcoming events, then reports new, rescheduled and cancelled ones once', async () => {
    const { pool, app, conn, setNow } = setup();
    const listing = (items: unknown[], family: unknown[] = []) => {
      pool
        .intercept({ path: starts(`${BASE}/calendars/me%40example.com/events`), method: 'GET' })
        .reply(200, JSON.stringify({ items }), JSON_HDR);
      pool
        .intercept({ path: starts(`${BASE}/calendars/family%40group/events`), method: 'GET' })
        .reply(200, JSON.stringify({ items: family }), JSON_HDR);
    };
    const sink = memorySink();
    const signal = new AbortController().signal;

    // 1st cycle: two upcoming events.
    listing([
      gevent('a'),
      gevent('b', {
        summary: 'Standup',
        attendees: [
          { email: 'me@example.com', self: true, responseStatus: 'accepted' },
          { email: 'x@example.com', responseStatus: 'needsAction' },
        ],
      }),
    ]);
    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(2);
    expect(sink.items.map((i) => i.content.split(':')[0])).toEqual([
      'Upcoming calendar event (Google Calendar · work)',
      'Upcoming calendar event (Google Calendar · work)',
    ]);
    conn.stored.cursor = r.cursor;

    // 2nd cycle: nothing changed → nothing submitted.
    listing([
      gevent('a'),
      gevent('b', {
        summary: 'Standup',
        attendees: [
          { email: 'me@example.com', self: true, responseStatus: 'accepted' },
          { email: 'x@example.com', responseStatus: 'needsAction' },
        ],
      }),
    ]);
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(0);
    conn.stored.cursor = r.cursor;

    // 3rd cycle: a is moved, b's guest accepted, c is new invite, and a family event appears.
    setNow(NOW + 3600_000);
    listing(
      [
        gevent('a', {
          start: { dateTime: '2026-12-09T14:00:00+01:00' },
          end: { dateTime: '2026-12-09T15:00:00+01:00' },
          updated: '2026-12-08T09:30:00Z',
        }),
        gevent('b', {
          summary: 'Standup',
          attendees: [
            { email: 'me@example.com', self: true, responseStatus: 'accepted' },
            { email: 'x@example.com', responseStatus: 'accepted' },
          ],
        }),
        gevent('c', {
          summary: 'Offsite',
          organizer: { email: 'boss@example.com' },
          attendees: [{ email: 'me@example.com', self: true, responseStatus: 'needsAction' }],
        }),
      ],
      [gevent('f1', { summary: 'Recital' })],
    );
    r = await app.background!.cycle(conn, sink, signal);
    const third = sink.items.slice(2);
    expect(third).toHaveLength(4);
    const byTitle = (t: string) => third.find((i) => i.content.includes(`"${t}"`))!;
    expect(byTitle('Event a').content).toMatch(/^Calendar event updated/);
    expect(byTitle('Event a').content).toContain(
      'time changed: was Wed 9 Dec 2026, 10:00–11:00 (Europe/Berlin), now Wed 9 Dec 2026, 14:00–15:00 (Europe/Berlin)',
    );
    expect(byTitle('Event a').priority).toBe('high');
    expect(byTitle('Standup').content).toContain('responses: x@example.com accepted');
    expect(byTitle('Offsite').content).toMatch(/^New calendar event/);
    expect(byTitle('Offsite').content).toContain('You have not responded to this invitation yet.');
    expect(byTitle('Offsite').priority).toBe('high');
    expect(byTitle('Recital').content).toContain('Calendar: Family');
    conn.stored.cursor = r.cursor;

    // 4th cycle: b disappears from the listing (deleted), c moved out of the window.
    listing(
      [
        gevent('a', {
          start: { dateTime: '2026-12-09T14:00:00+01:00' },
          end: { dateTime: '2026-12-09T15:00:00+01:00' },
          updated: '2026-12-08T09:30:00Z',
        }),
      ],
      [gevent('f1', { summary: 'Recital' })],
    );
    pool
      .intercept({ path: starts(`${BASE}/calendars/me%40example.com/events/b`), method: 'GET' })
      .reply(200, JSON.stringify(gevent('b', { status: 'cancelled', summary: 'Standup' })), JSON_HDR);
    pool.intercept({ path: starts(`${BASE}/calendars/me%40example.com/events/c`), method: 'GET' }).reply(
      200,
      JSON.stringify(
        gevent('c', {
          summary: 'Offsite',
          start: { dateTime: '2027-02-01T10:00:00+01:00' },
          end: { dateTime: '2027-02-01T18:00:00+01:00' },
        }),
      ),
      JSON_HDR,
    );
    r = await app.background!.cycle(conn, sink, signal);
    const fourth = sink.items.slice(6);
    expect(fourth.map((i) => i.content.split(' (')[0])).toEqual(['Calendar event cancelled', 'Calendar event updated']);
    expect(fourth[0]!.priority).toBe('high');
    expect(fourth[1]!.content).toContain('now Mon 1 Feb 2027, 10:00–18:00');
    const cursor = JSON.parse(r.cursor!);
    expect(Object.keys(cursor.events).sort()).toEqual(['family@group|f1', 'me@example.com|a']);
    // External ids are versioned: the same change is never submitted twice, a new one is.
    const ids = sink.items.map((i) => i.external_id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('holds back changes beyond maxPerCycle and tells entering occurrences from new events', async () => {
    const { pool, app, conn, setNow } = setup(undefined, { maxPerCycle: 2 });
    const occurrence = (day: string) =>
      gevent(`standup_202612${day}`, {
        summary: 'Standup',
        recurringEventId: 'standup',
        created: '2025-01-01T00:00:00.000Z',
        originalStartTime: { dateTime: `2026-12-${day}T09:00:00+01:00` },
        start: { dateTime: `2026-12-${day}T09:00:00+01:00`, timeZone: 'Europe/Berlin' },
        end: { dateTime: `2026-12-${day}T09:15:00+01:00`, timeZone: 'Europe/Berlin' },
      });
    const listing = (items: unknown[]) => {
      pool
        .intercept({ path: starts(`${BASE}/calendars/me%40example.com/events`), method: 'GET' })
        .reply(200, JSON.stringify({ items }), JSON_HDR);
      pool
        .intercept({ path: starts(`${BASE}/calendars/family%40group/events`), method: 'GET' })
        .reply(200, JSON.stringify({ items: [] }), JSON_HDR);
    };
    const sink = memorySink();
    const signal = new AbortController().signal;
    const days = ['09', '10', '14', '15', '16'];
    const heads = () => sink.items.map((i) => `${i.content.split(' (')[0]} ${/"([^"]+)"/.exec(i.content)?.[1]}`);

    listing(days.map(occurrence));
    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(2);
    conn.stored.cursor = r.cursor;
    listing(days.map(occurrence));
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(2);
    conn.stored.cursor = r.cursor;
    listing(days.map(occurrence));
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(1);
    conn.stored.cursor = r.cursor;
    expect(heads()).toEqual(Array(5).fill('Upcoming calendar event Standup'));
    expect(sink.items.map((i) => i.external_id!.split(':')[1])).toEqual(
      days.map((d) => `me@example.com|standup_202612${d}`),
    );

    // A day later the next occurrence enters the window (upcoming); a meeting created in the
    // meantime is new.
    setNow(NOW + 86_400_000);
    listing([
      ...days.map(occurrence),
      occurrence('23'),
      gevent('fresh', {
        summary: 'Fresh',
        created: '2026-12-08T12:00:00.000Z',
        start: { dateTime: '2026-12-22T15:00:00+01:00' },
        end: { dateTime: '2026-12-22T16:00:00+01:00' },
      }),
    ]);
    r = await app.background!.cycle(conn, sink, signal);
    expect(heads().slice(5)).toEqual(['New calendar event Fresh', 'Upcoming calendar event Standup']);
  });

  it('keeps tracking when an event lookup fails and reports 401s', async () => {
    const cursor = JSON.stringify({
      v: 1,
      synced_at: NOW - 1000,
      events: {
        'me@example.com|z': {
          t: 'Z',
          s: NOW + 3600_000,
          e: NOW + 7200_000,
          st: 'confirmed',
          id: 'z',
          c: 'me@example.com',
        },
      },
    });
    const { pool, app, conn } = setup(cursor);
    pool
      .intercept({ path: starts(`${BASE}/calendars/me%40example.com/events`), method: 'GET' })
      .reply(200, JSON.stringify({ items: [] }), JSON_HDR);
    pool
      .intercept({ path: starts(`${BASE}/calendars/family%40group/events`), method: 'GET' })
      .reply(200, JSON.stringify({ items: [] }), JSON_HDR);
    pool
      .intercept({ path: starts(`${BASE}/calendars/me%40example.com/events/z`), method: 'GET' })
      .reply(500, 'boom')
      .times(4);
    const sink = memorySink();
    const r = await app.background!.cycle(conn, sink, new AbortController().signal);
    expect(sink.items).toHaveLength(0);
    expect(JSON.parse(r.cursor!).events['me@example.com|z']).toBeDefined();

    const http2 = setup();
    http2.pool
      .intercept({ path: starts(`${BASE}/calendars/me%40example.com/events`), method: 'GET' })
      .reply(401, JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), JSON_HDR);
    const r2 = await http2.app.background!.cycle(http2.conn, memorySink(), new AbortController().signal);
    expect(r2.auth_failure).toBe(true);
  });
});
