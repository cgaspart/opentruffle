import type { CalendarInfo, CalObject, DavStore, VCardObject } from '../../src/caldav/index.js';

/** An in-memory CalDAV account with real iCalendar data and CTags that change on writes. */
export function fakeDavStore(cals: { url: string; name: string; timeZone?: string }[]) {
  const objects = new Map<string, CalObject>();
  const ctags = new Map(cals.map((c) => [c.url, 1]));
  const vcards: VCardObject[] = [];
  let etag = 1;
  const bump = (url: string) => {
    const cal = cals.find((c) => url.startsWith(c.url));
    if (cal) ctags.set(cal.url, (ctags.get(cal.url) ?? 0) + 1);
  };
  const calls = { objects: 0 };
  const store: DavStore & {
    put(url: string, data: string): void;
    del(url: string): void;
    objectsMap: Map<string, CalObject>;
    vcardList: VCardObject[];
    calls: typeof calls;
  } = {
    objectsMap: objects,
    vcardList: vcards,
    calls,
    put(url, data) {
      objects.set(url, { url, etag: `"${etag++}"`, data });
      bump(url);
    },
    del(url) {
      objects.delete(url);
      bump(url);
    },
    async calendars(): Promise<CalendarInfo[]> {
      return cals.map((c) => ({
        url: c.url,
        name: c.name,
        ctag: String(ctags.get(c.url)),
        ...(c.timeZone ? { timeZone: c.timeZone } : {}),
        raw: { url: c.url },
      }));
    },
    async objects(cal) {
      calls.objects++;
      return [...objects.values()].filter((o) => o.url.startsWith(cal.url));
    },
    async object(_cal, url) {
      return objects.get(url) ?? null;
    },
    async create(cal, filename, ics) {
      const url = `${cal.url}${filename}`;
      store.put(url, ics);
      return { url, etag: objects.get(url)!.etag };
    },
    async update(obj, ics) {
      const cur = objects.get(obj.url);
      if (!cur) throw new Error('404');
      if (obj.etag && cur.etag !== obj.etag) throw new Error('412');
      store.put(obj.url, ics);
    },
    async remove(obj) {
      store.del(obj.url);
    },
    async vcards() {
      return vcards;
    },
  };
  return store;
}

export const ics = (vevents: string, extra = '') =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\n${extra}${vevents}END:VCALENDAR\r\n`;

export const vevent = (props: Record<string, string>) =>
  `BEGIN:VEVENT\r\n${Object.entries(props)
    .map(([k, v]) => `${k}:${v}`)
    .join('\r\n')}\r\nEND:VEVENT\r\n`;
