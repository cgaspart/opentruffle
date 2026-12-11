import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CALDAV_APP_ID, createCaldavApp } from '../../src/caldav/index.js';
import { type Container, startContainer, waitForHttp } from '../container.js';
import { call, containerTests, fakeConn, memorySink } from '../mail-helpers.js';

const IMAGE = 'tomsquest/docker-radicale:3.9.2.0';
const TZ = 'Europe/Berlin';
const authFor = (user: string) => `Basic ${Buffer.from(`${user}:pw`).toString('base64')}`;

/** Real CalDAV/CardDAV against Radicale (container tier, OT_CONTAINER_TESTS=1). */
describe.skipIf(!containerTests)('CalDAV against Radicale', () => {
  let c: Container;
  let base = '';

  const dav = async (
    user: string,
    method: string,
    path: string,
    body?: string,
    headers: Record<string, string> = {},
  ) => {
    const r = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: authFor(user), ...headers },
      ...(body ? { body } : {}),
    });
    const text = await r.text();
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${text}`);
    return text;
  };

  const mkcal = (name: string) =>
    `<?xml version="1.0" encoding="utf-8"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>${name}</D:displayname><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>`;

  /** Create a principal (Radicale creates it on first access) with two calendars and an address book. */
  const provision = async (user: string) => {
    await dav(user, 'PROPFIND', `/${user}/`, undefined, { depth: '0' });
    await dav(user, 'MKCALENDAR', `/${user}/home/`, mkcal('Home'), { 'content-type': 'application/xml' });
    await dav(user, 'MKCALENDAR', `/${user}/work/`, mkcal('Work'), { 'content-type': 'application/xml' });
    await dav(
      user,
      'MKCOL',
      `/${user}/contacts/`,
      '<?xml version="1.0" encoding="utf-8"?><D:mkcol xmlns:D="DAV:" xmlns:CR="urn:ietf:params:xml:ns:carddav"><D:set><D:prop><D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype><D:displayname>Contacts</D:displayname></D:prop></D:set></D:mkcol>',
      { 'content-type': 'application/xml' },
    );
    await dav(
      user,
      'PUT',
      `/${user}/contacts/ann.vcf`,
      'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:ann\r\nFN:Ann Lee\r\nN:Lee;Ann;;;\r\nEMAIL:ann@example.com\r\nEND:VCARD\r\n',
      { 'content-type': 'text/vcard' },
    );
  };

  beforeAll(async () => {
    c = startContainer(IMAGE, [5232]);
    base = `http://${c.host}:${c.port(5232)}`;
    await waitForHttp(`${base}/.web/`);
    await provision('me');
    await provision('sam');
  }, 120_000);

  afterAll(() => c?.stop(), 60_000);

  const setup = (user: string, now: () => number) => {
    const app = createCaldavApp({ now, timeZone: () => TZ });
    const conn = fakeConn({
      appId: CALDAV_APP_ID,
      secrets: { server_url: `${base}/`, username: user, password: 'pw', email: `${user}@example.com` },
    });
    return { app, conn, tools: app.foreground!(conn) };
  };

  it('discovers calendars and creates, lists, moves, RSVPs and deletes events', async () => {
    const now = Date.now();
    const { tools } = setup('me', () => now);
    const cals = await call(tools, 'list_calendars', {});
    expect(cals.isError).toBeFalsy();
    expect(cals.content).toContain('Home');
    expect(cals.content).toContain('Work');

    const day = new Date(now + 2 * 86_400_000).toISOString().slice(0, 10);
    const created = await call(tools, 'create_event', {
      calendar: 'Work',
      title: 'Design review',
      start: `${day}T10:00`,
      duration_minutes: 60,
      location: 'Room 1',
      attendees: ['ann@example.com'],
    });
    expect(created.isError).toBeFalsy();
    const id = (created.data as { id: string }).id;
    expect(id).toContain('/me/work/');

    const listed = await call(tools, 'list_events', { calendar: 'work', start: day, end: day });
    expect((listed.data as { events: { id: string; title: string }[] }).events).toEqual([
      expect.objectContaining({ id, title: 'Design review' }),
    ]);

    const moved = await call(tools, 'update_event', { event_id: id, start: `${day}T14:00` });
    expect(moved.isError).toBeFalsy();
    expect((moved.data as { start: string }).start).toMatch(new RegExp(`^${day}T14:00:00\\+0[12]:00$`));

    // An invitation stored by someone else; answer it.
    const inv = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:inv-1\r\nDTSTAMP:20261201T000000Z\r\nDTSTART:${day.replace(/-/g, '')}T080000Z\r\nDTEND:${day.replace(/-/g, '')}T083000Z\r\nSUMMARY:Board call\r\nORGANIZER:mailto:boss@example.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    await dav('me', 'PUT', '/me/home/inv-1.ics', inv, { 'content-type': 'text/calendar' });
    const invUrl = `${base}/me/home/inv-1.ics`;
    const rsvp = await call(tools, 'respond_to_invitation', { event_id: invUrl, response: 'accepted' });
    expect(rsvp.isError).toBeFalsy();
    expect(await dav('me', 'GET', '/me/home/inv-1.ics')).toContain('PARTSTAT=ACCEPTED');

    const free = await call(tools, 'find_free_time', { start: day, end: day, duration_minutes: 60 });
    expect(free.isError).toBeFalsy();

    const contacts = await call(tools, 'search_contacts', { query: 'ann' });
    expect(contacts.content).toBe('- Ann Lee: ann@example.com');

    expect((await call(tools, 'delete_event', { event_id: id })).isError).toBeFalsy();
    expect((await call(tools, 'delete_event', { event_id: invUrl })).isError).toBeFalsy();
    const empty = await call(tools, 'list_events', { start: day, end: day });
    expect((empty.data as { events: unknown[] }).events).toEqual([]);
  });

  it('feeds upcoming, changed and cancelled events to the context sink', async () => {
    let now = Date.now();
    const { app, conn, tools } = setup('sam', () => now);
    const sink = memorySink();
    const signal = new AbortController().signal;
    const day = new Date(now + 86_400_000).toISOString().slice(0, 10);

    const created = await call(tools, 'create_event', {
      calendar: 'Home',
      title: 'Dentist',
      start: `${day}T09:00`,
      duration_minutes: 30,
    });
    const id = (created.data as { id: string }).id;

    let r = await app.background!.cycle(conn, sink, signal);
    expect(r.error).toBeUndefined();
    expect(sink.items.map((i) => i.content)).toEqual([
      expect.stringMatching(/^(Upcoming|New) calendar event \(Calendar · work\): "Dentist"/),
    ]);
    expect(sink.items[0]!.uris).toEqual([id]);
    conn.stored.cursor = r.cursor;

    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(0);
    conn.stored.cursor = r.cursor;

    await call(tools, 'update_event', { event_id: id, start: `${day}T11:00` });
    now += 1000;
    r = await app.background!.cycle(conn, sink, signal);
    expect(r.items).toBe(1);
    expect(sink.items.at(-1)!.content).toContain('time changed: was');
    conn.stored.cursor = r.cursor;

    const gone = await call(tools, 'delete_event', { event_id: id });
    expect(gone.isError).toBeFalsy();
    now += 1000;
    r = await app.background!.cycle(conn, sink, signal);
    expect(sink.items.at(-1)!.content).toMatch(/^Calendar event cancelled \(Calendar · work\): "Dentist"/);
  });
});
