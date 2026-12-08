import ICAL from 'ical.js';
import { describe, expect, it } from 'vitest';
import { buildEvent, eventsOfObject, excludeOccurrence, objectEvent, patchEvent } from '../../src/caldav/ical.js';
import { isoLocal, tzOffsetMs } from '../../src/caldav/time.js';
import { matchContacts, parseVCard } from '../../src/caldav/vcard.js';
import { vtimezoneText } from '../../src/caldav/vtimezone.js';
import { ics, vevent } from './fake-store.js';

const meta = {
  url: 'https://dav.example/cal/home/e1.ics',
  calendarId: 'https://dav.example/cal/home/',
  calendarName: 'Home',
  fallbackTz: 'Europe/Berlin',
  self: ['me@example.com'],
};
const ALL = [Date.UTC(2000, 0, 1), Date.UTC(2100, 0, 1)] as const;

const WINDOWS_TZ = `BEGIN:VTIMEZONE\r\nTZID:W. Europe Standard Time\r\nBEGIN:STANDARD\r\nDTSTART:16010101T030000\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nRRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=10\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nDTSTART:16010101T020000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nRRULE:FREQ=YEARLY;BYDAY=-1SU;BYMONTH=3\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n`;

describe('iCalendar parsing', () => {
  it('reads a timed event with attendees, organizer and status', () => {
    const data = ics(
      vevent({
        UID: 'u1',
        DTSTAMP: '20261201T080000Z',
        'LAST-MODIFIED': '20261202T080000Z',
        'DTSTART;TZID=America/New_York': '20261210T100000',
        'DTEND;TZID=America/New_York': '20261210T113000',
        SUMMARY: 'Review\\, Q4',
        LOCATION: 'HQ',
        DESCRIPTION: 'Line 1\\nLine 2',
        'ORGANIZER;CN=Boss': 'mailto:boss@example.com',
        'ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION': 'mailto:me@example.com',
        'ATTENDEE;PARTSTAT=ACCEPTED;ROLE=OPT-PARTICIPANT': 'mailto:ann@example.com',
        'ATTENDEE;CUTYPE=ROOM;CN=Room': 'mailto:room@example.com',
        STATUS: 'TENTATIVE',
      }),
    );
    const [ev] = eventsOfObject(data, meta, ...ALL);
    expect(ev).toMatchObject({
      key: 'https://dav.example/cal/home/|https://dav.example/cal/home/e1.ics',
      id: meta.url,
      uid: 'u1',
      title: 'Review, Q4',
      start: Date.UTC(2026, 11, 10, 15),
      end: Date.UTC(2026, 11, 10, 16, 30),
      allDay: false,
      timeZone: 'America/New_York',
      location: 'HQ',
      description: 'Line 1\nLine 2',
      status: 'tentative',
      organizer: { address: 'boss@example.com', name: 'Boss' },
      selfStatus: 'needs_action',
      recurring: false,
      updated: Date.UTC(2026, 11, 2, 8),
    });
    expect(ev!.attendees).toEqual([
      { email: 'me@example.com', name: 'Me', status: 'needs_action', self: true },
      { email: 'ann@example.com', status: 'accepted', optional: true },
    ]);
  });

  it('uses embedded VTIMEZONEs, UTC, floating times and all-day dates', () => {
    const data = ics(
      vevent({
        UID: 'w',
        'DTSTART;TZID=W. Europe Standard Time': '20260710T100000',
        'DTEND;TZID=W. Europe Standard Time': '20260710T110000',
        SUMMARY: 'win',
      }) +
        vevent({ UID: 'z', DTSTART: '20261210T100000Z', DURATION: 'PT45M', SUMMARY: 'utc' }) +
        vevent({ UID: 'f', DTSTART: '20261210T100000', SUMMARY: 'floating' }) +
        vevent({ UID: 'd', 'DTSTART;VALUE=DATE': '20261224', 'DTEND;VALUE=DATE': '20261226', SUMMARY: 'xmas' }),
      WINDOWS_TZ,
    );
    const evs = eventsOfObject(data, meta, ...ALL);
    const by = (t: string) => evs.find((e) => e.title === t)!;
    expect(by('win').start).toBe(Date.UTC(2026, 6, 10, 8));
    expect(by('utc')).toMatchObject({ start: Date.UTC(2026, 11, 10, 10), end: Date.UTC(2026, 11, 10, 10, 45) });
    expect(by('floating').start).toBe(Date.UTC(2026, 11, 10, 9));
    expect(by('xmas')).toMatchObject({
      allDay: true,
      start: Date.UTC(2026, 11, 23, 23),
      end: Date.UTC(2026, 11, 25, 23),
    });
    expect(new Set(evs.map((e) => e.key)).size).toBe(4);
  });

  it('expands recurring series with exceptions and exdates within the window', () => {
    const data = ics(
      vevent({
        UID: 'r',
        'DTSTART;TZID=Europe/Berlin': '20201207T090000',
        'DTEND;TZID=Europe/Berlin': '20201207T093000',
        RRULE: 'FREQ=DAILY',
        'EXDATE;TZID=Europe/Berlin': '20261209T090000',
        SUMMARY: 'Standup',
      }) +
        vevent({
          UID: 'r',
          'RECURRENCE-ID;TZID=Europe/Berlin': '20261210T090000',
          'DTSTART;TZID=Europe/Berlin': '20261210T110000',
          'DTEND;TZID=Europe/Berlin': '20261210T113000',
          SUMMARY: 'Standup (moved)',
        }),
    );
    const evs = eventsOfObject(data, meta, Date.UTC(2026, 11, 8, 0), Date.UTC(2026, 11, 11, 0));
    expect(evs.map((e) => [isoLocal(e.start, 'Europe/Berlin'), e.title, e.instance])).toEqual([
      ['2026-12-08T09:00:00+01:00', 'Standup', '2026-12-08T08:00:00.000Z'],
      ['2026-12-10T11:00:00+01:00', 'Standup (moved)', '2026-12-10T08:00:00.000Z'],
    ]);
    expect(evs.every((e) => e.recurring)).toBe(true);
    expect(evs[1]!.key).toBe(`${meta.calendarId}|${meta.url}|2026-12-10T08:00:00.000Z`);
  });

  it('builds events that round-trip, and patches them', () => {
    const now = Date.UTC(2026, 11, 8, 12);
    const built = buildEvent({
      uid: 'new-1',
      title: 'Lunch, with Ann',
      start: Date.UTC(2026, 11, 9, 11),
      end: Date.UTC(2026, 11, 9, 12),
      allDay: false,
      timeZone: 'Europe/Berlin',
      location: 'Café',
      attendees: ['ann@example.com'],
      organizer: 'me@example.com',
      now,
    });
    expect(built).toContain('SUMMARY:Lunch\\, with Ann');
    const [ev] = eventsOfObject(built, meta, ...ALL);
    expect(ev).toMatchObject({
      title: 'Lunch, with Ann',
      start: Date.UTC(2026, 11, 9, 11),
      location: 'Café',
      organizer: { address: 'me@example.com' },
    });

    const patched = patchEvent(built, {
      title: 'Lunch',
      times: { start: Date.UTC(2026, 11, 9, 12), end: Date.UTC(2026, 11, 9, 13), allDay: false, timeZone: 'UTC' },
      location: '',
      addAttendees: ['bob@example.com'],
      removeAttendees: ['ann@example.com'],
      now,
    });
    const [p] = eventsOfObject(patched, meta, ...ALL);
    expect(p).toMatchObject({ title: 'Lunch', start: Date.UTC(2026, 11, 9, 12) });
    expect(p!.location).toBeUndefined();
    expect(p!.attendees.map((a) => a.email)).toEqual(['bob@example.com']);
    expect(patched).toContain('SEQUENCE:1');

    const allDay = buildEvent({
      uid: 'd',
      title: 'Off',
      start: Date.UTC(2026, 11, 23, 23),
      end: Date.UTC(2026, 11, 25, 23),
      allDay: true,
      timeZone: 'Europe/Berlin',
      now,
    });
    expect(allDay).toContain('DTSTART;VALUE=DATE:20261224');
    expect(allDay).toContain('DTEND;VALUE=DATE:20261226');
  });

  it('records RSVPs and excludes single occurrences', () => {
    const data = ics(
      vevent({
        UID: 'i',
        DTSTART: '20261210T100000Z',
        DTEND: '20261210T110000Z',
        RRULE: 'FREQ=WEEKLY;COUNT=3',
        SUMMARY: 'Sync',
        ORGANIZER: 'mailto:boss@example.com',
        'ATTENDEE;PARTSTAT=NEEDS-ACTION': 'mailto:Me@Example.com',
      }),
    );
    const accepted = patchEvent(data, { respond: { emails: ['me@example.com'], status: 'accepted' }, now: 0 });
    expect(eventsOfObject(accepted, meta, ...ALL)[0]!.selfStatus).toBe('accepted');
    expect(() => patchEvent(data, { respond: { emails: ['x@example.com'], status: 'declined' }, now: 0 })).toThrow(
      'not an attendee',
    );
    const ex = excludeOccurrence(data, '2026-12-17T10:00:00.000Z', 0);
    expect(() => excludeOccurrence(data, '2026-12-18T10:00:00.000Z', 0)).toThrow('no such occurrence');
    expect(eventsOfObject(ex, meta, ...ALL).map((e) => e.instance)).toEqual([
      '2026-12-10T10:00:00.000Z',
      '2026-12-24T10:00:00.000Z',
    ]);
  });
});

const B = 'Europe/Berlin';
const weekly = () =>
  ics(
    vevent({
      UID: 'w',
      'DTSTART;TZID=Europe/Berlin': '20261207T090000',
      'DTEND;TZID=Europe/Berlin': '20261207T100000',
      RRULE: 'FREQ=WEEKLY',
      SUMMARY: 'Weekly',
      SEQUENCE: '2',
    }),
  );
const vevents = (data: string) => new ICAL.Component(ICAL.parse(data)).getAllSubcomponents('vevent');

describe('iCalendar time zones when writing', () => {
  it('moves a TZID series in local time, with a VTIMEZONE, so summer occurrences keep their hour', () => {
    const patched = patchEvent(weekly(), {
      times: { start: Date.UTC(2026, 11, 7, 8, 30), end: Date.UTC(2026, 11, 7, 9, 30), allDay: false, timeZone: B },
      now: Date.UTC(2026, 11, 8),
    });
    expect(patched).toContain('DTSTART;TZID=Europe/Berlin:20261207T093000\r\n');
    expect(patched).toContain('DTEND;TZID=Europe/Berlin:20261207T103000\r\n');
    // RFC 5545: never a TZID together with a UTC ("Z") value.
    expect(patched).not.toMatch(/TZID=[^:\r\n]*:\d{8}T\d{6}Z/);
    expect(patched).toContain('BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\n');
    expect(patched).toContain('RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU');
    expect(patched).toContain('SEQUENCE:3');
    // Valid iCalendar: ical.js reads it back, and the generated zone matches Intl.
    const cal = new ICAL.Component(ICAL.parse(patched));
    const zone = new ICAL.Timezone(cal.getFirstSubcomponent('vtimezone')!);
    const summer = ICAL.Time.fromData({ year: 2027, month: 6, day: 7, hour: 9, minute: 30 });
    expect(zone.utcOffset(summer)).toBe(7200);

    const june = eventsOfObject(patched, { ...meta, fallbackTz: 'UTC' }, Date.UTC(2027, 5, 1), Date.UTC(2027, 5, 8));
    expect(june.map((e) => isoLocal(e.start, B))).toEqual(['2027-06-07T09:30:00+02:00']);
    const dec = eventsOfObject(patched, meta, Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 8));
    expect(dec.map((e) => isoLocal(e.end, B))).toEqual(['2026-12-07T10:30:00+01:00']);
  });

  it('drops stale TZID and DURATION when an event becomes all-day or UTC', () => {
    const data = ics(
      vevent({ UID: 'x', 'DTSTART;TZID=Europe/Berlin': '20260303T090000', DURATION: 'PT1H', SUMMARY: 'x' }),
    );
    const allDay = patchEvent(data, {
      times: { start: Date.UTC(2026, 2, 4, 23), end: Date.UTC(2026, 2, 5, 23), allDay: true, timeZone: B },
      now: 0,
    });
    expect(allDay).toContain('DTSTART;VALUE=DATE:20260305\r\n');
    expect(allDay).toContain('DTEND;VALUE=DATE:20260306\r\n');
    expect(allDay).not.toContain('DURATION');
    expect(allDay).not.toContain('TZID=Europe/Berlin;VALUE=DATE');
    const utc = patchEvent(data, {
      times: { start: Date.UTC(2026, 2, 3, 9), end: Date.UTC(2026, 2, 3, 10), allDay: false, timeZone: 'UTC' },
      now: 0,
    });
    expect(utc).toContain('DTSTART:20260303T090000Z\r\n');
    expect(utc).not.toContain('BEGIN:VTIMEZONE');
  });

  it('keeps an existing VTIMEZONE and writes new events in their own zone', () => {
    const withZone = ics(
      vevent({
        UID: 'y',
        'DTSTART;TZID=W. Europe Standard Time': '20261210T100000',
        'DTEND;TZID=W. Europe Standard Time': '20261210T110000',
        SUMMARY: 'y',
      }),
      WINDOWS_TZ,
    );
    const moved = patchEvent(withZone, {
      times: { start: Date.UTC(2026, 11, 10, 10), end: Date.UTC(2026, 11, 10, 11), allDay: false, timeZone: B },
      now: 0,
    });
    // The old zone stays (it may still be referenced), the new one is added once.
    expect(moved.match(/BEGIN:VTIMEZONE/g)).toHaveLength(2);
    const again = patchEvent(moved, { title: 'z', now: 0 });
    expect(again.match(/BEGIN:VTIMEZONE/g)).toHaveLength(2);
    const built = buildEvent({
      uid: 'n',
      title: 'NY call',
      start: Date.UTC(2026, 11, 10, 15),
      end: Date.UTC(2026, 11, 10, 16),
      allDay: false,
      timeZone: 'America/New_York',
      now: 0,
    });
    expect(built).toContain('DTSTART;TZID=America/New_York:20261210T100000');
    expect(built).toContain('TZID:America/New_York');
    expect(eventsOfObject(built, meta, ...ALL)[0]).toMatchObject({
      start: Date.UTC(2026, 11, 10, 15),
      timeZone: 'America/New_York',
    });
  });

  it('generates VTIMEZONEs that agree with Intl for years ahead', () => {
    for (const tz of ['Europe/Berlin', 'America/New_York', 'Australia/Sydney', 'Asia/Tokyo', 'Africa/Casablanca']) {
      const text = vtimezoneText(tz, Date.UTC(2026, 0, 1))!;
      const comp = new ICAL.Component(ICAL.parse(`BEGIN:VCALENDAR\r\n${text}END:VCALENDAR`));
      const zone = new ICAL.Timezone(comp.getFirstSubcomponent('vtimezone')!);
      for (let y = 2026; y <= 2040; y += 7) {
        for (let m = 1; m <= 12; m++) {
          const at = Date.UTC(y, m - 1, 15, 12);
          const t = ICAL.Time.fromData({ year: y, month: m, day: 15, hour: 12 });
          // utcOffset() takes a local time; mid-month noon is never near a transition here.
          expect([tz, y, m, zone.utcOffset(t)]).toEqual([tz, y, m, tzOffsetMs(at, tz) / 1000]);
        }
      }
    }
    expect(vtimezoneText('UTC', 0)).toBeUndefined();
    expect(vtimezoneText('Asia/Tokyo', Date.UTC(2026, 0, 1))).toContain('TZOFFSETTO:+0900');
  });
});

describe('recurring series without expansion', () => {
  it('reads the master of an endless series directly, and one occurrence', () => {
    const data = weekly();
    const started = performance.now();
    const master = objectEvent(data, meta)!;
    expect(performance.now() - started).toBeLessThan(500);
    expect(master).toMatchObject({
      recurring: true,
      start: Date.UTC(2026, 11, 7, 8),
      key: `${meta.calendarId}|${meta.url}`,
    });
    expect(master.instance).toBeUndefined();
    const occ = objectEvent(data, meta, '2026-12-21T08:00:00.000Z')!;
    expect(occ).toMatchObject({ start: Date.UTC(2026, 11, 21, 8), instance: '2026-12-21T08:00:00.000Z' });
    expect(objectEvent(data, meta, '2026-12-22T08:00:00.000Z')).toBeUndefined();
  });

  it('changes one occurrence through a RECURRENCE-ID override', () => {
    const data = weekly();
    // 17 Dec is a Thursday: not an occurrence of this Monday series.
    expect(() => patchEvent(data, { instance: '2026-12-17T08:00:00.000Z', title: 'x', now: 0, fallbackTz: B })).toThrow(
      'no such occurrence',
    );

    const once = patchEvent(data, {
      instance: '2026-12-14T08:00:00.000Z',
      title: 'Standup (late)',
      times: { start: Date.UTC(2026, 11, 14, 10), end: Date.UTC(2026, 11, 14, 11), allDay: false, timeZone: B },
      now: 0,
      fallbackTz: B,
    });
    const [m, o] = vevents(once);
    expect(m!.getFirstPropertyValue('summary')).toBe('Weekly');
    expect(String(m!.getFirstPropertyValue('dtstart'))).toBe('2026-12-07T09:00:00');
    expect(o!.getFirstProperty('recurrence-id')!.getParameter('tzid')).toBe(B);
    expect(String(o!.getFirstPropertyValue('recurrence-id'))).toBe('2026-12-14T09:00:00');
    expect(o!.hasProperty('rrule')).toBe(false);
    expect(o!.getFirstPropertyValue('sequence')).toBe(3);
    const evs = eventsOfObject(once, meta, Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 22));
    expect(evs.map((e) => [e.title, isoLocal(e.start, B)])).toEqual([
      ['Weekly', '2026-12-07T09:00:00+01:00'],
      ['Standup (late)', '2026-12-14T11:00:00+01:00'],
      ['Weekly', '2026-12-21T09:00:00+01:00'],
    ]);
    // Patching the same occurrence again edits the existing override.
    const twice = patchEvent(once, { instance: '2026-12-14T08:00:00.000Z', location: 'Room 2', now: 0, fallbackTz: B });
    expect(vevents(twice)).toHaveLength(2);
    expect(objectEvent(twice, meta, '2026-12-14T08:00:00.000Z')).toMatchObject({
      title: 'Standup (late)',
      location: 'Room 2',
      start: Date.UTC(2026, 11, 14, 10),
    });
  });
});

describe('vCards', () => {
  it('parses and searches contacts', () => {
    const cards = [
      'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Dana Scully\r\nN:Scully;Dana;;;\r\nitem1.EMAIL;TYPE=INTERNET:dana@fbi.gov\r\nTEL;TYPE=CELL:+1 202 555 0100\r\nORG:FBI;X-Files\r\nTITLE:Agent\r\nEND:VCARD',
      'BEGIN:VCARD\r\nVERSION:4.0\r\nN:Mulder;Fox;;;\r\nEMAIL:fox@fbi.gov\r\nEND:VCARD',
    ].map(parseVCard);
    expect(cards[0]).toEqual({
      name: 'Dana Scully',
      emails: ['dana@fbi.gov'],
      phones: ['+1 202 555 0100'],
      organization: 'Agent, FBI, X-Files',
    });
    expect(cards[1]!.name).toBe('Fox Mulder');
    expect(matchContacts(cards, 'fox', 5).map((c) => c.name)).toEqual(['Fox Mulder']);
    expect(matchContacts(cards, 'fbi', 5)).toHaveLength(2);
    expect(matchContacts(cards, '5550100', 5).map((c) => c.name)).toEqual(['Dana Scully']);
  });
});
