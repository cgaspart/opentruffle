import { type ChatResult, JOB_TYPES } from '@opentruffle/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  CLUSTER_LABEL_SYSTEM,
  createLabeller,
  INLINE_FALLBACK_MAX_ITEMS,
  inlineRunner,
  type ProjectionRunner,
  ProjectionStartError,
} from '../src/index.js';
import { harness, seedTopics } from './helpers.js';

// Projection and clustering are CPU-bound; leave headroom when the whole workspace runs at once.
vi.setConfig({ testTimeout: 30_000 });

const labelCalls = (h: ReturnType<typeof harness>) => h.chat.calls.filter((c) => c.system === CLUSTER_LABEL_SYSTEM);

/** Topic of every item in each top-level cluster of a view. */
function topicsByCluster(h: ReturnType<typeof harness>, view: 'all' | 'now') {
  const out = new Map<string, Set<string>>();
  for (const c of h.map.repo.clusters(view).filter((c) => c.depth === 0)) {
    const { items } = h.map.repo.clusterItems(c, 0, 1000);
    out.set(c.id, new Set(items.map((i) => i.item_id.split('-')[1]!)));
  }
  return out;
}

describe('map rebuild', () => {
  it('projects, clusters and labels every item, then announces the epoch', async () => {
    const h = harness();
    seedTopics(h, { recent: ['lisbon', 'garden'] });
    const r = await h.map.rebuildNow({ full: true });

    expect(r).toMatchObject({ epoch: 1, full: true, items: 72 });
    const top = h.map.repo.clusters('all').filter((c) => c.depth === 0);
    expect(top.length).toBeGreaterThanOrEqual(4);
    expect(top.length).toBeLessThanOrEqual(12);
    // Disjoint vocabularies: every island is one topic.
    for (const topics of topicsByCluster(h, 'all').values()) expect(topics.size).toBe(1);
    expect(new Set([...topicsByCluster(h, 'all').values()].map((s) => [...s][0])).size).toBe(6);

    // Every item has coordinates, a depth and a cluster path ending in an existing leaf.
    const points = h.map.repo.points('all');
    expect(points).toHaveLength(72);
    const ids = new Set(h.map.repo.clusters('all').map((c) => c.id));
    for (const [, x, y, leaf] of points) {
      expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
      expect(ids.has(leaf!)).toBe(true);
    }
    const item = h.map.repo.items([points[0]![0]])[0]!;
    expect(item.z).toBeGreaterThanOrEqual(0);
    expect(item.z).toBeLessThanOrEqual(1);

    // Labels: core model on slot 3, json_schema, ≤ 4 words.
    const calls = labelCalls(h);
    // One call per labelled cluster; `now` clusters matching an `all` cluster reuse its label.
    expect(calls.length).toBe(r.labelled);
    expect(r.labelled).toBeGreaterThanOrEqual(h.map.repo.clusters('all').length);
    expect(calls.every((c) => c.slot === 3 && c.req.response_format?.type === 'json_schema')).toBe(true);
    expect(calls[0]!.user).toContain('Representative titles:');
    expect(calls[0]!.user.split('\n').filter((l) => l.startsWith('- ')).length).toBeLessThanOrEqual(12);
    for (const c of h.map.repo.clusters('all')) {
      expect(c.label.split(' ').length).toBeLessThanOrEqual(4);
      expect(c.label_source).toBe('llm');
    }

    const updated = h.events.filter((e) => e.type === 'map.updated').map((e) => e.payload);
    expect(updated).toEqual([
      { view: 'all', epoch: 1, full: true },
      { view: 'now', epoch: 1, full: true },
    ]);
    expect(h.map.repo.state('all')).toMatchObject({ epoch: 1, items: 72, full: true });
  });

  it('now view: only the last 7 days, clustered separately with depth ≤ 2', async () => {
    const h = harness();
    seedTopics(h, { recent: ['lisbon', 'garden'] });
    await h.map.rebuildNow({ full: true });
    const now = h.map.repo.points('now');
    expect(now).toHaveLength(24);
    for (const [id] of now) expect(id).toMatch(/^mem:m-(lisbon|garden)-/);
    const clusters = h.map.repo.clusters('now');
    expect(clusters.length).toBeGreaterThan(0);
    expect(Math.max(...clusters.map((c) => c.depth))).toBeLessThanOrEqual(2);
    const nowIds = new Set(clusters.map((c) => c.id));
    for (const c of h.map.repo.clusters('all')) expect(nowIds.has(c.id)).toBe(false);
    // A now-view item reports its now path; the same item in `all` reports the all path.
    const [id] = now[0]!;
    const inNow = h.map.repo.items([id], 'now')[0]!;
    const inAll = h.map.repo.items([id], 'all')[0]!;
    expect(inNow.cluster_path).not.toBe(inAll.cluster_path);
    expect(nowIds.has(inNow.cluster_path!.split('/')[0]!)).toBe(true);
    expect(h.map.repo.state('now')).toMatchObject({ items: 24 });
  });

  it('keeps cluster ids and labels across epochs (Hungarian matching), labelling only new clusters', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance', 'fitness'] });
    await h.map.rebuildNow({ full: true });
    const before = new Map(h.map.repo.clusters('all').map((c) => [c.id, c]));
    const callsBefore = labelCalls(h).length;
    const coordsBefore = new Map(h.map.repo.points('all').map((p) => [p[0], [p[1], p[2]]]));

    // Same data again: same ids, same labels, no new label calls, layout kept stable.
    const r2 = await h.map.rebuildNow({ full: true });
    expect(r2.epoch).toBe(2);
    expect(r2.labelled).toBe(0);
    expect(labelCalls(h).length).toBe(callsBefore);
    const after = h.map.repo.clusters('all');
    expect(after.map((c) => c.id).sort()).toEqual([...before.keys()].sort());
    for (const c of after) {
      expect(c.label).toBe(before.get(c.id)!.label);
      expect(c.epoch).toBe(2);
      expect(c.created_epoch).toBe(1);
    }
    let drift = 0;
    let extent = 0;
    for (const [id, x, y] of h.map.repo.points('all')) {
      const [px, py] = coordsBefore.get(id)!;
      drift = Math.max(drift, Math.hypot(x - px!, y - py!));
      extent = Math.max(extent, Math.abs(px!), Math.abs(py!));
    }
    expect(drift).toBeLessThan(extent * 0.5);

    // A new topic appears: existing islands keep id and label; only the new one is labelled.
    h.chat.reply = () => ({ label: 'Sourdough Baking' });
    seedTopics(h, { topics: ['kitchen'], seed: 99 });
    const r3 = await h.map.rebuildNow({ full: true });
    const top3 = h.map.repo.clusters('all').filter((c) => c.depth === 0);
    const kept = top3.filter((c) => before.has(c.id));
    expect(kept.length).toBe([...before.values()].filter((c) => c.depth === 0).length);
    for (const c of kept) expect(c.label).toBe(before.get(c.id)!.label);
    const fresh = top3.filter((c) => !before.has(c.id));
    expect(fresh.map((c) => c.label)).toEqual(['Sourdough Baking']);
    expect(fresh[0]!.created_epoch).toBe(3);
    expect(r3.labelled).toBe(1);
  });

  it('is deterministic: the same data gives the same clusters and layout', async () => {
    const a = harness();
    const b = harness();
    seedTopics(a, {});
    seedTopics(b, {});
    await a.map.rebuildNow({ full: true });
    await b.map.rebuildNow({ full: true });
    // Cluster ids are freshly generated per database; everything else is identical.
    const strip = (h: typeof a) => h.map.repo.points('all').map((p) => [p[0], p[1], p[2], p[4]]);
    expect(strip(a)).toEqual(strip(b));
    const membership = (h: typeof a) =>
      h.map.repo
        .clusters('all')
        .map((c) =>
          h.map.repo
            .clusterItems(c, 0, 1000)
            .items.map((i) => i.id)
            .sort()
            .join(','),
        )
        .sort();
    expect(membership(a)).toEqual(membership(b));
  });

  it('incremental rebuilds keep previous coordinates and place new items near their neighbours', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'] });
    await h.map.rebuildNow({ full: true });
    const before = new Map(h.map.repo.points('all').map((p) => [p[0], p]));
    seedTopics(h, { topics: ['lisbon'], perTopic: 2, seed: 5, prefix: 'new' });
    const r = await h.map.rebuildNow({ full: false });
    expect(r.full).toBe(false);
    const after = h.map.repo.points('all');
    for (const p of after) {
      const b = before.get(p[0]);
      if (b) expect([p[1], p[2]]).toEqual([b[1], b[2]]);
    }
    // New Lisbon items land next to the Lisbon island.
    const lisbon = after.filter((p) => p[0].startsWith('mem:m-lisbon-'));
    const cx = lisbon.reduce((s, p) => s + p[1], 0) / lisbon.length;
    const cy = lisbon.reduce((s, p) => s + p[2], 0) / lisbon.length;
    const others = after.filter((p) => p[0].startsWith('mem:m-wedding-'));
    const ox = others.reduce((s, p) => s + p[1], 0) / others.length;
    const oy = others.reduce((s, p) => s + p[2], 0) / others.length;
    for (const p of after.filter((p) => p[0].startsWith('mem:new-lisbon-'))) {
      expect(Math.hypot(p[1] - cx, p[2] - cy)).toBeLessThan(Math.hypot(p[1] - ox, p[2] - oy));
    }
    expect(h.events.filter((e) => e.type === 'map.updated').at(-1)!.payload).toMatchObject({ full: false });
  });

  it('first rebuild is full even when asked for incremental; retired memories leave the map', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'] });
    expect((await h.map.rebuildNow({ full: false })).full).toBe(true);
    h.db.prepare("UPDATE memories SET retired_at = ? WHERE id = 'm-wedding-0'").run(h.clock.now());
    await h.map.rebuildNow({ full: false });
    expect(h.map.repo.items(['mem:m-wedding-0'])).toEqual([]);
    expect(h.map.repo.points('all')).toHaveLength(47);
  });

  it('falls back to keyword labels when the model is down and retries them next time', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'] });
    h.chat.fail = true;
    await h.map.rebuildNow({ full: true });
    const clusters = h.map.repo.clusters('all');
    expect(clusters.every((c) => c.label_source === 'fallback' && c.label.length > 0)).toBe(true);
    const wedding = clusters.find((c) =>
      h.map.repo.clusterItems(c, 0, 5).items.some((i) => i.item_id.startsWith('m-wedding')),
    )!;
    expect(wedding.label.toLowerCase()).toMatch(
      new RegExp(['wedding', 'venue', 'florist', 'bride', 'catering', 'invitations', 'bouquet', 'ceremony'].join('|')),
    );
    expect(h.logs.some((l) => l.msg.includes('cluster label generation failed'))).toBe(true);
    // Circuit breaker: after 3 consecutive failures the rebuild stops asking the model.
    expect(labelCalls(h)).toHaveLength(3);
    expect(h.logs.some((l) => l.msg.includes('labelling paused'))).toBe(true);

    h.chat.fail = false;
    h.chat.reply = () => ({ label: '"Big Day Plans."' });
    await h.map.rebuildNow({ full: true });
    const relabelled = h.map.repo.clusters('all');
    expect(relabelled.every((c) => c.label_source === 'llm')).toBe(true);
    // The model named every cluster alike: siblings are told apart, each keeping the model's name.
    expect(relabelled.find((c) => c.id === wedding.id)?.label).toMatch(/^Big Day Plans\b/);
    const roots = relabelled.filter((c) => c.parent_id === null).map((c) => c.label);
    expect(new Set(roots).size).toBe(roots.length);
    expect(roots).toContain('Big Day Plans');
  });

  it('times out a hung label call and falls back to a keyword label', async () => {
    const h = harness();
    const hung = {
      ...h.chat,
      complete: (_req: unknown, o?: { signal?: AbortSignal }) =>
        new Promise<ChatResult>((_res, rej) => o?.signal?.addEventListener('abort', () => rej(o.signal!.reason))),
    };
    const labeller = createLabeller(hung, h.map.ctx.log);
    const r = await labeller.label({ titles: ['Wedding venue', 'Wedding florist'], parentLabel: null }, undefined, {
      timeoutMs: 20,
    });
    expect(r).toMatchObject({ source: 'fallback', failed: true });
    expect(r.label.toLowerCase()).toContain('wedding');
    expect(h.logs.some((l) => l.msg.includes('cluster label generation failed'))).toBe(true);
    // The job's own abort is not swallowed.
    const ac = new AbortController();
    const p = labeller.label({ titles: ['x title'], parentLabel: null }, ac.signal, { timeoutMs: 10_000 });
    ac.abort();
    await expect(p).rejects.toBeTruthy();
  });

  it('computes in-process only when the worker cannot start and the map is small', async () => {
    const calls: number[] = [];
    const failing = (err: () => Error): ProjectionRunner => ({
      async run(input) {
        calls.push(input.n);
        throw err();
      },
    });
    // The worker could not start: a small map is computed in-process.
    const h = harness({ runner: failing(() => new ProjectionStartError('no worker')) });
    seedTopics(h, { topics: ['wedding', 'lisbon'], perTopic: 6 });
    const inlineSpy = vi.spyOn(inlineRunner, 'run');
    await h.map.rebuildNow({ full: true });
    expect(h.map.repo.currentEpoch()).toBe(1);
    expect(inlineSpy).toHaveBeenCalledTimes(1);
    expect(h.logs.some((l) => l.msg.includes('could not start'))).toBe(true);

    // A computation that failed inside the worker (or ran out of memory) is never repeated in-process.
    for (const err of [
      () => new Error('map projection failed: boom'),
      () => Object.assign(new Error('out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }),
    ]) {
      const h2 = harness({ runner: failing(err) });
      seedTopics(h2, { topics: ['wedding', 'lisbon'], perTopic: 6 });
      inlineSpy.mockClear();
      await expect(h2.map.rebuildNow({ full: true })).rejects.toThrow(err().message);
      expect(inlineSpy).not.toHaveBeenCalled();
      expect(h2.map.repo.currentEpoch()).toBe(0);
    }

    // A large map is never computed on the main thread, even when the worker cannot start.
    const big = harness({ runner: failing(() => new ProjectionStartError('no worker')) });
    seedTopics(big, {
      topics: ['wedding', 'lisbon', 'garden', 'finance'],
      perTopic: INLINE_FALLBACK_MAX_ITEMS / 4 + 1,
    });
    inlineSpy.mockClear();
    await expect(big.map.rebuildNow({ full: true })).rejects.toBeInstanceOf(ProjectionStartError);
    expect(inlineSpy).not.toHaveBeenCalled();
    expect(calls.at(-1)).toBeGreaterThan(INLINE_FALLBACK_MAX_ITEMS);
    inlineSpy.mockRestore();
  });

  it('reuses stored embeddings while an item is unchanged and skips items with nothing to embed', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon'], perTopic: 6 });
    // An entity without a summary chunk falls back to embedding its name.
    h.db
      .prepare(
        "INSERT INTO entities(id, kind, name, aliases, created_at, updated_at) VALUES ('e1','person','Ana Souza','[]',?,?)",
      )
      .run(h.clock.now(), h.clock.now());
    // An image that has not been captioned yet has nothing to embed.
    h.db
      .prepare("INSERT INTO attachments(id, mime, bytes, created_at) VALUES (?, 'image/png', 10, ?)")
      .run('a'.repeat(64), h.clock.now());
    await h.map.rebuildNow({ full: true });
    expect(h.map.repo.items(['ent:e1'])[0]).toMatchObject({ item_type: 'person', title: 'Ana Souza' });
    expect(h.map.repo.items([`att:${'a'.repeat(64)}`])).toEqual([]);
    const docCalls = h.embed.calls.filter((c) => c.kind === 'doc').length;
    expect(docCalls).toBe(1);
    await h.map.rebuildNow({ full: false });
    expect(h.embed.calls.filter((c) => c.kind === 'doc').length).toBe(docCalls);
  });

  it('runs as the map.rebuild job and in the projection worker thread', async () => {
    const h = harness({ runner: 'worker' });
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 10 });
    h.jobs.enqueue(JOB_TYPES.mapRebuild, { full: true });
    await h.jobs.drain();
    const job = h.jobs.list({ type: JOB_TYPES.mapRebuild })[0]!;
    expect(job.state).toBe('done');
    expect(h.map.repo.state('all')).toMatchObject({ epoch: 1, items: 40 });

    const inline = harness();
    seedTopics(inline, { topics: ['wedding', 'lisbon', 'garden', 'finance'], perTopic: 10 });
    await inline.map.rebuildNow({ full: true });
    expect(h.map.repo.points('all').map((p) => [p[0], p[1], p[2]])).toEqual(
      inline.map.repo.points('all').map((p) => [p[0], p[1], p[2]]),
    );
  }, 30_000);

  it('aborts cleanly', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon'], perTopic: 6 });
    const ac = new AbortController();
    ac.abort();
    await expect(h.map.rebuildNow({ full: true, signal: ac.signal })).rejects.toThrow(/aborted/);
    expect(h.map.repo.currentEpoch()).toBe(0);
    // A later rebuild still runs.
    await h.map.rebuildNow({ full: true });
    expect(h.map.repo.currentEpoch()).toBe(1);
  });
});

describe('forgetting takes effect on the map at once', () => {
  const mapUpdates = (h: ReturnType<typeof harness>) =>
    h.events.filter((e) => e.type === 'map.updated').map((e) => e.payload);

  it('a memory that is deleted, retired or superseded leaves the map without waiting for a rebuild', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'] });
    await h.map.rebuildNow({ full: true });
    expect(h.map.repo.items(['mem:m-wedding-0'])).toHaveLength(1);
    expect(h.map.repo.lexical(['notewedding0'], 'all', 10)).toEqual(['mem:m-wedding-0']);

    h.db.prepare("DELETE FROM memories WHERE id = 'm-wedding-0'").run();
    h.bus.emit('memory.changed', { entity: 'memory', op: 'delete', id: 'm-wedding-0' });
    expect(h.map.repo.items(['mem:m-wedding-0'])).toEqual([]);
    expect(h.map.repo.ownersOf('mem:m-wedding-0')).toEqual([]);
    expect(h.map.repo.lexical(['notewedding0'], 'all', 10)).toEqual([]);
    // Cached maps are fetched again: a new epoch, announced for both views.
    expect(h.map.repo.currentEpoch()).toBe(2);
    expect(mapUpdates(h).slice(-2)).toEqual([
      { view: 'all', epoch: 2, full: false },
      { view: 'now', epoch: 2, full: false },
    ]);

    h.db.prepare("UPDATE memories SET retired_at = ? WHERE id = 'm-lisbon-0'").run(h.clock.now());
    h.bus.emit('memory.changed', { entity: 'memory', op: 'retire', id: 'm-lisbon-0', cause: 'incorrect' });
    h.db.prepare("UPDATE memories SET superseded_by = 'm-garden-1' WHERE id = 'm-garden-0'").run();
    h.bus.emit('memory.changed', { entity: 'memory', op: 'retire', id: 'm-garden-0', cause: 'superseded' });
    expect(h.map.repo.items(['mem:m-lisbon-0', 'mem:m-garden-0'])).toEqual([]);

    // A memory that is still current stays, whatever the event says.
    const epoch = h.map.repo.currentEpoch();
    h.bus.emit('memory.changed', { entity: 'memory', op: 'retire', id: 'm-finance-0' });
    expect(h.map.repo.items(['mem:m-finance-0'])).toHaveLength(1);
    expect(h.map.repo.currentEpoch()).toBe(epoch);
    expect(h.map.repo.points('all')).toHaveLength(45);
  });

  it('an entity whose summary was dropped leaves the map and comes back without it', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon'], perTopic: 6 });
    h.db
      .prepare(
        "INSERT INTO entities(id, kind, name, aliases, summary, created_at, updated_at) VALUES ('e1','person','Ana Souza','[]','Diagnosed with sarcoidosis in March.',?,?)",
      )
      .run(h.clock.now(), h.clock.now());
    await h.map.rebuildNow({ full: true });
    expect(h.map.repo.items(['ent:e1'])[0]!.preview).toContain('sarcoidosis');

    // An ordinary update (a rename, a new alias) changes nothing here.
    h.bus.emit('memory.changed', { entity: 'entity', op: 'update', id: 'e1' });
    expect(h.map.repo.items(['ent:e1'])).toHaveLength(1);
    expect(h.jobs.list({ type: JOB_TYPES.mapRebuild })).toEqual([]);

    h.db.prepare("UPDATE entities SET summary = NULL WHERE id = 'e1'").run();
    h.bus.emit('memory.changed', { entity: 'entity', op: 'update', id: 'e1', cause: 'summary' });
    expect(h.map.repo.items(['ent:e1'])).toEqual([]);
    expect(h.map.repo.lexical(['sarcoidosis'], 'all', 10)).toEqual([]);

    await h.jobs.drain();
    expect(h.jobs.list({ type: JOB_TYPES.mapRebuild }).map((j) => j.state)).toEqual(['done']);
    expect(h.map.repo.items(['ent:e1'])[0]).toMatchObject({ title: 'Ana Souza', preview: null });

    // A deleted entity is removed as well.
    h.db.prepare("DELETE FROM entities WHERE id = 'e1'").run();
    h.bus.emit('memory.changed', { entity: 'entity', op: 'delete', id: 'e1' });
    expect(h.map.repo.items(['ent:e1'])).toEqual([]);
  });

  it('a rebuild in flight does not put back what was removed while it computed', async () => {
    const h = harness();
    seedTopics(h, { topics: ['wedding', 'lisbon', 'garden', 'finance'] });
    await h.map.rebuildNow({ full: true });
    // An entity without a chunk is embedded during the next rebuild: the hook below runs after
    // that rebuild collected its items and before it commits.
    h.db
      .prepare(
        "INSERT INTO entities(id, kind, name, aliases, created_at, updated_at) VALUES ('e1','person','Ana Souza','[]',?,?)",
      )
      .run(h.clock.now(), h.clock.now());
    const embed = h.embed.embed.bind(h.embed);
    let midBuild = 0;
    h.embed.embed = async (texts, kind) => {
      if (kind === 'doc' && midBuild++ === 0) {
        // Forgotten through memory.
        h.db.prepare("DELETE FROM memories WHERE id = 'm-wedding-0'").run();
        h.bus.emit('memory.changed', { entity: 'memory', op: 'delete', id: 'm-wedding-0' });
        // Removed by another module (an app purge deletes the rows and moves the epoch on).
        h.db.prepare("DELETE FROM map_items WHERE id = 'mem:m-lisbon-0'").run();
        h.db.prepare('UPDATE map_state SET epoch = epoch + 1').run();
      }
      return embed(texts, kind);
    };

    const r = await h.map.rebuildNow({ full: false });
    expect(midBuild).toBe(1);
    expect(h.map.repo.items(['mem:m-wedding-0', 'mem:m-lisbon-0'])).toEqual([]);
    expect(h.map.repo.items(['ent:e1'])).toHaveLength(1);
    expect(r.items).toBe(47);
    expect(h.map.repo.points('all')).toHaveLength(47);
    // Epoch 2 (forgotten memory) and 3 (purge) were already announced; the commit is a new one.
    expect(r.epoch).toBe(4);
    expect(h.map.repo.state('all')).toMatchObject({ epoch: 4, items: 47 });
    expect(mapUpdates(h).at(-1)).toMatchObject({ epoch: 4 });
    for (const c of h.map.repo.clusters('all')) expect(c.created_epoch).not.toBe(2);

    // Nothing is held back once the rebuild has settled: a later one is complete.
    expect((await h.map.rebuildNow({ full: false })).items).toBe(48);
  });
});
