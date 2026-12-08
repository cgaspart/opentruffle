import { describe, expect, it } from 'vitest';
import {
  attachmentRefs,
  attachmentUri,
  collectItems,
  findPipeTable,
  moodboardTitle,
  parseDelimited,
  sniffDelimiter,
  tablePreview,
} from '../src/index.js';
import { addChunk, type Harness, harness, seedTopics, toolCtx } from './helpers.js';

const SHA = (c: string) => c.repeat(64);

function image(h: Pick<Harness, 'db' | 'clock'>, id: string, caption: string | null, o: { chunk?: boolean } = {}) {
  h.db
    .prepare("INSERT INTO attachments(id, mime, bytes, caption, created_at) VALUES (?, 'image/jpeg', 1, ?, ?)")
    .run(id, caption, h.clock.now());
  if (caption && o.chunk !== false) addChunk(h.db, 'caption', id, caption);
}

function ctxItem(h: Pick<Harness, 'db' | 'clock'>, id: string, content: string, uris: string[], app = 'telegram') {
  h.db
    .prepare(
      `INSERT INTO context_items(id, app_id, connection_id, external_id, content, uris, occurred_at, ingested_at, triage)
       VALUES (?, ?, 'c1', ?, ?, ?, ?, ?, 'memory')`,
    )
    .run(id, app, id, content, JSON.stringify(uris), h.clock.now(), h.clock.now());
  addChunk(h.db, 'context_item', id, content);
}

const SHOT_LIST = [
  'Shot,Location,Talent,Tag',
  'Hero coat walk,Ribeira,Ana,Hero',
  'Scarf close-up,Studio,Ana,Select',
  '"Leaves, slow motion",Park,—,Hold',
  'Boots on cobbles,Alfama,Rui,Alt',
].join('\n');

describe('table previews', () => {
  it('turns a CSV shot list into a Markdown table preview', () => {
    const md = tablePreview(SHOT_LIST, 'text/csv', 'Fall campaign shot list.csv')!;
    expect(md.split('\n')).toEqual([
      '| Shot | Location | Talent | Tag |',
      '| --- | --- | --- | --- |',
      '| Hero coat walk | Ribeira | Ana | Hero |',
      '| Scarf close-up | Studio | Ana | Select |',
      '| Leaves, slow motion | Park | — | Hold |',
      '| Boots on cobbles | Alfama | Rui | Alt |',
    ]);
  });

  it('keeps the first rows and says how many more there are', () => {
    const rows = ['a\tb', ...Array.from({ length: 30 }, (_, i) => `r${i}\tv${i}`)].join('\n');
    const md = tablePreview(rows, 'text/tab-separated-values', null, { maxRows: 5 })!;
    expect(md.split('\n')).toHaveLength(2 + 5 + 1);
    expect(md.endsWith('…and 25 more rows')).toBe(true);
    // A character budget drops rows too.
    expect(tablePreview(rows, 'text/tab-separated-values', null, { maxChars: 120 })!.length).toBeLessThanOrEqual(120);
  });

  it('finds a pipe table in Markdown, a pasted spreadsheet in text, and ignores prose', () => {
    const md = 'Notes for the shoot\n\n| Shot | Tag |\n|:--|--:|\n| Coat | Hero |\n| Scarf \\| knit | Alt |\n\nMore.';
    expect(findPipeTable(md)).toEqual({
      header: ['Shot', 'Tag'],
      rows: [
        ['Coat', 'Hero'],
        ['Scarf | knit', 'Alt'],
      ],
    });
    expect(tablePreview(md, 'text/markdown', 'notes.md')).toContain('| Scarf \\| knit | Alt |');
    expect(tablePreview('Shot\tTag\nCoat\tHero\nScarf\tAlt', 'text/plain', null)).toContain('| Coat | Hero |');
    expect(tablePreview('We met on Monday, then Tuesday, and again later.\nIt was fine.', 'text/plain', null)).toBe(
      null,
    );
    expect(sniffDelimiter('a;b;c\n1;2;3', null)).toBe(';');
    expect(parseDelimited('a,"b ""q""",c\r\n1,2,3\n', ',')).toEqual([
      ['a', 'b "q"', 'c'],
      ['1', '2', '3'],
    ]);
  });
});

describe('attachment references', () => {
  it('reads attachment: uris and links to the attachment route', () => {
    expect(
      attachmentRefs([
        attachmentUri(SHA('a')),
        `https://box.example/api/attachments/${SHA('b')}/thumb`,
        `ATTACHMENT://${SHA('a')}`,
        'https://t.me/c/1/2',
        'attachment:nothex',
      ]),
    ).toEqual([SHA('a'), SHA('b')]);
  });
});

describe('rich map items', () => {
  it('table documents, videos, pictures saved from apps and mood boards', () => {
    const h = harness();
    const now = h.clock.now();
    // The agent's extracted-text table (agent migration 0100).
    h.db.exec(
      `CREATE TABLE attachment_text(attachment_id TEXT PRIMARY KEY, text TEXT NOT NULL, pages INTEGER,
         truncated INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
    );
    h.db
      .prepare(
        "INSERT INTO attachments(id, mime, bytes, filename, created_at) VALUES (?, 'text/csv', 1, 'Fall campaign shot list.csv', ?)",
      )
      .run(SHA('c'), now);
    h.db
      .prepare(
        'INSERT INTO attachment_text(attachment_id, text, pages, truncated, created_at) VALUES (?, ?, NULL, 0, ?)',
      )
      .run(SHA('c'), SHOT_LIST, now);
    addChunk(h.db, 'document', SHA('c'), SHOT_LIST);
    // A video with its keyframe thumbnail and caption (memory's caption job writes both).
    h.db
      .prepare("INSERT INTO attachments(id, mime, bytes, filename, created_at) VALUES (?, 'image/jpeg', 1, NULL, ?)")
      .run(SHA('f'), now);
    h.db
      .prepare(
        "INSERT INTO attachments(id, mime, bytes, filename, caption, thumb_id, created_at) VALUES (?, 'video/mp4', 9, 'IMG_0042.MOV', ?, ?, ?)",
      )
      .run(SHA('d'), 'A dog chasing waves on a beach at sunset.', SHA('f'), now);
    addChunk(h.db, 'caption', SHA('d'), 'A dog chasing waves on a beach at sunset.');
    // A picture a chat app saved with its message (no caption yet).
    image(h, SHA('e'), null);
    ctxItem(h, 'tg-1', '[photo] Ana: moodboard ref for the fall coats', [
      'https://t.me/c/1/2',
      attachmentUri(SHA('e')),
    ]);
    h.db
      .prepare(
        `INSERT INTO map_moodboards(id, board_key, title, query, attachment_ids, layout, created_at, updated_at)
         VALUES ('b1', 'title:fall', 'Fall mood board', 'fall coats', ?, 'collage', ?, ?)`,
      )
      .run(JSON.stringify([SHA('e'), SHA('d'), 'nope']), now, now);

    const items = new Map(collectItems(h.db).map((i) => [i.id, i]));
    const table = items.get(`att:${SHA('c')}`)!;
    expect(table.item_type).toBe('table');
    expect(table.preview!.split('\n')[0]).toBe('| Shot | Location | Talent | Tag |');

    const video = items.get(`att:${SHA('d')}`)!;
    expect(video).toMatchObject({ item_type: 'video', title: 'IMG_0042.MOV', thumb_id: SHA('f') });
    expect(video.preview).toContain('dog chasing waves');
    expect(video.owners).toEqual([{ type: 'caption', id: SHA('d') }]);
    // The keyframe is a thumbnail, not an item of its own.
    expect(items.has(`att:${SHA('f')}`)).toBe(false);

    const saved = items.get(`att:${SHA('e')}`)!;
    expect(saved.item_type).toBe('image');
    expect(saved.preview).toContain('moodboard ref for the fall coats');
    expect(saved.fallbackText).toContain('fall coats');
    const thread = [...items.values()].find((i) => i.item_type === 'context_thread')!;
    expect(thread.thumb_id).toBe(SHA('e'));

    const board = items.get('mb:b1')!;
    expect(board).toMatchObject({
      item_type: 'moodboard',
      item_id: 'b1',
      title: 'Fall mood board',
      preview: 'Mood board · 1 image · fall coats',
      thumb_id: SHA('e'),
    });
  });
});

describe('mood boards', () => {
  async function world() {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 6 });
    image(h, SHA('a'), 'wedding bouquet florist photo with peonies');
    image(h, SHA('b'), 'wedding venue florist bouquet arch with flowers');
    image(h, SHA('c'), 'garden tomatoes in raised beds');
    // A picture attached to a message in a conversation about the wedding.
    image(h, SHA('d'), null);
    h.db
      .prepare(
        "INSERT INTO threads(id, kind, title, hidden, created_at, updated_at) VALUES (7, 'side', 'Wedding flowers', 0, ?, ?)",
      )
      .run(h.clock.now(), h.clock.now());
    h.db
      .prepare(
        "INSERT INTO nodes(id, thread_id, role, kind, content, created_at) VALUES (77, 7, 'user', 'message', 'wedding florist bouquet bride ideas', ?)",
      )
      .run(h.clock.now());
    h.db.prepare('INSERT INTO node_attachments(node_id, attachment_id) VALUES (77, ?)').run(SHA('d'));
    addChunk(h.db, 'node', '77', 'wedding florist bouquet bride ideas');
    // A picture a chat app saved with a message about the wedding.
    image(h, SHA('e'), null);
    ctxItem(h, 'tg-1', 'Ana: wedding bouquet florist peonies for the bride', [attachmentUri(SHA('e'))]);
    await h.map.rebuildNow({ full: true });
    const tool = h.map.toolProvider.tools({ threadKind: 'main' }).find((t) => t.name === 'moodboard_create')!;
    return { h, tool };
  }

  it('moodboard_create gathers matching images, related pictures and keeps the board on the Map', async () => {
    const { h, tool } = await world();
    expect(tool.annotations.readOnlyHint).toBe(false);
    const progress: string[] = [];
    const r = await tool.execute(
      { query: 'wedding bouquet florist' },
      toolCtx({ progress: (m: string) => progress.push(m) }),
    );
    expect(r.isError).toBeFalsy();
    const board = (r.data as { moodboard: { id: string; item_id: string; attachment_ids: string[]; title: string } })
      .moodboard;
    expect(board.title).toBe('Wedding bouquet florist mood board');
    expect(board.attachment_ids).toEqual(expect.arrayContaining([SHA('a'), SHA('b'), SHA('d'), SHA('e')]));
    expect(board.attachment_ids).not.toContain(SHA('c'));
    expect(r.content).toContain(`[moodboard:${board.id}]`);
    expect(progress).toEqual(['Collecting saved images']);

    const card = h.cards!.drafts.find((d) => d.kind === 'moodboard')! as {
      dedupe_key: string;
      data: { attachment_ids: string[]; layout: string };
      actions: { href?: string }[];
    };
    expect(card.dedupe_key).toBe(`moodboard:${board.id}`);
    expect(card.data.attachment_ids).toEqual(board.attachment_ids);
    expect(card.actions[0]!.href).toBe(`/map?item=${encodeURIComponent(board.item_id)}`);
    expect(h.map.moodboards.get(board.id)!.card_id).toBe('card-1');

    // After the rebuild the board is an item of its own, near its images.
    expect(h.jobs.list({ type: 'map.rebuild' }).length).toBeGreaterThan(0);
    await h.map.rebuildNow({ full: false });
    const [item] = h.map.repo.items([board.item_id], 'all');
    expect(item).toMatchObject({
      item_type: 'moodboard',
      item_id: board.id,
      thumb_id: board.attachment_ids[0],
      mime: null,
    });
    // Items backed by an attachment carry its media type.
    const [img] = h.map.repo.items([`att:${board.attachment_ids[0]}`], 'all');
    expect(img?.mime).toMatch(/^image\//);
    expect(item!.cluster_path).not.toBeNull();

    // Asking again refreshes the same board (and card) instead of adding one.
    const again = await tool.execute({ query: 'wedding bouquet florist', layout: 'grid' }, toolCtx());
    const b2 = (again.data as { moodboard: { id: string; layout: string } }).moodboard;
    expect(b2.id).toBe(board.id);
    expect(b2.layout).toBe('grid');
    expect(again.content).toContain('Updated the mood board');
    expect(h.cards!.active().filter((c) => c.kind === 'moodboard')).toHaveLength(1);
  });

  it('explains when there are not enough images, and validates arguments', async () => {
    const { h, tool } = await world();
    const none = await tool.execute({ query: 'quarterly invoice ledger payroll' }, toolCtx());
    expect(none.isError).toBeFalsy();
    expect(none.content).toMatch(/No saved images match|Only one saved image/);
    expect((none.data as { moodboard: null }).moodboard).toBeNull();
    expect(h.map.moodboards.list()).toEqual([]);
    expect((await tool.execute({}, toolCtx())).isError).toBe(true);
    expect((await tool.execute({ attachment_ids: ['nothex'] }, toolCtx())).isError).toBe(true);
    const missing = await tool.execute({ project: 'Nope' }, toolCtx());
    expect(missing.content).toContain('There is no project called “Nope”');
  });

  it('exact images, and a project board that project_create filing keeps up to date', async () => {
    const { h, tool } = await world();
    const exact = await tool.execute({ attachment_ids: [SHA('c'), SHA('a'), SHA('9')], title: 'Picks' }, toolCtx());
    expect((exact.data as { moodboard: { attachment_ids: string[] } }).moodboard.attachment_ids).toEqual([
      SHA('c'),
      SHA('a'),
    ]);

    const pc = h.map.toolProvider.tools({ threadKind: 'main' }).find((t) => t.name === 'project_create')!;
    const proposal = await pc.execute({ name: 'Wedding', query: 'wedding bouquet florist venue' }, toolCtx());
    const card = h.cards!.drafts.find((d) => d.kind === 'action')! as {
      actions: { type: string; args?: Record<string, unknown>; href?: string }[];
    };
    const review = card.actions.find((a) => a.type === 'navigate')!;
    expect(review.href).toBe('/map?q=wedding+bouquet+florist+venue&project=Wedding');
    const file = card.actions.find((a) => a.type === 'tool')!;
    await pc.execute(file.args, toolCtx({ trigger: 'card', cardId: (proposal.data as { card_id: string }).card_id }));
    const entityId = (proposal.data as { entity_id: string }).entity_id;
    const boards = h.map.moodboards.list();
    const projectBoard = boards.find((b) => b.project_entity_id === entityId)!;
    expect(projectBoard.title).toBe('Wedding mood board');
    expect(projectBoard.attachment_ids).toEqual(expect.arrayContaining([SHA('a'), SHA('b')]));
    expect(h.cards!.drafts.filter((d) => d.kind === 'moodboard').at(-1)!.dedupe_key).toBe(`moodboard:${entityId}`);

    // The project's board by name refreshes that same board.
    const viaTool = await tool.execute({ project: 'wedding' }, toolCtx());
    expect((viaTool.data as { moodboard: { id: string } }).moodboard.id).toBe(projectBoard.id);
    expect(moodboardTitle('autumn shoot mood board')).toBe('Autumn shoot mood board');

    // A later project never files the board itself (which would file all of its images unseen).
    await h.map.rebuildNow({ full: false });
    const boardItem = h.map.moodboards.get(projectBoard.id)!.item_id;
    expect(h.map.repo.items([boardItem], 'all')).toHaveLength(1);
    const bridal = await pc.execute({ name: 'Bridal shoot', query: 'Wedding mood board bouquet florist' }, toolCtx());
    expect((bridal.data as { candidate_item_ids: string[] }).candidate_item_ids).not.toContain(boardItem);
    expect((bridal.data as { candidate_item_ids: string[] }).candidate_item_ids.length).toBeGreaterThan(0);
    const explicit = await pc.execute(
      { name: 'Bridal shoot', query: 'Wedding mood board', item_ids: [boardItem] },
      toolCtx(),
    );
    expect((explicit.data as { filed: number }).filed).toBe(0);
    const bridalId = (explicit.data as { entity_id: string }).entity_id;
    expect(
      h.db.prepare("SELECT COUNT(*) AS n FROM entity_links WHERE entity_id = ? AND rel = 'project_item'").get(bridalId),
    ).toEqual({ n: 0 });
  });

  it('serves mood boards over HTTP', async () => {
    const { h } = await world();
    const app = h.map.routes();
    const post = (body: unknown) =>
      app.request('/map/moodboards', {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      });
    const created = await post({ query: 'wedding bouquet florist venue' });
    expect(created.status).toBe(201);
    const { moodboard } = (await created.json()) as { moodboard: { id: string; attachment_ids: string[] } };
    expect(moodboard.attachment_ids.length).toBeGreaterThanOrEqual(2);
    expect((await post({ query: 'wedding bouquet florist venue' })).status).toBe(200);
    expect((await post({ query: 'quarterly invoice ledger payroll' })).status).toBe(422);
    expect((await post({ project: 'Nope' })).status).toBe(404);
    expect((await post({})).status).toBe(400);

    const one = await app.request(`/map/moodboards/${moodboard.id}`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as { moodboard: { id: string } }).moodboard.id).toBe(moodboard.id);
    const list = (await (await app.request('/map/moodboards')).json()) as { moodboards: unknown[] };
    expect(list.moodboards).toHaveLength(1);

    const del = await app.request(`/map/moodboards/${moodboard.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(h.cards!.removed).toContain('card-1');
    expect((await app.request(`/map/moodboards/${moodboard.id}`)).status).toBe(404);
    expect((await app.request(`/map/moodboards/${moodboard.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('works without a card store (the board still lands on the Map)', async () => {
    const h = harness({ cards: false });
    image(h, SHA('a'), 'sourdough loaf crumb shot');
    image(h, SHA('b'), 'sourdough starter jar bubbles');
    await h.map.rebuildNow({ full: true });
    const r = await h.map.moodboards.build({ query: 'sourdough loaf starter' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.board.card_id).toBeNull();
  });
});
