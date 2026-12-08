import {
  MapClusterItemsResponse,
  MapItemsResponse,
  MapProjectResult,
  MapQueryResult,
  MapResponse,
} from '@opentruffle/shared';
import { describe, expect, it, vi } from 'vitest';
import { focusCluster, http, tools } from '../src/index.js';
import { addChunk, harness, seedTopics, toolCtx } from './helpers.js';

// Projection and clustering are CPU-bound; leave headroom when the whole workspace runs at once.
vi.setConfig({ testTimeout: 30_000 });

async function built(o: Parameters<typeof harness>[0] = {}) {
  const h = harness(o);
  const topics = seedTopics(h, { recent: ['lisbon'] });
  await h.map.rebuildNow({ full: true });
  return { h, topics, app: h.map.routes() };
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('focusCluster', () => {
  it('descends into the heaviest child while it holds most of the mass', () => {
    expect(
      focusCluster([
        { path: 'A/A1', weight: 1 },
        { path: 'A/A1', weight: 0.9 },
        { path: 'A/A2', weight: 0.2 },
        { path: 'B/B1', weight: 0.5 },
      ]),
    ).toBe('A1');
    // Mass split evenly between children: stay at the parent.
    expect(
      focusCluster([
        { path: 'A/A1', weight: 1 },
        { path: 'A/A2', weight: 1 },
      ]),
    ).toBe('A');
    expect(focusCluster([])).toBeNull();
    expect(focusCluster([{ path: null, weight: 1 }])).toBeNull();
  });
});

describe('map query', () => {
  it('highlights the matching items and focuses their cluster', async () => {
    const { h, topics } = await built();
    const r = await h.map.queryEngine.highlight('lisbon offsite hotel flights', 'all');
    expect(r.highlights.length).toBeGreaterThan(0);
    const lisbon = new Set(topics.get('lisbon'));
    for (const x of r.highlights) expect(lisbon.has(x.item.id)).toBe(true);
    expect(r.highlights.map((x) => x.score)).toEqual([...r.highlights.map((x) => x.score)].sort((a, b) => b - a));
    // The focus cluster contains the highlighted items.
    const focus = h.map.repo.cluster(r.focus_cluster_id!)!;
    const members = new Set(h.map.repo.clusterItems(focus, 0, 1000).items.map((i) => i.id));
    expect(r.highlights.filter((x) => members.has(x.item.id)).length).toBeGreaterThanOrEqual(r.highlights.length * 0.6);
    expect(h.embed.calls.at(-1)).toMatchObject({ kind: 'query' });
  });

  it('MapApi.query starts a cited answer run in a hidden side thread', async () => {
    const { h } = await built();
    const r = await h.map.query('which garden tasks: compost, mulch, seedlings?');
    expect(MapQueryResult.parse(r)).toEqual(r);
    expect(r.answer_run_id).toBe('run-1');
    expect(h.agent.threads[0]).toMatchObject({ kind: 'side', hidden: true });
    const ctx = h.agent.appended[0]!;
    expect(ctx.node).toMatchObject({ role: 'context', kind: 'context_item' });
    expect(ctx.node.content).toContain('[map:mem:m-garden-');
    expect(ctx.node.content).toContain('history_search');
    expect(h.agent.sent[0]!.msg.text).toBe('which garden tasks: compost, mulch, seedlings?');

    h.agent.failSend = true;
    const r2 = await h.map.query('garden compost');
    expect(r2.answer_run_id).toBeNull();
    expect(r2.highlight_ids.length).toBeGreaterThan(0);
  });

  it('degrades to lexical highlights when the embedding engine is down', async () => {
    const { h } = await built();
    h.embed.fail = true;
    const r = await h.map.queryEngine.highlight('sourdough', 'all');
    expect(r.highlights.every((x) => x.item.title.includes('sourdough'))).toBe(true);
    expect(r.highlights.length).toBeGreaterThan(0);
  });

  it('search panel fuses semantic, lexical and retrieval matches, scoped to the view', async () => {
    const { h } = await built();
    h.retriever.hits = [
      {
        owner: { type: 'memory', id: 'm-finance-3' },
        chunk_id: 1,
        text: '',
        score: 1,
        occurred_at: null,
        citation: { owner_type: 'memory', owner_id: 'm-finance-3' },
      },
    ];
    const all = await h.map.queryEngine.search('marathon tempo', 'all', 20);
    expect(all[0]!.id).toMatch(/^mem:m-fitness-/);
    expect(all.some((i) => i.id === 'mem:m-finance-3')).toBe(true);
    const now = await h.map.queryEngine.search('lisbon tram', 'now', 50);
    expect(now.length).toBeGreaterThan(0);
    expect(now.every((i) => i.id.startsWith('mem:m-lisbon-') && i.cluster_path !== null)).toBe(true);
  });
});

describe('map http', () => {
  it('GET /map returns the view with an ETag', async () => {
    const { h, app } = await built();
    const res = await app.request('/map?view=all');
    expect(res.status).toBe(200);
    const body = MapResponse.parse(await res.json());
    expect(body).toMatchObject({ view: 'all', epoch: 1, built_at: h.clock.now() });
    expect(body.items).toHaveLength(72);
    // Recency for every point, index-aligned with the compact tuples (§5.3 "sized by recency").
    expect(body.occurred_at).toHaveLength(72);
    const full = h.map.repo.items(body.items.map((p) => p[0]));
    const byId = new Map(full.map((i) => [i.id, i.occurred_at]));
    body.items.forEach((p, i) => {
      expect(body.occurred_at![i]).toBe(byId.get(p[0]) ?? null);
    });
    expect(body.occurred_at!.some((t) => typeof t === 'number')).toBe(true);
    expect(body.clusters.length).toBe(h.map.repo.clusters('all').length);
    const etag = res.headers.get('etag')!;
    expect((await app.request('/map?view=all', { headers: { 'if-none-match': etag } })).status).toBe(304);
    const now = MapResponse.parse(await (await app.request('/map?view=now')).json());
    expect(now.items).toHaveLength(12);
    expect((await app.request('/map?view=bogus')).status).toBe(400);
  });

  it('GET /map before the first build is empty', async () => {
    const h = harness();
    const body = MapResponse.parse(await (await h.map.routes().request('/map')).json());
    expect(body).toEqual({ view: 'all', epoch: 0, built_at: null, clusters: [], items: [], occurred_at: [] });
  });

  it('GET /map/clusters/:id/items pages items with a breadcrumb', async () => {
    const h = harness({ tuning: { maxDepth: { all: 3, now: 2 } } });
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 70 });
    await h.map.rebuildNow({ full: true });
    const app = h.map.routes();
    const child = h.map.repo.clusters('all').find((c) => c.depth === 1)!;
    expect(child).toBeTruthy();
    const res = await app.request(`/map/clusters/${child.id}/items?limit=5`);
    const body = MapClusterItemsResponse.parse(await res.json());
    expect(body.breadcrumb.map((b) => b.id)).toEqual([child.parent_id, child.id]);
    expect(body.breadcrumb.map((b) => b.depth)).toEqual([0, 1]);
    expect(body.items).toHaveLength(5);
    expect(body.next_cursor).not.toBeNull();
    const seen = new Set(body.items.map((i) => i.id));
    let cursor = body.next_cursor;
    while (cursor) {
      const page = MapClusterItemsResponse.parse(
        await (await app.request(`/map/clusters/${child.id}/items?limit=5&cursor=${cursor}`)).json(),
      );
      for (const i of page.items) seen.add(i.id);
      cursor = page.next_cursor;
    }
    expect(seen.size).toBe(child.size);
    for (const i of body.items) expect(i.cluster_path!.split('/')).toContain(child.id);
    expect((await app.request('/map/clusters/nope/items')).status).toBe(404);
    expect((await app.request(`/map/clusters/${child.id}/items?cursor=zzz`)).status).toBe(400);
  }, 30_000);

  it('GET /map/items and /map/search', async () => {
    const { app } = await built();
    const items = MapItemsResponse.parse(
      await (await app.request('/map/items?ids=mem:m-garden-1,nope,mem:m-wedding-2')).json(),
    );
    expect(items.items.map((i) => i.id)).toEqual(['mem:m-garden-1', 'mem:m-wedding-2']);
    expect((await app.request('/map/items')).status).toBe(400);
    const s = MapItemsResponse.parse(await (await app.request('/map/search?q=sourdough%20starter&limit=5')).json());
    expect(s.items.length).toBeGreaterThan(0);
    expect(s.items.length).toBeLessThanOrEqual(5);
    expect(s.items[0]!.id).toMatch(/^mem:m-kitchen-/);
  });

  it('POST /map/query and POST /map/projects', async () => {
    const { h, app } = await built();
    const q = await app.request('/map/query', json({ q: 'budget forecast' }));
    expect(q.status).toBe(200);
    const qr = MapQueryResult.parse(await q.json());
    expect(qr.highlight_ids[0]).toMatch(/^mem:m-finance-/);
    expect(qr.answer_run_id).not.toBeNull();
    expect((await app.request('/map/query', json({ q: '' }))).status).toBe(400);
    expect((await app.request('/map/query', { method: 'POST', body: 'x' })).status).toBe(400);

    const p = await app.request('/map/projects', json({ name: 'Wedding', query: 'wedding venue florist bouquet' }));
    expect(p.status).toBe(201);
    const pr = MapProjectResult.parse(await p.json());
    expect(pr.filed).toBe(0);
    expect(pr.card_id).toBe('card-1');
    expect(pr.candidate_item_ids.every((id) => id.startsWith('mem:m-wedding-'))).toBe(true);
    expect(h.cards!.drafts[0]).toMatchObject({ kind: 'action', dedupe_key: 'project:wedding' });
    // Only proposed: the entity is created on confirmation.
    expect(h.db.prepare('SELECT 1 FROM entities WHERE id = ?').get(pr.entity_id)).toBeUndefined();
    expect((await app.request('/map/projects', json({ name: ' ', query: 'x' }))).status).toBe(400);
  });

  it('http(deps) builds routes without registering jobs', async () => {
    const { h } = await built();
    const app = http({ ...h.map.ctx, chat: h.chat, embed: h.embed, map: h.map } as never);
    expect((await app.request('/map')).status).toBe(200);
  });
});

describe('map tools', () => {
  it('map_query returns highlights as text with ids and citations, without starting a run', async () => {
    const { h } = await built();
    const provider = tools({ map: h.map } as never);
    expect(provider.id).toBe('map');
    const t = provider.tools({ threadKind: 'main' }).find((x) => x.name === 'map_query')!;
    expect(t.annotations.readOnlyHint).toBe(true);
    const progress: string[] = [];
    const r = await t.execute({ q: 'sourdough hydration' }, toolCtx({ progress: (m) => progress.push(m) }));
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/Focus cluster: /);
    expect(r.content).toContain('[map:mem:m-kitchen-');
    expect(r.citations![0]).toMatchObject({ owner_type: 'memory' });
    expect((r.data as { answer_run_id: null }).answer_run_id).toBeNull();
    expect(h.agent.sent).toHaveLength(0);
    expect(progress).toEqual(['Searching the Map']);
    expect((await t.execute({}, toolCtx())).isError).toBe(true);
  });

  it('project_create proposes, then files the confirmed items with entity links and a mood board', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 8 });
    const now = h.clock.now();
    for (const c of ['a', 'b']) {
      h.db
        .prepare("INSERT INTO attachments(id, mime, bytes, caption, created_at) VALUES (?, 'image/jpeg', 1, ?, ?)")
        .run(c.repeat(64), `wedding bouquet florist photo ${c}`, now);
      addChunk(h.db, 'caption', c.repeat(64), `wedding bouquet florist venue photo ${c}`);
    }
    await h.map.rebuildNow({ full: true });
    const t = h.map.toolProvider.tools({ threadKind: 'main' }).find((x) => x.name === 'project_create')!;
    expect(t.annotations.readOnlyHint).toBe(false);
    expect((t.inputSchema.properties as Record<string, unknown>).item_ids).toBeTruthy();

    const proposal = await t.execute({ name: 'Wedding', query: 'wedding bouquet florist venue' }, toolCtx());
    const data = proposal.data as { entity_id: string; candidate_item_ids: string[]; card_id: string; filed: number };
    expect(data.filed).toBe(0);
    expect(data.card_id).toBe('card-1');
    expect(data.candidate_item_ids).toContain(`att:${'a'.repeat(64)}`);
    expect(data.candidate_item_ids.every((id) => /^(mem:m-wedding-|att:)/.test(id))).toBe(true);
    expect(proposal.content).toContain('Proposed project "Wedding"');
    // Proposing writes nothing: no entity, no alias, no index entry, no memory event, no rebuild.
    expect(h.db.prepare('SELECT 1 FROM entities WHERE id = ?').get(data.entity_id)).toBeUndefined();
    expect(h.db.prepare("SELECT 1 FROM entities WHERE kind = 'project'").get()).toBeUndefined();
    expect(h.retriever.indexed.some((x) => x.type === 'entity')).toBe(false);
    expect(h.events.some((e) => e.type === 'memory.changed')).toBe(false);
    expect(h.jobs.list({ type: 'map.rebuild' })).toHaveLength(0);
    const card = h.cards!.drafts[0]! as { actions: Array<{ type: string; tool?: string; args?: unknown }> };
    const action = card.actions.find((a) => a.type === 'tool')!;
    expect(action).toMatchObject({
      tool: 'project_create',
      args: { name: 'Wedding', item_ids: data.candidate_item_ids, entity_id: data.entity_id },
    });
    expect(h.cards!.active().map((c) => c.id)).toEqual(['card-1']);

    // The card action (confirmation) creates the project and files exactly those items.
    const filed = await t.execute(action.args, toolCtx({ trigger: 'card', cardId: 'card-1' }));
    expect((filed.data as { filed: number }).filed).toBe(data.candidate_item_ids.length);
    expect(filed.content).toContain('Created project "Wedding"');
    expect((filed.data as { entity_id: string }).entity_id).toBe(data.entity_id);
    const entity = h.db.prepare('SELECT kind, name FROM entities WHERE id = ?').get(data.entity_id);
    expect(entity).toEqual({ kind: 'project', name: 'Wedding' });
    expect(h.retriever.indexed).toContainEqual({
      type: 'entity',
      id: data.entity_id,
      text: 'Wedding\nProject: wedding bouquet florist venue',
    });
    // Filing dismisses the confirmation card.
    expect(h.cards!.removed).toContain('card-1');
    expect(h.cards!.active().some((c) => c.dedupe_key === 'project:wedding')).toBe(false);
    const links = h.db
      .prepare(
        "SELECT target_type, target_id FROM entity_links WHERE entity_id = ? AND rel = 'project_item' ORDER BY target_type, target_id",
      )
      .all(data.entity_id) as Array<{ target_type: string; target_id: string }>;
    expect(links).toContainEqual({ target_type: 'caption', target_id: 'a'.repeat(64) });
    expect(links.filter((l) => l.target_type === 'memory').every((l) => l.target_id.startsWith('m-wedding-'))).toBe(
      true,
    );
    const mood = h.cards!.drafts.find((d) => d.kind === 'moodboard')!;
    expect(mood).toMatchObject({
      dedupe_key: `moodboard:${data.entity_id}`,
      data: { attachment_ids: ['a'.repeat(64), 'b'.repeat(64)], project_entity_id: data.entity_id },
    });
    expect(h.events.filter((e) => e.type === 'memory.changed').map((e) => (e.payload as { op: string }).op)).toEqual([
      'create',
      'update',
    ]);
    expect(h.jobs.list({ type: 'map.rebuild' })).toHaveLength(1);

    // Same name again reuses the entity; already-filed items are not proposed again.
    const again = await t.execute({ name: 'wedding', query: 'wedding bouquet florist venue' }, toolCtx());
    const d2 = again.data as { entity_id: string; candidate_item_ids: string[] };
    expect(d2.entity_id).toBe(data.entity_id);
    expect(again.content).toContain('Using project "wedding"');
    for (const id of data.candidate_item_ids) expect(d2.candidate_item_ids).not.toContain(id);
  });

  it('filing from chat (no card id) also removes the pending confirmation card', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 6 });
    await h.map.rebuildNow({ full: true });
    const t = h.map.toolProvider.tools({ threadKind: 'main' }).find((x) => x.name === 'project_create')!;
    const proposal = await t.execute({ name: 'Trip', query: 'lisbon offsite flights hotel' }, toolCtx());
    const data = proposal.data as { entity_id: string; candidate_item_ids: string[]; card_id: string };
    expect(h.cards!.active().map((c) => c.id)).toEqual([data.card_id]);
    const filed = await t.execute(
      { name: 'Trip', query: 'lisbon offsite flights hotel', item_ids: data.candidate_item_ids.slice(0, 2) },
      toolCtx(),
    );
    expect((filed.data as { filed: number }).filed).toBe(2);
    expect(h.cards!.removed).toEqual([data.card_id]);
    expect(h.cards!.active()).toEqual([]);
    // Without the reserved id the project still gets created, under a fresh id.
    expect(h.db.prepare("SELECT name FROM entities WHERE kind = 'project'").all()).toEqual([{ name: 'Trip' }]);
  });

  it('a proposal nobody confirms leaves no project behind', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 6 });
    await h.map.rebuildNow({ full: true });
    const r = await h.map.projects.create({ name: 'Garden', query: 'garden tomatoes compost' });
    expect(r.pending).toBe(true);
    expect(r.card_id).not.toBeNull();
    await h.map.rebuildNow({ full: false });
    expect(h.db.prepare("SELECT 1 FROM entities WHERE kind = 'project'").get()).toBeUndefined();
    expect(h.map.repo.items([`ent:${r.entity_id}`], 'all')).toEqual([]);
  });

  it('starts the project at once when nothing matches yet', async () => {
    const h = harness();
    const r = await h.map.projects.create({ name: 'Novel', query: 'novel manuscript chapters' });
    expect(r).toMatchObject({ candidate_item_ids: [], card_id: null, filed: 0, created: true, pending: false });
    expect(h.db.prepare('SELECT kind, name FROM entities WHERE id = ?').get(r.entity_id)).toEqual({
      kind: 'project',
      name: 'Novel',
    });
  });

  it('files at once when there is no card store', async () => {
    const h = harness({ cards: false });
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 6 });
    await h.map.rebuildNow({ full: true });
    const r = await h.map.projects.create({ name: 'Trip', query: 'lisbon offsite flights hotel' });
    expect(r.card_id).toBeNull();
    expect(r.created).toBe(true);
    expect(r.filed).toBe(r.candidate_item_ids.length);
    expect(r.filed).toBeGreaterThan(0);
  });
});
