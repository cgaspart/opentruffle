import { afterEach, describe, expect, it } from 'vitest';
import { calendarOf } from '../../src/caldav/app.js';
import { CALDAV_APP_ID, createCaldavApp, loadDavConfig, openDav } from '../../src/caldav/index.js';
import { AuthError, ConnectorError } from '../../src/imap/kit.js';
import { call, fakeConn, memorySink, mockHttp } from '../mail-helpers.js';
import { fakeDavStore, ics, vevent } from './fake-store.js';

const HOME = 'https://dav.example/cal/me/home/';
const WORK = 'https://dav.example/cal/me/work/';
const NOW = Date.UTC(2026, 11, 8, 9);
const TZ = 'Europe/Berlin';

function setup(o: { cursor?: string; secrets?: Record<string, string>; maxPerCycle?: number } = {}) {
  const store = fakeDavStore([
    { url: HOME, name: 'Home', timeZone: TZ },
    { url: WORK, name: 'Work' },
  ]);
  let now = NOW;
  const app = createCaldavApp({
    connect: async () => store,
    now: () => now,
    timeZone: () => TZ,
    ...(o.maxPerCycle ? { maxPerCycle: o.maxPerCycle } : {}),
  });
  const conn = fakeConn({
    appId: CALDAV_APP_ID,
    secrets: {
      server_url: 'https://dav.example/',
      username: 'me',
      password: 'pw',
      email: 'me@example.com',
      ...(o.secrets ?? {}),
    },
    ...(o.cursor ? { cursor: o.cursor } : {}),
  });
  return {
    store,
    app,
    conn,
    tools: app.foreground!(conn),
    setNow: (n: number) => {
      now = n;
    },
  };
}

const ev = (uid: string, start: string, end: string, extra: Record<string, string> = {}) =>
  ics(
    vevent({
      UID: uid,
      DTSTAMP: '20261201T000000Z',
      [`DTSTART;TZID=${TZ}`]: start,
      [`DTEND;TZID=${TZ}`]: end,
      SUMMARY: `Event ${uid}`,
      ...extra,
    }),
  );

describe('CalDAV tools', () => {
  it('lists calendars and events across them, filtered by query', async () => {
    const { store, tools } = setup();
    store.put(`${HOME}a.ics`, ev('a', '20261209T100000', '20261209T110000', { LOCATION: 'Gym' }));
    store.put(`${WORK}b.ics`, ev('b', '20261210T100000', '20261210T110000'));
    store.put(`${WORK}old.ics`, ev('old', '20261101T100000', '20261101T110000'));
    const cals = await call(tools, 'list_calendars', {});
    expect(cals.content).toContain(`- Home (Europe/Berlin): ${HOME}`);
    const r = await call(tools, 'list_events', {});
    expect((r.data as { events: { id: string }[] }).events.map((e) => e.id)).toEqual([`${HOME}a.ics`, `${WORK}b.ics`]);
    expect(r.content).toContain('Where: Gym');
    const q = await call(tools, 'list_events', { query: 'gym', calendar: 'home' });
    expect((q.data as { events: unknown[] }).events).toHaveLength(1);
    const bad = await call(tools, 'list_events', { calendar: 'Nope' });
    expect(bad.content).toContain('unknown calendar "Nope"; calendars: Home, Work');
  });

  it('creates, updates, RSVPs and deletes events', async () => {
    const { store, tools } = setup({ secrets: { calendars: 'Work' } });
    const created = await call(tools, 'create_event', {
      title: 'Planning',
      start: '2026-12-11T15:00',
      duration_minutes: 90,
      attendees: ['ann@example.com'],
    });
    expect(created.isError).toBeFalsy();
    const id = (created.data as { id: string }).id;
    expect(id.startsWith(WORK)).toBe(true); // first watched calendar
    expect(store.objectsMap.get(id)!.data).toContain('ORGANIZER:mailto:me@example.com');
    expect(created.data).toMatchObject({ start: '2026-12-11T15:00:00+01:00', end: '2026-12-11T16:30:00+01:00' });

    const moved = await call(tools, 'update_event', { event_id: id, start: '2026-12-11T17:00', title: 'Planning v2' });
    expect(moved.data).toMatchObject({
      title: 'Planning v2',
      start: '2026-12-11T17:00:00+01:00',
      end: '2026-12-11T18:30:00+01:00',
    });

    const nothing = await call(tools, 'update_event', { event_id: id });
    expect(nothing.content).toBe('nothing to change');

    store.put(
      `${HOME}inv.ics`,
      ev('inv', '20261212T100000', '20261212T110000', {
        ORGANIZER: 'mailto:boss@example.com',
        'ATTENDEE;PARTSTAT=NEEDS-ACTION': 'mailto:me@example.com',
      }),
    );
    const rsvp = await call(tools, 'respond_to_invitation', { event_id: `${HOME}inv.ics`, response: 'tentative' });
    expect(rsvp.data).toMatchObject({ your_response: 'tentative' });
    expect(store.objectsMap.get(`${HOME}inv.ics`)!.data).toContain('PARTSTAT=TENTATIVE');

    const del = await call(tools, 'delete_event', { event_id: id });
    expect(del.isError).toBeFalsy();
    expect(store.objectsMap.has(id)).toBe(false);
    const missing = await call(tools, 'delete_event', { event_id: 'https://elsewhere/x.ics' });
    expect(missing.isError).toBe(true);
  });

  it('deletes one occurrence of a recurring event', async () => {
    const { store, tools } = setup();
    store.put(`${HOME}r.ics`, ev('r', '20261208T090000', '20261208T093000', { RRULE: 'FREQ=DAILY;COUNT=5' }));
    const list = await call(tools, 'list_events', { start: '2026-12-08', end: '2026-12-13' });
    const evs = (list.data as { events: { instance: string }[] }).events;
    expect(evs).toHaveLength(5);
    await call(tools, 'delete_event', { event_id: `${HOME}r.ics`, instance: evs[2]!.instance });
    const after = await call(tools, 'list_events', { start: '2026-12-08', end: '2026-12-13' });
    expect((after.data as { events: unknown[] }).events).toHaveLength(4);
  });

  it('changes one occurrence, or the whole series keeping its dates', async () => {
    const { store, tools } = setup();
    const url = `${HOME}standup.ics`;
    store.put(url, ev('s', '20261207T090000', '20261207T091500', { RRULE: 'FREQ=WEEKLY;BYDAY=MO,TH' }));
    const list = await call(tools, 'list_events', { start: '2026-12-07', end: '2026-12-13' });
    const evs = (list.data as { events: { instance: string; start: string }[] }).events;
    expect(evs.map((e) => e.start)).toEqual(['2026-12-07T09:00:00+01:00', '2026-12-10T09:00:00+01:00']);

    // "Move Thursday's standup to 10:00": only that occurrence.
    const one = await call(tools, 'update_event', {
      event_id: url,
      instance: evs[1]!.instance,
      start: '2026-12-10T10:00',
    });
    expect(one.isError).toBeFalsy();
    expect(one.content).toContain(`Updated the ${evs[1]!.instance} occurrence`);
    expect(one.data).toMatchObject({ start: '2026-12-10T10:00:00+01:00', end: '2026-12-10T10:15:00+01:00' });
    expect(store.objectsMap.get(url)!.data).toContain('RECURRENCE-ID;TZID=Europe/Berlin:20261210T090000');
    const after = await call(tools, 'list_events', { start: '2026-12-07', end: '2026-12-18' });
    expect((after.data as { events: { start: string }[] }).events.map((e) => e.start)).toEqual([
      '2026-12-07T09:00:00+01:00',
      '2026-12-10T10:00:00+01:00',
      '2026-12-14T09:00:00+01:00',
      '2026-12-17T09:00:00+01:00',
    ]);
    const bad = await call(tools, 'update_event', { event_id: url, instance: '2026-12-11T08:00:00.000Z', title: 'x' });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('no occurrence');

    // The whole series, given a later occurrence's date: only the time of day changes.
    const all = await call(tools, 'update_event', { event_id: url, start: '2026-12-17T09:30' });
    expect(all.data).toMatchObject({
      start: '2026-12-07T09:30:00+01:00',
      end: '2026-12-07T09:45:00+01:00',
      recurring: true,
    });
    const data = store.objectsMap.get(url)!.data;
    expect(data).toContain('DTSTART;TZID=Europe/Berlin:20261207T093000');
    expect(data).toContain('BEGIN:VTIMEZONE');
    const summer = await call(tools, 'list_events', { start: '2027-06-07', end: '2027-06-07' });
    expect((summer.data as { events: { start: string }[] }).events.map((e) => e.start)).toEqual([
      '2027-06-07T09:30:00+02:00',
    ]);
  });

  it('finds free time from events, ignoring declined ones', async () => {
    const { store, tools } = setup();
    store.put(`${HOME}a.ics`, ev('a', '20261209T090000', '20261209T120000'));
    store.put(
      `${HOME}d.ics`,
      ev('d', '20261209T120000', '20261209T180000', { 'ATTENDEE;PARTSTAT=DECLINED': 'mailto:me@example.com' }),
    );
    const r = await call(tools, 'find_free_time', { start: '2026-12-09', end: '2026-12-09', duration_minutes: 120 });
    expect((r.data as { slots: unknown[] }).slots).toEqual([
      { start: '2026-12-09T12:00:00+01:00', end: '2026-12-09T18:00:00+01:00' },
    ]);
  });

  it('searches CardDAV contacts', async () => {
    const { store, tools } = setup();
    store.vcardList.push({ url: 'x', data: 'BEGIN:VCARD\r\nFN:Ann Lee\r\nEMAIL:ann@example.com\r\nEND:VCARD' });
    const r = await call(tools, 'search_contacts', { query: 'ann' });
    expect(r.content).toBe('- Ann Lee: ann@example.com');
  });
});

describe('CalDAV background cycle', () => {
  it('reports upcoming, new, moved and deleted events and skips unchanged calendars', async () => {
    const { store, app, conn, setNow } = setup();
    store.put(`${HOME}a.ics`, ev('a', '20261209T100000', '20261209T110000'));
    const sink = memorySink();
    const signal = new AbortController().signal;

    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(1);
    expect(sink.items[0]!.content).toMatch(/^Upcoming calendar event \(Calendar · work\): "Event a"/);
    expect(sink.items[0]!.uris).toEqual([`${HOME}a.ics`]);
    conn.stored.cursor = r.cursor;

    // Unchanged CTags: no listing at all.
    const before = store.calls.objects;
    r = await app.background!.cycle(conn, sink, signal);
    expect(store.calls.objects).toBe(before);
    expect(r.items).toBe(0);
    conn.stored.cursor = r.cursor;

    // Move a, add b in Work.
    store.put(`${HOME}a.ics`, ev('a', '20261209T150000', '20261209T160000'));
    store.put(
      `${WORK}b.ics`,
      ev('b', '20261209T180000', '20261209T190000', {
        ORGANIZER: 'mailto:boss@example.com',
        'ATTENDEE;PARTSTAT=NEEDS-ACTION': 'mailto:me@example.com',
      }),
    );
    r = await app.background!.cycle(conn, sink, signal);
    const [moved, added] = sink.items.slice(1);
    expect(moved!.content).toContain(
      'time changed: was Wed 9 Dec 2026, 10:00–11:00 (Europe/Berlin), now Wed 9 Dec 2026, 15:00–16:00 (Europe/Berlin)',
    );
    expect(moved!.priority).toBe('high');
    expect(added!.content).toMatch(/^New calendar event/);
    expect(added!.priority).toBe('high');
    conn.stored.cursor = r.cursor;

    // Delete b.
    store.del(`${WORK}b.ics`);
    r = await app.background!.cycle(conn, sink, signal);
    expect(sink.items.at(-1)!.content).toMatch(/^Calendar event cancelled \(Calendar · work\): "Event b"/);
    conn.stored.cursor = r.cursor;

    // After the event has passed it is dropped silently.
    setNow(Date.UTC(2026, 11, 20));
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(0);
    expect(Object.keys(JSON.parse(r.cursor!).events)).toEqual([]);
  });

  it('keeps reporting the other calendars when one cannot be read', async () => {
    const { store, app, conn } = setup();
    store.put(`${HOME}a.ics`, ev('a', '20261209T100000', '20261209T110000'));
    store.put(`${WORK}b.ics`, ev('b', '20261209T180000', '20261209T190000'));
    const listObjects = store.objects.bind(store);
    let workBroken = true;
    store.objects = async (cal, range) => {
      if (workBroken && cal.url === WORK) throw new ConnectorError('reading Work: 403 Forbidden', { status: 403 });
      return listObjects(cal, range);
    };
    const sink = memorySink();
    const signal = new AbortController().signal;

    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.error).toBeUndefined();
    expect(sink.items.map((i) => i.content.split('"')[1])).toEqual(['Event a']);
    // The unreadable calendar has no marker, so it is tried again and caught up once it works.
    expect(Object.keys(JSON.parse(r.cursor!).cals)).toEqual([HOME]);
    conn.stored.cursor = r.cursor;
    workBroken = false;
    r = await app.background!.cycle(conn, sink, signal);
    expect(sink.items.map((i) => i.content.split('"')[1])).toEqual(['Event a', 'Event b']);

    // When every calendar fails, the cycle reports the failure and keeps its cursor.
    store.objects = async () => {
      throw new ConnectorError('reading Home: 500 Internal Server Error', { status: 500 });
    };
    conn.stored.cursor = undefined;
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.error).toContain('500 Internal Server Error');
    expect(r.cursor).toBeUndefined();
  });

  it('reports occurrences of long-standing series entering the window as upcoming, not new', async () => {
    const { store, app, conn, setNow } = setup();
    store.put(
      `${HOME}daily.ics`,
      ev('d', '20250101T090000', '20250101T091500', { RRULE: 'FREQ=DAILY', CREATED: '20250101T000000Z' }),
    );
    const sink = memorySink();
    const signal = new AbortController().signal;
    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(14);
    conn.stored.cursor = r.cursor;

    // A day later one more occurrence (Wed 23 Dec, 09:00) enters the 14-day window. An event
    // created since the last sync also lands in the newly covered part, another in the old part.
    setNow(NOW + 86_400_000);
    store.put(`${HOME}late.ics`, ev('late', '20261223T080000', '20261223T083000', { CREATED: '20261208T120000Z' }));
    store.put(`${HOME}soon.ics`, ev('soon', '20261211T150000', '20261211T160000'));
    r = await app.background!.cycle(conn, sink, signal);
    const heads = sink.items.slice(14).map((i) => `${i.content.split(' (')[0]}: ${i.content.match(/"([^"]+)"/)?.[1]}`);
    expect(heads).toEqual([
      'New calendar event: Event soon',
      'New calendar event: Event late',
      'Upcoming calendar event: Event d',
    ]);
    expect(sink.items.at(-1)!.priority).toBe('low');
  });

  it('holds back changes beyond maxPerCycle and reports them on the next cycles', async () => {
    const { store, app, conn } = setup({ maxPerCycle: 2 });
    for (const d of ['09', '10', '11', '12', '13'])
      store.put(`${HOME}e${d}.ics`, ev(`e${d}`, `202612${d}T100000`, `202612${d}T110000`));
    const sink = memorySink();
    const signal = new AbortController().signal;
    const titles = () => sink.items.map((i) => i.content.match(/"([^"]+)"/)?.[1]);
    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(2);
    conn.stored.cursor = r.cursor;
    // The CTag did not change, but the calendar still has unreported events: it is listed again.
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(2);
    conn.stored.cursor = r.cursor;
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(1);
    conn.stored.cursor = r.cursor;
    expect(titles()).toEqual(['Event e09', 'Event e10', 'Event e11', 'Event e12', 'Event e13']);
    expect(sink.items.every((i) => i.content.startsWith('Upcoming calendar event'))).toBe(true);
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(0);

    // A bulk change: cancellations past the cap are not lost either.
    for (const d of ['09', '10', '11']) store.del(`${HOME}e${d}.ics`);
    conn.stored.cursor = r.cursor;
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(2);
    conn.stored.cursor = r.cursor;
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(1);
    expect(sink.items.slice(5).map((i) => i.content.split(' (')[0])).toEqual([
      'Calendar event cancelled',
      'Calendar event cancelled',
      'Calendar event cancelled',
    ]);
  });

  it('watches only the configured calendars', async () => {
    const { store, app, conn } = setup({ secrets: { calendars: 'work' } });
    store.put(`${HOME}a.ics`, ev('a', '20261209T100000', '20261209T110000'));
    store.put(`${WORK}b.ics`, ev('b', '20261209T100000', '20261209T110000'));
    const sink = memorySink();
    await app.background!.cycle(conn, sink, new AbortController().signal);
    expect(sink.items.map((i) => i.content.match(/"([^"]+)"/)?.[1])).toEqual(['Event b']);
  });

  it('turns login failures into auth failures', async () => {
    const app = createCaldavApp({
      connect: async () => {
        throw new AuthError('signing in: the server rejected the login');
      },
    });
    const conn = fakeConn({
      appId: CALDAV_APP_ID,
      secrets: { server_url: 'https://x/', username: 'u', password: 'p' },
    });
    const r = await app.background!.cycle(conn, memorySink(), new AbortController().signal);
    expect(r.auth_failure).toBe(true);
    expect(conn.authFailures).toHaveLength(1);
  });
});

describe('CalDAV configuration and transport', () => {
  it('fills the server from the provider of the login address', async () => {
    const conn = fakeConn({ appId: CALDAV_APP_ID, secrets: { username: 'me@icloud.com', password: 'p' } });
    expect(await loadDavConfig(conn)).toMatchObject({
      serverUrl: 'https://caldav.icloud.com/',
      carddavUrl: 'https://contacts.icloud.com/',
      email: 'me@icloud.com',
      calendars: [],
    });
    const none = fakeConn({ appId: CALDAV_APP_ID, secrets: { username: 'me', password: 'p' } });
    await expect(loadDavConfig(none)).rejects.toThrow('no CalDAV server URL');
    const noPw = fakeConn({ appId: CALDAV_APP_ID, secrets: { username: 'me' } });
    await expect(loadDavConfig(noPw)).rejects.toBeInstanceOf(AuthError);
  });

  let http: ReturnType<typeof mockHttp> | undefined;
  afterEach(async () => {
    await http?.agent.close();
    http = undefined;
  });

  it('maps a 401 during discovery to AuthError and sends Basic credentials', async () => {
    http = mockHttp();
    let auth = '';
    http.agent
      .get('https://dav.example')
      .intercept({ path: () => true, method: () => true })
      .reply((opts) => {
        auth = String((opts.headers as Record<string, string>).authorization ?? auth);
        return {
          statusCode: 401,
          data: 'Unauthorized',
          responseOptions: { headers: { 'www-authenticate': 'Basic realm="x"' } },
        };
      })
      .persist();
    await expect(
      openDav({ serverUrl: 'https://dav.example/', username: 'me', password: 'pw', calendars: [] }, http.fetch),
    ).rejects.toBeInstanceOf(AuthError);
    expect(auth).toBe(`Basic ${Buffer.from('me:pw').toString('base64')}`);
  });

  it('rejects loopback/metadata CalDAV URLs and canonicalizes calendarOf URLs', async () => {
    for (const bad of [
      'http://127.0.0.1:5232/',
      'http://[::1]:5232/',
      'http://localhost/',
      'http://169.254.169.254/',
    ]) {
      await expect(
        loadDavConfig(fakeConn({ appId: CALDAV_APP_ID, secrets: { server_url: bad, username: 'u', password: 'p' } })),
      ).rejects.toThrow(/not allowed/);
    }
    // RFC 1918 LAN IP stays allowed.
    const lan = await loadDavConfig(
      fakeConn({
        appId: CALDAV_APP_ID,
        secrets: { server_url: 'http://192.168.1.30:5232/', username: 'u', password: 'p' },
      }),
    );
    expect(lan.serverUrl).toBe('http://192.168.1.30:5232/');

    // calendarOf requires identical origin and slash-terminated path prefix.
    const cals = [{ url: 'https://dav.example/cal', name: 'Cal', raw: {} as never }];
    expect(calendarOf(cals, 'https://dav.example/cal/ev1.ics')?.name).toBe('Cal');
    expect(calendarOf(cals, 'https://dav.example/cal-other/ev1.ics')).toBeUndefined();
    expect(calendarOf(cals, 'https://dav.example/cal/../other/ev1.ics')).toBeUndefined();
    expect(calendarOf(cals, 'https://evil.example/cal/ev1.ics')).toBeUndefined();
  });
});
