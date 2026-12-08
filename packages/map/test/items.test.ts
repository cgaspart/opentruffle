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

  it('prefers real mail thread ids and never groups placeholder subjects', () => {
    const mail = (content: string, over: Partial<ContextRow> = {}) => row({ app_id: 'imap', content, ...over });
    expect(defaultConversationKey(mail('Email received (x)\nSubject: Hi\nThread-Id: 18c2f\n\nbody')).key).toBe(
      'imap|c|t:18c2f',
    );
    // A reply points at its root through References (first id) or In-Reply-To.
    expect(
      defaultConversationKey(mail('Subject: Re: Hi\nReferences: <root@a.example> <mid@a.example>\n\nbody')).key,
    ).toBe('imap|c|m:root@a.example');
    expect(defaultConversationKey(mail('Subject: Re: Hi\nIn-Reply-To: <root@a.example>\n\nbody')).key).toBe(
      'imap|c|m:root@a.example',
    );
    // The root itself joins its replies when some reply references it.
    const root = mail('Subject: Hi\n\nbody', { external_id: 'msgid:<root@a.example>' });
    expect(defaultConversationKey(root, { threadRoots: new Set(['root@a.example']) }).key).toBe(
      'imap|c|m:root@a.example',
    );
    expect(
      defaultConversationKey(mail('Subject: Hi\n\nbody', { uris: ['mid:root%40a.example'] }), {
        threadRoots: new Set(['root@a.example']),
      }).key,
    ).toBe('imap|c|m:root@a.example');
    // A header-looking line in the body is not a header.
    expect(defaultConversationKey(mail('Subject: Hi\n\nReferences: <x@y.example>')).key).toBe('imap|c|s:hi');
    // Subject grouping is heuristic and carries the participants.
    expect(
      defaultConversationKey(mail('From: Bob <BOB@b.example>\nTo: me@y.example, ann@a.example\nSubject: Hi\n\nx')),
    ).toEqual({
      kind: 'context_thread',
      key: 'imap|c|s:hi',
      heuristic: { from: 'bob@b.example', participants: ['ann@a.example', 'bob@b.example', 'me@y.example'] },
    });
    for (const subj of ['(no subject)', 'Re: (no subject)', '']) {
      expect(defaultConversationKey(mail(`Subject: ${subj}\n\nx`, { id: 'r9', external_id: null })).key).toBe(
        'imap|c|i:r9',
      );
    }
  });
});

describe('collectItems', () => {
  it('collects every source with stable ids, titles and owners', () => {
    const h = harness();
    const now = h.clock.now();
    // Email thread: two messages, same subject → one context_thread item.
    ctxItem(
      h,
      'ci1',
      'From: Ana <ana@x.example>\nTo: me@y.example\nSubject: Venue options\n\nThree venues shortlisted',
      {
        at: now - 2 * DAY,
      },
    );
    ctxItem(
      h,
      'ci2',
      'From: me@y.example\nTo: Ana <ana@x.example>\nSubject: Re: Venue options\n\nLet us visit the second',
      {
        at: now - DAY,
      },
    );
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

  it('splits subject groups by sender, time gap and size; real thread ids group regardless', () => {
    const h = harness();
    const now = h.clock.now();
    const msg = (from: string, subject: string, extra = '') =>
      `Email received (work)\nSubject: ${subject}\nFrom: ${from}\nTo: me@y.example${extra}\n\nbody ${from}`;
    // The same subject from two unrelated senders: two conversations.
    ctxItem(h, 'r1', msg('shop@a.example', 'Your receipt'), { at: now - 10 * DAY });
    ctxItem(h, 'r2', msg('cafe@b.example', 'Your receipt'), { at: now - 9 * DAY });
    // The same sender again within the window joins the first; after a long gap starts a new one.
    ctxItem(h, 'r3', msg('shop@a.example', 'Your receipt'), { at: now - 5 * DAY });
    ctxItem(h, 'r0', msg('shop@a.example', 'Your receipt'), { at: now - 200 * DAY });
    // My reply to the cafe joins the cafe conversation (I took part in it).
    ctxItem(h, 'r4', 'Subject: Re: Your receipt\nFrom: me@y.example\nTo: cafe@b.example\n\nthanks', {
      at: now - 8 * DAY,
    });
    // Placeholder subjects are never grouped.
    ctxItem(h, 'n1', msg('x@c.example', '(no subject)'), { at: now - 3 * DAY });
    ctxItem(h, 'n2', msg('x@c.example', '(no subject)'), { at: now - 2 * DAY });
    // A real thread (References) groups across senders and long gaps.
    ctxItem(h, 't1', msg('a@d.example', 'Plan'), { at: now - 100 * DAY, ext: 'msgid:<p1@d.example>' });
    ctxItem(h, 't2', msg('z@e.example', 'Re: Plan', '\nReferences: <p1@d.example>'), { at: now - DAY });

    const threads = collectItems(h.db).filter((i) => i.item_type === 'context_thread');
    const groups = threads.map((t) => t.owners.map((o) => o.id).sort()).sort((a, b) => a[0]!.localeCompare(b[0]!));
    expect(groups).toEqual([['n1'], ['n2'], ['r0'], ['r1', 'r3'], ['r2', 'r4'], ['t1', 't2']]);
    // Group ids are stable (keyed by the conversation's first message).
    const again = collectItems(h.db).filter((i) => i.item_type === 'context_thread');
    expect(again.map((t) => t.id)).toEqual(threads.map((t) => t.id));

    // Size cap.
    const shop = new Set(['r0', 'r1', 'r3']);
    const capped = collectItems(h.db, { subjectGrouping: { maxGapMs: 400 * DAY, maxSpanMs: 400 * DAY, maxMembers: 2 } })
      .filter((i) => i.owners.some((o) => shop.has(o.id)))
      .map((t) => t.owners.map((o) => o.id));
    expect(capped.sort()).toEqual([['r0', 'r1'], ['r3']]);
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
