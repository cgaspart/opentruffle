import { describe, expect, it } from 'vitest';
import {
  type ContextRow,
  collectItems,
  defaultConversationKey,
  fallbackLabel,
  normalizeSubject,
  sanitizeLabel,
} from '../src/index.js';
import { addChunk, DAY, harness } from './helpers.js';

const SHA = (c: string) => c.repeat(64);

function ctxItem(
  h: ReturnType<typeof harness>,
  id: string,
  content: string,
  o: { app?: string; ext?: string; uris?: string[]; at?: number; triage?: string } = {},
) {
  h.db
    .prepare(
      `INSERT INTO context_items(id, app_id, connection_id, external_id, content, uris, occurred_at, ingested_at, triage)
       VALUES (?, ?, 'c1', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      o.app ?? 'gmail',
      o.ext ?? id,
      content,
      JSON.stringify(o.uris ?? []),
      o.at ?? h.clock.now(),
      h.clock.now(),
      o.triage ?? 'pending',
    );
  addChunk(h.db, 'context_item', id, content);
}

const row = (over: Partial<ContextRow>): ContextRow => ({
  id: 'x',
  app_id: 'slack',
  connection_id: 'c',
  external_id: null,
  content: '',
  uris: [],
  occurred_at: null,
  ingested_at: 0,
  ...over,
});

describe('conversation grouping', () => {
  it('groups by thread URI, mail subject and treats calendars as events', () => {
    expect(
      defaultConversationKey(row({ uris: ['https://x.slack.com/archives/C1/p123?thread_ts=171.5&cid=C1'] })),
    ).toEqual({
      kind: 'context_thread',
      key: 'slack|c|t:171.5',
    });
    expect(defaultConversationKey(row({ app_id: 'forum', uris: ['https://f.example/threads/42/post/7'] })).key).toBe(
      'forum|c|t:42',
    );
    expect(defaultConversationKey(row({ app_id: 'gmail', content: 'Subject: RE: Fwd: Venue  options\nhi' })).key).toBe(
      'gmail|c|s:venue options',
    );
    expect(defaultConversationKey(row({ app_id: 'google-calendar', external_id: 'ev1' }))).toEqual({
      kind: 'calendar_event',
      key: 'google-calendar|c|e:ev1',
    });
    expect(defaultConversationKey(row({ app_id: 'files', uris: ['webcal://cal.example/x.ics'] })).kind).toBe(
      'calendar_event',
    );
    expect(defaultConversationKey(row({ id: 'solo', external_id: null })).key).toBe('slack|c|i:solo');
    expect(normalizeSubject('Re: RE[2]: Fw: Lunch')).toBe('lunch');
  });
});

describe('collectItems', () => {
  it('collects every source with stable ids, titles and owners', () => {
    const h = harness();
    const now = h.clock.now();
    // Email thread: two messages, same subject → one context_thread item.
    ctxItem(h, 'ci1', 'From: ana@x\nSubject: Venue options\n\nThree venues shortlisted', { at: now - 2 * DAY });
    ctxItem(h, 'ci2', 'From: me\nSubject: Re: Venue options\n\nLet us visit the second', { at: now - DAY });
    ctxItem(h, 'ci3', 'Spam spam', { triage: 'noise' });
    ctxItem(h, 'ev', 'Dentist appointment at 3pm', { app: 'caldav', at: now + DAY });
    // Image with caption, its thumbnail (excluded), and a document.
    h.db
      .prepare(
        "INSERT INTO attachments(id, mime, bytes, caption, thumb_id, created_at) VALUES (?, 'image/jpeg', 1, ?, ?, ?)",
      )
      .run(SHA('a'), 'A white bouquet of peonies. Outdoors', SHA('b'), now);
    h.db
      .prepare("INSERT INTO attachments(id, mime, bytes, created_at) VALUES (?, 'image/webp', 1, ?)")
      .run(SHA('b'), now);
    addChunk(h.db, 'caption', SHA('a'), 'A white bouquet of peonies');
    h.db
      .prepare(
        "INSERT INTO attachments(id, mime, bytes, filename, created_at) VALUES (?, 'application/pdf', 1, 'contract.pdf', ?)",
      )
      .run(SHA('c'), now);
    addChunk(h.db, 'document', SHA('c'), 'contract.pdf\n\nThe venue contract');
    // Entities.
    h.db
      .prepare(
        "INSERT INTO entities(id, kind, name, aliases, summary, created_at, updated_at) VALUES ('p1','person','Ana','[]','Wedding planner',?,?)",
      )
      .run(now, now);
    h.db
      .prepare(
        "INSERT INTO entities(id, kind, name, aliases, created_at, updated_at) VALUES ('j1','project','Wedding','[]',?,?)",
      )
      .run(now, now);
    // A side thread with a user message, a hidden thread (skipped) and a Main summary.
    h.db
      .prepare(
        "INSERT INTO threads(id, kind, title, hidden, created_at, updated_at) VALUES (5,'side','Seating plan',0,?,?), (6,'side','Map: x',1,?,?)",
      )
      .run(now, now, now, now);
    h.db
      .prepare(
        "INSERT INTO nodes(id, thread_id, role, kind, content, created_at) VALUES (50, 5, 'user', 'message', 'Who sits with grandma?', ?), (60, 6, 'user', 'message', 'hidden', ?)",
      )
      .run(now, now);
    addChunk(h.db, 'node', '50', 'Who sits with grandma?');
    h.db
      .prepare(
        "INSERT INTO nodes(id, thread_id, role, kind, content, data, created_at) VALUES (70, 0, 'system', 'summary', ?, '{\"level\":1}', ?), (71, 0, 'system', 'summary', 'Topics: rollup', '{\"level\":2}', ?)",
      )
      .run('## Summary\nTopics: wedding budget, flights\nDecisions: none', now, now);

    const items = collectItems(h.db);
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(items.map((i) => i.id)).toEqual([...items.map((i) => i.id)].sort());

    const thread = items.find((i) => i.item_type === 'context_thread')!;
    expect(thread).toMatchObject({ title: 'Venue options', occurred_at: now - DAY });
    expect(thread.owners).toEqual([
      { type: 'context_item', id: 'ci1' },
      { type: 'context_item', id: 'ci2' },
    ]);
    expect(thread.preview).toContain('Let us visit the second');
    expect(items.filter((i) => i.item_type === 'context_thread')).toHaveLength(1);
    expect(items.find((i) => i.item_type === 'calendar_event')).toMatchObject({ title: 'Dentist appointment at 3pm' });

    expect(byId.get(`att:${SHA('a')}`)).toMatchObject({
      item_type: 'image',
      thumb_id: SHA('b'),
      title: 'A white bouquet of peonies',
    });
    expect(byId.has(`att:${SHA('b')}`)).toBe(false);
    expect(byId.get(`att:${SHA('c')}`)).toMatchObject({ item_type: 'document', title: 'contract.pdf' });
    expect(byId.get(`att:${SHA('c')}`)!.owners).toEqual([{ type: 'document', id: SHA('c') }]);

    expect(byId.get('ent:p1')).toMatchObject({ item_type: 'person', preview: 'Wedding planner' });
    expect(byId.get('ent:j1')).toMatchObject({ item_type: 'project', chunkIds: [] });
    expect(byId.get('thr:5')).toMatchObject({
      item_type: 'conversation',
      title: 'Seating plan',
      owners: [{ type: 'node', id: '50' }],
    });
    expect(byId.has('thr:6')).toBe(false);
    expect(byId.get('sum:70')).toMatchObject({ item_type: 'conversation', title: 'wedding budget, flights' });
    expect(byId.has('sum:71')).toBe(false);
    // Ids never contain list separators.
    for (const i of items) expect(i.id).not.toMatch(/[,/]/);
  });

  it('signatures change only when the sources change', () => {
    const h = harness();
    ctxItem(h, 'ci1', 'Subject: A\n\nbody');
    const s1 = collectItems(h.db)[0]!.sig;
    expect(collectItems(h.db)[0]!.sig).toBe(s1);
    ctxItem(h, 'ci2', 'Subject: Re: A\n\nmore');
    expect(collectItems(h.db)[0]!.sig).not.toBe(s1);
  });
});

describe('labels', () => {
  it('sanitises model labels to at most 4 words and 60 characters', () => {
    expect(sanitizeLabel('"Wedding Planning."')).toBe('Wedding Planning');
    expect(sanitizeLabel('Label: one two three four five six')).toBe('one two three four');
    expect(sanitizeLabel(`${'x'.repeat(80)}`).length).toBeLessThanOrEqual(60);
    expect(sanitizeLabel('  \n ')).toBe('');
  });

  it('builds keyword fallback labels from frequent title words, skipping the parent label', () => {
    expect(fallbackLabel(['Lisbon flights booked', 'Lisbon hotel shortlist', 'Hotel in Alfama'])).toBe('Lisbon Hotel');
    expect(fallbackLabel(['Lisbon flights', 'Lisbon hotel', 'hotel tram'], 'Lisbon')).toBe('Hotel Flights');
    expect(fallbackLabel([])).toBe('Miscellany');
  });
});
