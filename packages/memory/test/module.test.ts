import { JOB_TYPES, type Memory, type ProfileEntry } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import { blobPath, http, memoryMigrationSource, tools } from '../src/index.js';
import { addContextItem, addNode, DAY, fakeRerank, harness, toolCtx } from './helpers.js';

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const patch = (body: unknown) => ({ ...json(body), method: 'PATCH' });

describe('module wiring', () => {
  it('exposes migrations and the MemoryApi', () => {
    expect(memoryMigrationSource().owner).toBe('memory');
    const h = harness();
    h.settings.set('custom_instructions', 'Be brief.');
    expect(h.memory.customInstructions()).toBe('Be brief.');
    h.memory.repo.setProfile('name', 'Dana', { trust: 'user' });
    expect(h.memory.profile().map((p) => p.key)).toEqual(['name']);
    const cols = h.db.prepare("SELECT name FROM pragma_table_info('memories')").all() as { name: string }[];
    expect(cols.map((c) => c.name)).toEqual(
      expect.arrayContaining(['kind', 'valid_from', 'valid_to', 'confidence', 'trust']),
    );
  });

  it('chunks_vec supports rowid IN lookups (used by MMR)', async () => {
    const h = harness();
    const ids = h.memory.indexer.index({ type: 'document', id: 'd1' }, 'hello vectors', h.clock.now());
    await h.memory.indexer.embedPending();
    const rows = h.db
      .prepare('SELECT rowid FROM chunks_vec WHERE rowid IN (?, ?)')
      .all(BigInt(ids[0]!), BigInt(999)) as { rowid: number }[];
    expect(rows.map((r) => Number(r.rowid))).toEqual(ids);
  });

  it('vec_distance_cosine works on BLOB parameters (dedupe and entity matching)', async () => {
    const h = harness();
    h.memory.repo.createMemory({ text: 'Keeps bees', created_by: 'agent', trust: 'agent' });
    await h.memory.indexer.embedPending();
    const v = (await h.embed.embed(['Keeps bees'], 'doc'))[0]!;
    const row = h.db
      .prepare('SELECT vec_distance_cosine(embedding, ?) AS d FROM chunks_vec LIMIT 1')
      .get(Buffer.from(v.buffer, v.byteOffset, v.byteLength)) as { d: number };
    expect(row.d).toBeCloseTo(0, 5);
    expect(h.memory.writer.similarActive(v)[0]!.sim).toBeCloseTo(1, 5);
  });

  it('builds a reranker from config when one is not injected', () => {
    const h = harness();
    expect(h.memory.ctx.rerank).toBeUndefined();
    const withRerank = harness({ rerank: fakeRerank(() => 1) });
    expect(withRerank.memory.ctx.rerank).toBeDefined();
  });
});

describe('indexing and the embed job', () => {
  it('re-indexing unchanged text is a no-op; changed text replaces chunks', async () => {
    const h = harness();
    const { indexer } = h.memory;
    const a = indexer.index({ type: 'node', id: '1' }, 'first version', 1);
    await indexer.embedPending();
    expect(indexer.index({ type: 'node', id: '1' }, 'first version', 1)).toEqual(a);
    expect(indexer.pendingCount()).toBe(0);
    const b = indexer.index({ type: 'node', id: '1' }, 'second version', 1);
    const chunk = h.db.prepare('SELECT text, embedded FROM chunks WHERE id = ?').get(b[0]!) as {
      text: string;
      embedded: number;
    };
    expect(chunk).toEqual({ text: 'second version', embedded: 0 });
    expect(indexer.pendingCount()).toBe(1);
    // The stale vector is gone (rowids may be reused by SQLite).
    const vec = h.db.prepare('SELECT COUNT(*) AS n FROM chunks_vec').get() as { n: number };
    expect(vec.n).toBe(0);
    indexer.unindex({ type: 'node', id: '1' });
    expect(indexer.isIndexed({ type: 'node', id: '1' })).toBe(false);
  });

  it('memory.embed job embeds pending chunks, deduped and retried when the engine is down', async () => {
    const h = harness();
    for (let i = 0; i < 5; i++) h.memory.indexer.index({ type: 'node', id: String(i) }, `note ${i}`, 1);
    const jobs = h.jobs.list({ type: JOB_TYPES.memoryEmbed });
    expect(jobs).toHaveLength(1); // one debounced job for many index calls
    h.embed.fail = true;
    await h.jobs.drain();
    expect(h.memory.indexer.pendingCount()).toBe(5);
    h.embed.fail = false;
    h.memory.indexer.index({ type: 'node', id: 'x' }, 'one more', 1);
    h.clock.advance(10 * 60_000);
    await h.jobs.drain();
    expect(h.memory.indexer.pendingCount()).toBe(0);
  });

  it('memory writes embed immediately so dedupe sees them', async () => {
    const h = harness();
    const r = await h.memory.writer.write({ text: 'Keeps bees', created_by: 'agent', trust: 'agent' });
    expect(r.op).toBe('create');
    expect(h.memory.indexer.pendingCount()).toBe(0);
    // Embed engine down: exact-match dedupe still works.
    h.embed.fail = true;
    expect((await h.memory.writer.write({ text: 'keeps bees', created_by: 'agent', trust: 'agent' })).op).toBe(
      'reinforce',
    );
    expect((await h.memory.writer.write({ text: 'Keeps chickens', created_by: 'agent', trust: 'agent' })).op).toBe(
      'create',
    );
  });
});

describe('recallFor', () => {
  it('packs memories and out-of-context history with anchors, within budget', async () => {
    const h = harness();
    const { repo, indexer } = h.memory;
    const m = repo.createMemory({
      text: 'Daughter Mia plays violin',
      kind: 'fact',
      created_by: 'agent',
      trust: 'user',
    });
    repo.setProfile('daughter_name', 'Mia', { trust: 'user' });
    const old = addNode(h, {
      thread: 0,
      content: 'Mia has a violin recital on Friday',
      created_at: h.clock.now() - 5 * DAY,
    });
    indexer.index({ type: 'node', id: String(old) }, 'Mia has a violin recital on Friday', h.clock.now() - 5 * DAY);
    // A compaction summary covers everything up to `old`; later nodes are in the active context.
    addNode(h, { thread: 0, role: 'context', kind: 'summary', content: 'summary' });
    h.db.prepare("UPDATE nodes SET covers_from = 1, covers_to = ? WHERE kind = 'summary'").run(old);
    const recent = addNode(h, { thread: 0, content: 'Mia violin lesson moved' });
    indexer.index({ type: 'node', id: String(recent) }, 'Mia violin lesson moved', h.clock.now());
    addContextItem(h, 'ci-9', 'Violin school newsletter: Mia recital', { app_id: 'gmail' });
    indexer.index({ type: 'context_item', id: 'ci-9' }, 'Violin school newsletter: Mia recital', h.clock.now());
    await indexer.embedPending({ limit: 100 });

    const pack = await h.memory.recallFor(0, 'Mia violin', 2000);
    expect(pack.memory_ids).toEqual([m.id]);
    expect(pack.memories.map((i) => i.owner.type).sort()).toEqual(['memory', 'profile']);
    const hist = pack.history.map((i) => i.owner.id);
    expect(hist).toContain(String(old));
    expect(hist).toContain('ci-9');
    expect(hist).not.toContain(String(recent)); // already in the active context
    expect(pack.text).toContain(`[m:${m.id}]`);
    expect(pack.text).toContain(`[n:${old}]`);
    expect(pack.text).toContain('[c:ci-9]');
    expect(pack.text).toContain('via gmail');
    expect(pack.tokens).toBeLessThanOrEqual(2000);

    const tight = await h.memory.recallFor(0, 'Mia violin', 30);
    expect(tight.tokens).toBeLessThanOrEqual(30);
    expect(tight.memories.length + tight.history.length).toBeLessThan(pack.memories.length + pack.history.length);
    expect((await h.memory.recallFor(0, '   ', 500)).text).toBe('');
  });
});

describe('memory tools', () => {
  const byName = (h: ReturnType<typeof harness>) =>
    Object.fromEntries(h.memory.toolProvider.tools({ threadKind: 'main' }).map((t) => [t.name, t]));

  it('search / write / update / retire round-trip', async () => {
    const h = harness();
    const t = byName(h);
    expect(Object.keys(t).sort()).toEqual([
      'insight_revise',
      'insight_write',
      'memory_retire',
      'memory_search',
      'memory_update',
      'memory_write',
      'profile_set',
    ]);
    expect(t.memory_search!.annotations?.readOnlyHint).toBe(true);
    const w = await t.memory_write!.execute(
      { text: 'Sarah Chen prefers oat milk', tags: ['coffee'], entities: [{ kind: 'person', name: 'Sarah Chen' }] },
      toolCtx(),
    );
    const id = (w.data as { id: string }).id;
    expect(w.content).toBe(`Saved memory m:${id}.`);
    const s = await t.memory_search!.execute({ query: 'oat milk' }, toolCtx());
    expect(s.content).toContain(`[m:${id}]`);
    expect(s.citations?.length).toBeGreaterThan(0);
    const u = await t.memory_update!.execute({ id: `m:${id}`, text: 'Sarah Chen now drinks black coffee' }, toolCtx());
    expect(u.content).toMatch(/^Updated: m:/);
    const newId = (u.data as { id: string }).id;
    expect(h.memory.repo.getMemory(id)!.superseded_by).toBe(newId);
    const r = await t.memory_retire!.execute({ id, reason: 'no longer relevant' }, toolCtx());
    expect(r.content).toBe(`Retired m:${newId}.`); // follows the chain to the head
    const bad = await t.memory_write!.execute({ text: '' }, toolCtx());
    expect(bad.isError).toBe(true);
    expect((await t.memory_update!.execute({ id: 'nope', text: 'x' }, toolCtx())).isError).toBe(true);
  });

  it('proactive runs write external-trust rows and cannot touch insights or user rows', async () => {
    const h = harness();
    const t = byName(h);
    const user = h.memory.repo.createMemory({ text: 'Gym at 7am', created_by: 'user', trust: 'user' });
    const proactive = toolCtx({ trigger: 'proactive' });
    const u = await t.memory_update!.execute({ id: user.id, text: 'Gym at 6am' }, proactive);
    expect(u.content).toMatch(/Not allowed to overwrite/);
    expect(h.memory.repo.headMemory(user.id)!.id).toBe(user.id);
    expect((await t.memory_retire!.execute({ id: user.id, reason: 'x' }, proactive)).isError).toBe(true);
    expect((await t.insight_write!.execute({ text: 'x', scope: 'global' }, proactive)).isError).toBe(true);
    const p = await t.profile_set!.execute({ key: 'gym', value: 'Gym X' }, proactive);
    expect(p.content).toMatch(/unverified/);
    expect(h.memory.repo.activeProfileByKey('gym')).toBeUndefined();
    const w = await t.memory_write!.execute({ text: 'Package arriving Thursday' }, proactive);
    const m = h.memory.repo.getMemory((w.data as { id: string }).id)!;
    expect(m.trust).toBe('external');
    expect(m.created_by).toBe('app');
  });

  it('insight_write / insight_revise / profile_set', async () => {
    const h = harness();
    const t = byName(h);
    const iw = await t.insight_write!.execute(
      { text: 'Use 24h time', scope: 'thread', cause_kind: 'feedback' },
      toolCtx({ threadId: 12 }),
    );
    const iid = (iw.data as { id: string }).id;
    expect(h.memory.insights.get(iid)!.scope_ref).toBe('12');
    const rev = await t.insight_revise!.execute({ id: `i:${iid}`, text: 'Use 24h time everywhere' }, toolCtx());
    expect(rev.content).toBe(`Insight i:${iid} revised.`);
    expect(h.memory.insightChanges({}).map((c) => c.op)).toEqual(['create', 'update']);
    const p1 = await t.profile_set!.execute({ key: 'timezone_pref', value: '24h' }, toolCtx());
    expect(p1.content).toBe('Profile timezone_pref set.');
    const p2 = await t.profile_set!.execute({ key: 'timezone_pref', value: '24h' }, toolCtx());
    expect(p2.content).toBe('Profile timezone_pref unchanged.');
  });

  it('tools() builds a provider without registering jobs', () => {
    const h = harness();
    const provider = tools({
      db: h.db,
      bus: h.bus,
      jobs: h.jobs,
      clock: h.clock,
      log: h.memory.ctx.log,
      settings: h.settings,
      config: h.memory.ctx.config,
      chat: h.chat,
      embed: h.embed,
    });
    expect(provider.id).toBe('memory');
    expect(tools({ ...h.memory.ctx, memory: h.memory })).toBe(h.memory.toolProvider);
  });
});

describe('memory HTTP routes', () => {
  it('profile CRUD with ADD-only corrections and hard delete', async () => {
    const h = harness();
    const app = h.memory.routes();
    const created = await app.request('/memory/profile', json({ key: 'home_city', value: 'Leeds' }));
    expect(created.status).toBe(201);
    const entry = (await created.json()) as ProfileEntry;
    expect(entry.trust).toBe('user');
    const list = (await (await app.request('/memory/profile')).json()) as { entries: ProfileEntry[] };
    expect(list.entries).toHaveLength(1);
    const p = await app.request(`/memory/profile/${entry.id}`, patch({ value: 'York' }));
    const next = (await p.json()) as ProfileEntry;
    expect(next.value).toBe('York');
    expect(next.id).not.toBe(entry.id);
    expect(h.memory.repo.getProfile(entry.id)!.superseded_by).toBe(next.id);
    expect((await app.request('/memory/profile/missing')).status).toBe(404);
    const bad = await app.request('/memory/profile', json({ key: '' }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe('validation_error');
    const notJson = await app.request('/memory/profile', { method: 'POST', body: 'nope' });
    expect(notJson.status).toBe(400);
    expect((await app.request(`/memory/profile/${next.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(h.memory.repo.getProfile(entry.id)).toBeUndefined(); // the whole chain
    expect((await app.request(`/memory/profile/${next.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('memory items: create, list, search, patch text vs metadata, tags, delete', async () => {
    const h = harness();
    const app = h.memory.routes();
    const ent = h.memory.entities.resolve({ kind: 'person', name: 'Leo' }).entity;
    const res = await app.request(
      '/memory/items',
      json({ text: 'Leo is allergic to cats', kind: 'fact', tags: ['health'], entity_ids: [ent.id] }),
    );
    expect(res.status).toBe(201);
    const m = (await res.json()) as Memory;
    expect(m.trust).toBe('user');
    expect(m.created_by).toBe('user');
    expect((await app.request('/memory/items', json({ text: 'x', entity_ids: ['nope'] }))).status).toBe(400);
    await app.request('/memory/items', json({ text: 'Leo likes dogs', tags: ['pets'] }));

    const all = (await (await app.request('/memory/items?limit=1')).json()) as { items: Memory[]; next_cursor: string };
    expect(all.items).toHaveLength(1);
    const page2 = (await (await app.request(`/memory/items?limit=1&cursor=${all.next_cursor}`)).json()) as {
      items: Memory[];
      next_cursor: string | null;
    };
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.id).not.toBe(all.items[0]!.id);
    expect(page2.next_cursor).toBeNull();
    const q = (await (await app.request('/memory/items?q=allergic')).json()) as { items: Memory[] };
    expect(q.items.map((i) => i.id)).toEqual([m.id]);
    const tagged = (await (await app.request('/memory/items?tag=pets')).json()) as { items: Memory[] };
    expect(tagged.items.map((i) => i.text)).toEqual(['Leo likes dogs']);
    const tags = (await (await app.request('/memory/tags?prefix=he')).json()) as {
      tags: { tag: string; count: number }[];
    };
    expect(tags.tags).toEqual([{ tag: 'health', count: 1 }]);

    // Metadata-only edits stay in place.
    const meta = (await (
      await app.request(`/memory/items/${m.id}`, patch({ tags: ['health', 'urgent'], importance: 0.9 }))
    ).json()) as Memory;
    expect(meta.id).toBe(m.id);
    expect(meta.tags).toEqual(['health', 'urgent']);
    // Validity edits stay in place too.
    const vf = Date.UTC(2020, 0, 1);
    const valid = (await (await app.request(`/memory/items/${m.id}`, patch({ valid_from: vf }))).json()) as Memory;
    expect(valid.id).toBe(m.id);
    expect(valid.valid_from).toBe(vf);
    // A text edit corrects ADD-only.
    const fixed = (await (
      await app.request(`/memory/items/${m.id}`, patch({ text: 'Leo is allergic to horses' }))
    ).json()) as Memory;
    expect(fixed.id).not.toBe(m.id);
    expect(fixed.valid_from).toBe(vf);
    expect(fixed.tags).toEqual(['health', 'urgent']);
    const old = (await (await app.request(`/memory/items/${m.id}`)).json()) as Memory;
    expect(old.retire_reason).toBe('corrected');
    const withRetired = (await (await app.request('/memory/items?include_retired=true')).json()) as { items: Memory[] };
    expect(withRetired.items).toHaveLength(3);
    expect((await app.request(`/memory/items/${m.id}`, patch({ entity_ids: ['nope'] }))).status).toBe(400);

    expect((await app.request(`/memory/items/${fixed.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(h.memory.repo.getMemory(m.id)).toBeUndefined();
    expect(h.memory.indexer.isIndexed({ type: 'memory', id: m.id })).toBe(false);
    expect((await app.request(`/memory/items/${m.id}`)).status).toBe(404);
  });

  it('insights, custom instructions and entities', async () => {
    const h = harness();
    const app = h.memory.routes();
    const i = h.memory.insights.create({ text: 'Be concise', scope: 'global' }, { kind: 'feedback' });
    const list = (await (await app.request('/memory/insights')).json()) as { insights: { id: string }[] };
    expect(list.insights.map((x) => x.id)).toEqual([i.id]);
    const up = await app.request(`/memory/insights/${i.id}`, patch({ text: 'Be concise, use lists' }));
    expect(((await up.json()) as { text: string }).text).toBe('Be concise, use lists');
    expect(h.memory.insightChanges({}).at(-1)!.cause_kind).toBe('user_edit');
    expect((await app.request(`/memory/insights/${i.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await app.request(`/memory/insights/${i.id}`, patch({ text: 'again' }))).status).toBe(409);
    expect(
      ((await (await app.request('/memory/insights?include_retired=true')).json()) as { insights: unknown[] }).insights,
    ).toHaveLength(1);
    expect(((await (await app.request('/memory/insights')).json()) as { insights: unknown[] }).insights).toHaveLength(
      0,
    );

    const ci = await app.request('/memory/custom-instructions', { ...json({ text: 'Call me Dana.' }), method: 'PUT' });
    expect(((await ci.json()) as { text: string }).text).toBe('Call me Dana.');
    expect(h.events.some((e) => e.type === 'memory.changed' && JSON.stringify(e).includes('custom_instructions'))).toBe(
      true,
    );
    expect(((await (await app.request('/memory/custom-instructions')).json()) as { text: string }).text).toBe(
      'Call me Dana.',
    );

    const w = await h.memory.writer.write({
      text: 'Leo Park runs the climbing club',
      created_by: 'agent',
      trust: 'agent',
      entities: [{ kind: 'person', name: 'Leo Park' }],
    });
    const ents = (await (await app.request('/memory/entities?q=leo')).json()) as {
      entities: { id: string; name: string }[];
    };
    expect(ents.entities.map((e) => e.name)).toEqual(['Leo Park']);
    const one = (await (await app.request(`/memory/entities/${ents.entities[0]!.id}`)).json()) as {
      links: { target_id: string }[];
      memories?: Memory[];
    };
    expect(one.links.map((l) => l.target_id)).toContain(w.memory!.id);
    expect(one.memories?.map((m) => m.id)).toContain(w.memory!.id);
    expect((await app.request('/memory/entities/nope')).status).toBe(404);
  });

  it('http() mounts the same routes from deps', async () => {
    const h = harness();
    const app = http({ ...h.memory.ctx, memory: h.memory });
    expect((await app.request('/memory/profile')).status).toBe(200);
  });
});

describe('captions', () => {
  it('captions an image attachment on the worker slot and indexes it', async () => {
    const sha = 'a'.repeat(64);
    const reads: string[] = [];
    const h = harness({
      readBlob: async (s) => {
        reads.push(s);
        return Buffer.from('png-bytes');
      },
    });
    h.db
      .prepare(
        "INSERT INTO attachments(id, mime, bytes, filename, created_at) VALUES (?, 'image/png', 9, 'beach.png', ?)",
      )
      .run(sha, h.clock.now());
    h.chat.on(
      (c) => c.system.includes('caption images'),
      (c) => {
        expect(c.user).toContain('File name: beach.png');
        expect(c.user).toContain('[image]');
        return 'A sandy beach at sunset with two surfboards.';
      },
    );
    h.jobs.enqueue(JOB_TYPES.captionImage, { attachment_id: sha });
    await h.jobs.drain();
    expect(reads).toEqual([sha]);
    const row = h.db.prepare('SELECT caption FROM attachments WHERE id = ?').get(sha) as { caption: string };
    expect(row.caption).toBe('A sandy beach at sunset with two surfboards.');
    expect(h.memory.indexer.isIndexed({ type: 'caption', id: sha })).toBe(true);
    expect(h.chat.calls[0]!.req.messages[1]!.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'image_url' })]),
    );
    // Already captioned: no second model call.
    await h.memory.captioner.caption(sha);
    expect(h.chat.calls).toHaveLength(1);
  });

  it('skips non-images and fails permanently for unknown attachments', async () => {
    const h = harness({ readBlob: async () => Buffer.from('') });
    const sha = 'b'.repeat(64);
    h.db
      .prepare("INSERT INTO attachments(id, mime, bytes, created_at) VALUES (?, 'application/pdf', 9, ?)")
      .run(sha, h.clock.now());
    expect(await h.memory.captioner.caption(sha)).toBeNull();
    await expect(h.memory.captioner.caption('c'.repeat(64))).rejects.toThrow(/not found/);
    expect(blobPath('/data', sha)).toMatch(/bb\/bb\/b{64}$/);
  });
});
