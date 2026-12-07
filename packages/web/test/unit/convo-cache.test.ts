import { describe, expect, it } from 'vitest';
import {
  flattenNodes,
  latestReadableId,
  type NodesData,
  replaceNodeIfPresent,
  sortThreads,
  threadTitle,
  upsertNode,
  upsertThread,
} from '../../src/lib/convo-cache.ts';
import { node, thread } from './helpers.ts';

const data = (...pages: { ids: number[]; more: boolean }[]): NodesData => ({
  pages: pages.map((p) => ({ nodes: p.ids.map((id) => node({ id })), has_more: p.more })),
  pageParams: pages.map((_, i) => (i === 0 ? null : i)),
});

describe('convo cache', () => {
  it('flattens pages oldest first without duplicates', () => {
    const d = data({ ids: [5, 6, 7], more: true }, { ids: [2, 3, 5], more: false });
    expect(flattenNodes(d).map((n) => n.id)).toEqual([2, 3, 5, 6, 7]);
    expect(flattenNodes(undefined)).toEqual([]);
  });

  it('replaces a loaded node in place', () => {
    const d = data({ ids: [5, 6], more: false });
    const next = upsertNode(d, node({ id: 6, content: 'edited' }));
    expect(next.pages[0]!.nodes.map((n) => n.content)).toEqual(['', 'edited']);
  });

  it('appends new nodes to the newest page and ignores ones older than every loaded page', () => {
    const d = data({ ids: [5, 6], more: true });
    expect(upsertNode(d, node({ id: 9 })).pages[0]!.nodes.map((n) => n.id)).toEqual([5, 6, 9]);
    expect(upsertNode(d, node({ id: 2 }))).toBe(d);
    const complete = data({ ids: [5, 6], more: false });
    expect(upsertNode(complete, node({ id: 2 })).pages[0]!.nodes.map((n) => n.id)).toEqual([2, 5, 6]);
  });

  it('creates a cache for the first node and only replaces known nodes on refetch', () => {
    expect(upsertNode(undefined, node({ id: 1 })).pages).toHaveLength(1);
    const d = data({ ids: [5], more: false });
    expect(replaceNodeIfPresent(d, node({ id: 8 }))).toBe(d);
    expect(replaceNodeIfPresent(d, node({ id: 5, content: 'x' }))!.pages[0]!.nodes[0]!.content).toBe('x');
  });

  it('upserts and sorts threads with Main first, leaving out bulletin and system', () => {
    const list = [
      thread({ id: 1, updated_at: 5 }),
      thread({ id: -1, kind: 'bulletin' }),
      thread({ id: 0, kind: 'main', updated_at: 1 }),
      thread({ id: 2, updated_at: 9 }),
    ];
    expect(sortThreads(list).map((t) => t.id)).toEqual([0, 2, 1]);
    expect(upsertThread(list, thread({ id: 1, title: 'x' })).find((t) => t.id === 1)?.title).toBe('x');
    expect(upsertThread(undefined, thread({ id: 3 }))).toHaveLength(1);
  });

  it('titles threads and finds the newest readable node', () => {
    expect(threadTitle({ id: 4, kind: 'side', title: '  ' })).toBe('Side chat');
    expect(threadTitle({ id: 0, kind: 'main', title: null })).toBe('Main');
    expect(threadTitle({ id: 4, kind: 'side', title: ' Trip ' })).toBe('Trip');
    expect(latestReadableId([node({ id: 1 }), node({ id: 2, status: 'streaming' })])).toBe(1);
    expect(latestReadableId([])).toBeNull();
  });
});
