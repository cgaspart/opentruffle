import { afterEach, describe, expect, it } from 'vitest';
import { CALDAV_APP_ID, createCaldavApp, loadDavConfig, openDav } from '../../src/caldav/index.js';
import { AuthError } from '../../src/imap/kit.js';
import { call, fakeConn, memorySink, mockHttp } from '../helpers.js';
import { fakeDavStore, ics, vevent } from './fake-store.js';

const HOME = 'https://dav.example/cal/me/home/';
const WORK = 'https://dav.example/cal/me/work/';
const NOW = Date.UTC(2026, 11, 8, 9);
const TZ = 'Europe/Berlin';

function setup(o: { cursor?: string; secrets?: Record<string, string> } = {}) {
  const store = fakeDavStore([
    { url: HOME, name: 'Home', timeZone: TZ },
    { url: WORK, name: 'Work' },
  ]);
  let now = NOW;
  const app = createCaldavApp({ connect: async () => store, now: () => now, timeZone: () => TZ });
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
});
