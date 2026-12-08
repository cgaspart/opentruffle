import { describe, expect, it } from 'vitest';
import { TrustBlockedError } from '../src/repo.js';
import { DAY, entryOf, harness } from './helpers.js';

describe('bi-temporal memories', () => {
  it('superseding closes the old row at the event time and links the chain', () => {
    const h = harness();
    const { repo } = h.memory;
    const t0 = h.clock.now();
    const a = repo.createMemory({ text: 'Lives in Leeds', created_by: 'agent', trust: 'user' });
    h.clock.advance(10 * DAY);
    const moved = t0 + 5 * DAY;
    const b = repo.supersedeMemory(
      a.id,
      { text: 'Lives in Bristol', created_by: 'agent', trust: 'user' },
      { eventTs: moved },
    );
    const old = repo.getMemory(a.id)!;
    expect(old.valid_from).toBe(t0);
    expect(old.valid_to).toBe(moved);
    expect(old.retired_at).toBe(h.clock.now());
    expect(old.superseded_by).toBe(b.id);
    expect(old.retire_reason).toBe('superseded');
    expect(b.valid_from).toBe(moved);
    expect(b.valid_to).toBeNull();
    expect(repo.headMemory(a.id)!.id).toBe(b.id);
    expect(repo.activeMemories().map((m) => m.id)).toEqual([b.id]);
    // Retire/update events for the bus.
    expect(h.events.filter((e) => e.type === 'memory.changed').length).toBeGreaterThanOrEqual(3);
  });

  it('as_of queries return the fact valid at that time, with a validity marker', async () => {
    const h = harness();
    const { repo, indexer, retriever } = h.memory;
    const t0 = h.clock.now();
    const a = repo.createMemory({ text: 'Works at Acme as an engineer', created_by: 'agent', trust: 'user' });
    h.clock.advance(30 * DAY);
    const b = repo.supersedeMemory(a.id, { text: 'Works at Globex as a manager', created_by: 'agent', trust: 'user' });
    await indexer.embedPending({ limit: 100 });

    const current = await retriever.search('where does the user work', { types: ['memory'] });
    expect(current.map((i) => i.owner.id)).toEqual([b.id]);
    expect(current[0]!.text).toBe('Works at Globex as a manager');

    const past = await retriever.search('where does the user work', { types: ['memory'], as_of: t0 + DAY });
    expect(past.map((i) => i.owner.id)).toEqual([a.id]);
    expect(past[0]!.text).toMatch(/^Works at Acme as an engineer \[\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}\]$/);
    expect(past[0]!.valid_to).toBe(t0 + 30 * DAY);

    const both = await retriever.search('works at', { types: ['memory'], include_historical: true });
    expect(new Set(both.map((i) => i.owner.id))).toEqual(new Set([a.id, b.id]));
  });

  it('natural-language "as of" and past windows include historical rows', async () => {
    const h = harness({ timezone: 'UTC' });
    const { repo, indexer, retriever } = h.memory;
    const a = repo.createMemory({
      text: 'Car is a blue Golf',
      created_by: 'agent',
      trust: 'user',
      valid_from: Date.UTC(2024, 0, 1),
    });
    repo.supersedeMemory(
      a.id,
      { text: 'Car is a white Tesla', created_by: 'agent', trust: 'user' },
      { eventTs: Date.UTC(2026, 5, 1) },
    );
    await indexer.embedPending({ limit: 100 });
    const { items, debug } = await retriever.searchDetailed('what car did I have as of 2025-03-01', {
      types: ['memory'],
    });
    expect(debug.window.asOf).toBe(Date.UTC(2025, 2, 2) - 1); // end of that day
    expect(debug.window.historical).toBe(true);
    expect(items.map((i) => i.owner.id)).toEqual([a.id]);
    const win = await retriever.searchDetailed('car in 2025', { types: ['memory'] });
    expect(win.items.map((i) => i.owner.id)).toEqual([a.id]);
  });

  it('corrected and retracted rows are never served, even historically', async () => {
    const h = harness();
    const { repo, indexer, retriever } = h.memory;
    const t0 = h.clock.now();
    const wrong = repo.createMemory({ text: 'Birthday is on 3 May', created_by: 'agent', trust: 'agent' });
    h.clock.advance(DAY);
    const right = repo.supersedeMemory(
      wrong.id,
      { text: 'Birthday is on 5 May', created_by: 'user', trust: 'user' },
      { reason: 'corrected' },
    );
    expect(right.valid_from).toBe(t0); // a correction restates the same interval
    expect(repo.getMemory(wrong.id)!.retire_reason).toBe('corrected');
    const bogus = repo.createMemory({ text: 'Birthday party planned at the zoo', created_by: 'agent', trust: 'agent' });
    repo.retireMemory(bogus.id, 'incorrect', { retract: true });
    expect(repo.getMemory(bogus.id)!.valid_to).toBeNull();
    await indexer.embedPending({ limit: 100 });

    for (const opts of [{ as_of: t0 + 1000 }, { include_historical: true }, {}]) {
      const ids = (await retriever.search('birthday', { types: ['memory'], ...opts })).map((i) => i.owner.id);
      expect(ids).toContain(right.id);
      expect(ids).not.toContain(wrong.id);
      expect(ids).not.toContain(bogus.id);
    }
  });

  it('a plain retire closes validity and stays queryable historically', async () => {
    const h = harness();
    const { repo, indexer, retriever } = h.memory;
    const t0 = h.clock.now();
    const m = repo.createMemory({ text: 'Training for the marathon', created_by: 'agent', trust: 'agent' });
    h.clock.advance(20 * DAY);
    repo.retireMemory(m.id, 'expired');
    expect(repo.getMemory(m.id)!.valid_to).toBe(t0 + 20 * DAY);
    await indexer.embedPending({ limit: 100 });
    expect(await retriever.search('marathon training', { types: ['memory'] })).toHaveLength(0);
    const past = await retriever.search('marathon training', { types: ['memory'], as_of: t0 + DAY });
    expect(past.map((i) => i.owner.id)).toEqual([m.id]);
  });

  it('profile entries supersede ADD-only and answer as_of queries', async () => {
    const h = harness();
    const { repo, indexer, retriever } = h.memory;
    const t0 = h.clock.now();
    const first = repo.setProfile('employer', 'Acme', { trust: 'user' });
    expect(first.op).toBe('create');
    h.clock.advance(10 * DAY);
    const again = repo.setProfile('Employer', 'acme', { trust: 'agent' });
    expect(again.op).toBe('reinforce');
    const second = repo.setProfile('employer', 'Globex', { trust: 'agent' });
    expect(second.op).toBe('update');
    expect(repo.activeProfile().map((p) => p.value)).toEqual(['Globex']);
    const old = repo.getProfile(entryOf(first).id)!;
    expect(old.superseded_by).toBe(entryOf(second).id);
    expect(old.valid_to).toBe(h.clock.now());
    await indexer.embedPending({ limit: 100 });
    const past = await retriever.search('employer', { types: ['profile'], as_of: t0 + DAY });
    expect(past.map((i) => i.owner.id)).toEqual([entryOf(first).id]);
    expect(past[0]!.text).toContain('employer: Acme [');
  });

  it('the trust gate stops external sources overwriting user/agent rows', () => {
    const h = harness();
    const { repo } = h.memory;
    const m = repo.createMemory({ text: 'Prefers aisle seats', created_by: 'user', trust: 'user' });
    expect(() =>
      repo.supersedeMemory(m.id, { text: 'Prefers window seats', created_by: 'app', trust: 'external' }),
    ).toThrow(TrustBlockedError);
    expect(repo.headMemory(m.id)!.id).toBe(m.id);
    const ext = repo.createMemory({ text: 'Flight BA117 departs 9am', created_by: 'app', trust: 'external' });
    const next = repo.supersedeMemory(ext.id, {
      text: 'Flight BA117 departs 10am',
      created_by: 'app',
      trust: 'external',
    });
    expect(next.trust).toBe('external');
  });
});

describe('insightsAsOf', () => {
  it('reconstructs insight text at any past time from insight_changes', () => {
    const h = harness();
    const { insights } = h.memory;
    const t1 = h.clock.now();
    const a = insights.create({ text: 'Keep replies short', scope: 'global' }, { kind: 'feedback', nodeIds: [1] });
    h.clock.advance(DAY);
    const t2 = h.clock.now();
    insights.update(a.id, { text: 'Keep replies short and use bullets' }, { kind: 'feedback', nodeIds: [2] });
    h.clock.advance(DAY);
    const t3 = h.clock.now();
    const b = insights.create(
      { text: 'Never schedule before 9am', scope: 'thread', scope_ref: '7' },
      { kind: 'correction', nodeIds: [] },
    );
    h.clock.advance(DAY);
    const t4 = h.clock.now();
    insights.retire(a.id, { kind: 'user_edit', nodeIds: [] });

    expect(h.memory.insightsAsOf(t1 - 1)).toEqual([]);
    expect(h.memory.insightsAsOf(t1).map((i) => i.text)).toEqual(['Keep replies short']);
    expect(h.memory.insightsAsOf(t2 - 1).map((i) => i.text)).toEqual(['Keep replies short']);
    expect(h.memory.insightsAsOf(t2).map((i) => i.text)).toEqual(['Keep replies short and use bullets']);
    expect(
      h.memory
        .insightsAsOf(t3)
        .map((i) => i.text)
        .sort(),
    ).toEqual(['Keep replies short and use bullets', 'Never schedule before 9am']);
    expect(h.memory.insightsAsOf(t3, 'thread').map((i) => i.id)).toEqual([b.id]);
    expect(h.memory.insightsAsOf(t4).map((i) => i.id)).toEqual([b.id]);
    const asOfT2 = h.memory.insightsAsOf(t2)[0]!;
    expect(asOfT2.updated_at).toBe(t2);
    expect(asOfT2.retired_at).toBeNull();

    // The live table reflects the latest state.
    expect(insights.get(a.id)!.retired_at).toBe(t4);
  });

  it('several changes in the same millisecond resolve to the last one', () => {
    const h = harness();
    const { insights } = h.memory;
    const a = insights.create({ text: 'v1', scope: 'global' }, { kind: 'observation', nodeIds: [] });
    insights.update(a.id, { text: 'v2' }, { kind: 'observation', nodeIds: [] });
    insights.update(a.id, { text: 'v3' }, { kind: 'observation', nodeIds: [] });
    expect(h.memory.insightsAsOf(h.clock.now()).map((i) => i.text)).toEqual(['v3']);
  });

  it('insightChanges / markDreamed feed Dream datagen', () => {
    const h = harness();
    const { insights } = h.memory;
    const a = insights.create({ text: 'Use metric units', scope: 'global' }, { kind: 'feedback', nodeIds: [4] });
    h.clock.advance(1000);
    insights.update(a.id, { text: 'Use metric units except for miles' }, { kind: 'correction', nodeIds: [5] });
    const all = h.memory.insightChanges({ undreamed: true });
    expect(all.map((c) => c.op)).toEqual(['create', 'update']);
    expect(all[1]!.before_text).toBe('Use metric units');
    expect(all[1]!.after_text).toBe('Use metric units except for miles');
    expect(all[1]!.cause_node_ids).toEqual([5]);
    h.memory.markDreamed([all[0]!.id], 'dream-1');
    const rest = h.memory.insightChanges({ undreamed: true });
    expect(rest.map((c) => c.id)).toEqual([all[1]!.id]);
    expect(h.memory.insightChanges({ since: h.clock.now() }).map((c) => c.op)).toEqual(['update']);
  });

  it('GET /memory/items?as_of lists the versions that held then and echoes the instant', async () => {
    const h = harness();
    const { repo } = h.memory;
    const app = h.memory.routes();
    const t0 = h.clock.now();
    const a = repo.createMemory({ text: 'Lives in Leeds', created_by: 'agent', trust: 'user' });
    const wrong = repo.createMemory({ text: 'Has a cat', created_by: 'agent', trust: 'user' });
    h.clock.advance(10 * DAY);
    const b = repo.supersedeMemory(
      a.id,
      { text: 'Lives in Bristol', created_by: 'agent', trust: 'user' },
      { eventTs: t0 + 5 * DAY },
    );
    // A correction: the old row never held, at any time.
    const fixed = repo.supersedeMemory(
      wrong.id,
      { text: 'Has a dog', created_by: 'agent', trust: 'user' },
      { reason: 'corrected' },
    );
    const list = async (qs: string) =>
      (await (await app.request(`/memory/items?${qs}`)).json()) as { items: { id: string }[]; as_of?: number };

    const early = await list(`as_of=${t0 + 2 * DAY}`);
    expect(early.as_of).toBe(t0 + 2 * DAY);
    expect(early.items.map((m) => m.id).sort()).toEqual([a.id, fixed.id].sort());
    const late = await list(`as_of=${t0 + 7 * DAY}`);
    expect(late.items.map((m) => m.id).sort()).toEqual([b.id, fixed.id].sort());
    expect((await list(`as_of=${t0 - DAY}`)).items).toEqual([]);
    // Without as_of: no echo, the usual current list.
    const current = await list('');
    expect(current.as_of).toBeUndefined();
    expect(current.items.map((m) => m.id).sort()).toEqual([b.id, fixed.id].sort());
    expect((await app.request('/memory/items?as_of=-5')).status).toBe(400);
  });
});
