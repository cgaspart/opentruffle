import { describe, expect, it } from 'vitest';
import { mmrSelect, recencyDecay, rrf, trustBoost, typeBoost } from '../src/retrieve.js';
import { addContextItem, addNode, DAY, fakeRerank, harness, indexNow } from './helpers.js';

describe('fusion helpers', () => {
  it('rrf uses k=60 and ignores missing ranks', () => {
    expect(rrf(1)).toBeCloseTo(1 / 61);
    expect(rrf(undefined)).toBe(0);
  });

  it('typeBoost, trustBoost and recencyDecay follow §4.6', () => {
    expect(typeBoost('profile')).toBeGreaterThan(typeBoost('node'));
    expect(typeBoost('memory', 'preference')).toBeGreaterThan(typeBoost('memory', 'episode'));
    expect(trustBoost('user')).toBeGreaterThan(trustBoost('external'));
    const now = Date.UTC(2026, 0, 1);
    expect(recencyDecay(now, now)).toBeCloseTo(1);
    expect(recencyDecay(now - 45 * DAY, now)).toBeCloseTo(0.5);
    expect(recencyDecay(now - 90 * DAY, now)).toBeCloseTo(0.25);
    expect(recencyDecay(null, now)).toBe(1);
  });

  it('mmrSelect trades relevance for diversity', () => {
    const items = [
      { id: 'a', s: 1, v: 0 },
      { id: 'a2', s: 0.99, v: 0 },
      { id: 'b', s: 0.8, v: 1 },
    ];
    const sim = (x: { v: number }, y: { v: number }) => (x.v === y.v ? 1 : 0);
    const picked = mmrSelect(items, (x) => x.s, sim, 2, 0.7).map((x) => x.id);
    expect(picked).toEqual(['a', 'b']);
    const greedy = mmrSelect(items, (x) => x.s, sim, 2, 1).map((x) => x.id);
    expect(greedy).toEqual(['a', 'a2']);
  });
});

describe('hybrid retrieval', () => {
  it('fuses lexical and semantic legs and filters retired memories', async () => {
    const h = harness();
    const { repo, indexer, retriever } = h.memory;
    const keep = repo.createMemory({ text: 'Sam is allergic to peanuts', created_by: 'agent', trust: 'user' });
    repo.createMemory({ text: 'The project deadline is Friday', created_by: 'agent', trust: 'user' });
    const gone = repo.createMemory({ text: 'Sam is allergic to shellfish', created_by: 'agent', trust: 'user' });
    repo.retireMemory(gone.id, 'deleted', { retract: true });
    await indexer.embedPending({ limit: 100 });

    const { items, debug } = await retriever.searchDetailed('what is Sam allergic to', {});
    const ids = items.map((i) => i.owner.id);
    expect(ids[0]).toBe(keep.id);
    expect(ids).not.toContain(gone.id);
    expect(debug.legs.lexical).toBeGreaterThan(0);
    expect(debug.legs.semantic).toBeGreaterThan(0);
    expect(debug.reranked).toBe(false);
    expect(items[0]!.citation).toBeDefined();
  });

  it('semantic leg still works when the vector leg is disabled or embeds fail', async () => {
    const h = harness();
    const { repo, indexer, retriever } = h.memory;
    repo.createMemory({ text: 'Favourite colour is green', created_by: 'agent', trust: 'user' });
    await indexer.embedPending({ limit: 100 });
    h.embed.fail = true;
    const { items, debug } = await retriever.searchDetailed('favourite colour', {});
    expect(items.length).toBe(1);
    expect(debug.legs.semantic).toBe(0);
    const off = await retriever.searchDetailed('favourite colour', { vector: false });
    expect(off.items.length).toBe(1);
  });

  it('reranks the fused top-K and blends the cross-encoder score', async () => {
    const rerank = fakeRerank((_q, d) => (d.includes('oat milk') ? 0.98 : 0.05));
    const h = harness({ rerank });
    const { repo, indexer, retriever } = h.memory;
    // Lexically the first text matches the query better; the reranker prefers the second.
    repo.createMemory({ text: 'coffee coffee order coffee notes', created_by: 'agent', trust: 'user' });
    const right = repo.createMemory({
      text: 'Usual coffee order: flat white with oat milk',
      created_by: 'agent',
      trust: 'user',
    });
    await indexer.embedPending({ limit: 100 });
    const { items, debug } = await retriever.searchDetailed('coffee order', {});
    expect(debug.reranked).toBe(true);
    expect(rerank.calls).toHaveLength(1);
    expect(rerank.calls[0]!.query).toBe('coffee order');
    expect(items[0]!.owner.id).toBe(right.id);

    const skipped = await retriever.searchDetailed('coffee order', { rerank: false });
    expect(skipped.debug.reranked).toBe(false);
    expect(rerank.calls).toHaveLength(1);
  });

  it('falls back to the fused ranking when the reranker errors or times out', async () => {
    const rerank = fakeRerank(() => 0.5);
    rerank.fail = true;
    const h = harness({ rerank });
    const { repo, indexer, retriever } = h.memory;
    repo.createMemory({ text: 'Bike is a red Brompton', created_by: 'agent', trust: 'user' });
    repo.createMemory({ text: 'Bike lock code is kept in the vault', created_by: 'agent', trust: 'user' });
    await indexer.embedPending({ limit: 100 });
    const failed = await retriever.searchDetailed('bike', {});
    expect(failed.debug.reranked).toBe(false);
    expect(failed.items).toHaveLength(2);

    rerank.fail = false;
    rerank.delayMs = 5_000;
    const ac = new AbortController();
    const p = retriever.searchDetailed('bike lock', {}, { signal: ac.signal });
    ac.abort();
    const aborted = await p;
    expect(aborted.debug.reranked).toBe(false);
    expect(aborted.items.length).toBeGreaterThan(0);
  });

  it('MMR drops near-duplicates in favour of diverse results', async () => {
    const h = harness();
    const { indexer, retriever } = h.memory;
    const a = addNode(h, { content: 'Tokyo trip flights booked for March' });
    const b = addNode(h, { content: 'Tokyo trip flights booked for March!' });
    const c = addNode(h, { content: 'Tokyo trip hotel near Shibuya station' });
    for (const [id, t] of [
      [a, 'Tokyo trip flights booked for March'],
      [b, 'Tokyo trip flights booked for March!'],
      [c, 'Tokyo trip hotel near Shibuya station'],
    ] as const)
      indexer.index({ type: 'node', id: String(id) }, t, h.clock.now());
    await indexer.embedPending({ limit: 100 });
    const items = await retriever.search('Tokyo trip', { limit: 2 });
    const ids = items.map((i) => i.owner.id);
    expect(ids).toContain(String(c));
    expect(ids.filter((x) => x === String(a) || x === String(b))).toHaveLength(1);
  });

  it('entity-graph leg surfaces memories linked to an entity mentioned in the query', async () => {
    const h = harness();
    const { writer, indexer, retriever } = h.memory;
    const res = await writer.write({
      text: 'Weekly sync moved to Thursdays',
      created_by: 'agent',
      trust: 'user',
      entities: [{ kind: 'person', name: 'Priya Raman', aliases: ['Priya'] }],
    });
    await indexer.embedPending({ limit: 100 });
    h.embed.fail = true; // no semantic help: only the graph leg can connect "Priya" to the memory
    const { items, debug } = await retriever.searchDetailed('anything about Priya', { types: ['memory'] });
    expect(debug.legs.graph).toBeGreaterThan(0);
    expect(items.map((i) => i.owner.id)).toContain(res.memory!.id);
  });

  it('temporal leg scopes results to the parsed window', async () => {
    const h = harness({ timezone: 'UTC' });
    const { indexer, retriever } = h.memory;
    const now = h.clock.now();
    const old = addNode(h, { content: 'Dinner at the Thai place', occurred_at: now - 20 * DAY });
    const recent = addNode(h, { content: 'Dinner at the pizza place', occurred_at: now - 1 * DAY });
    indexer.index({ type: 'node', id: String(old) }, 'Dinner at the Thai place', now - 20 * DAY);
    indexer.index({ type: 'node', id: String(recent) }, 'Dinner at the pizza place', now - 1 * DAY);
    await indexer.embedPending({ limit: 100 });
    const { items, debug } = await retriever.searchDetailed('dinner yesterday', {});
    expect(debug.window.from).toBeDefined();
    expect(debug.legs.temporal).toBeGreaterThan(0);
    expect(items.map((i) => i.owner.id)).toEqual([String(recent)]);
  });

  it('packs results into budget_tokens and honours types / kinds / tags filters', async () => {
    const h = harness();
    const { repo, indexer, retriever } = h.memory;
    repo.createMemory({
      text: 'Gym on Mondays',
      kind: 'decision',
      tags: ['health'],
      created_by: 'agent',
      trust: 'user',
    });
    repo.createMemory({ text: 'Gym membership renews in May', kind: 'fact', created_by: 'agent', trust: 'user' });
    repo.setProfile('gym', "Gold's Gym downtown", { trust: 'user' });
    await indexer.embedPending({ limit: 100 });
    const kinds = await retriever.search('gym', { kinds: ['decision'], types: ['memory'] });
    expect(kinds.map((i) => i.text)).toEqual(['Gym on Mondays']);
    const tags = await retriever.search('gym', { tags: ['health'] });
    expect(tags.map((i) => i.text)).toEqual(['Gym on Mondays']);
    const profiles = await retriever.search('gym', { types: ['profile'] });
    expect(profiles).toHaveLength(1);
    const tiny = await retriever.search('gym', { budget_tokens: 6 });
    expect(tiny.length).toBeLessThan(3);
    expect(tiny.reduce((n, i) => n + Math.ceil(i.text.length / 4), 0)).toBeLessThanOrEqual(6);
  });

  it('indexes nodes via the embed job and searches context items', async () => {
    const h = harness();
    const { retriever, indexer } = h.memory;
    addContextItem(h, 'ci-1', 'Email from landlord about the boiler repair');
    await indexNow(h, 'context_item', 'ci-1', 'Email from landlord about the boiler repair');
    expect(indexer.pendingCount()).toBe(0);
    const items = await retriever.search('boiler repair', {});
    expect(items[0]!.owner).toEqual({ type: 'context_item', id: 'ci-1' });
  });
});
