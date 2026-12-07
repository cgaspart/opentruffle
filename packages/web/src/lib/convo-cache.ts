import type { Node, Thread } from '@opentruffle/shared';

/**
 * Pure helpers that patch the TanStack Query caches for threads and nodes. Nodes are paged
 * backwards (`GET /threads/:id/nodes?before=`): page 0 holds the newest nodes, each page is in
 * ascending id order, and later pages are older.
 */

export interface NodesPage {
  nodes: Node[];
  has_more: boolean;
}

export interface NodesData {
  pages: NodesPage[];
  pageParams: (number | null)[];
}

const byId = (a: Node, b: Node) => a.id - b.id;

/** All loaded nodes, oldest first, without duplicates. */
export function flattenNodes(data: NodesData | undefined): Node[] {
  if (!data) return [];
  const seen = new Set<number>();
  const out: Node[] = [];
  for (let p = data.pages.length - 1; p >= 0; p--) {
    for (const n of data.pages[p]?.nodes ?? []) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      out.push(n);
    }
  }
  return out.sort(byId);
}

export function findNode(data: NodesData | undefined, id: number): Node | undefined {
  if (!data) return undefined;
  for (const p of data.pages) {
    const n = p.nodes.find((x) => x.id === id);
    if (n) return n;
  }
  return undefined;
}

/**
 * Insert or replace a node. Unknown nodes newer than the oldest loaded node go into the page
 * whose range covers them (normally page 0); nodes older than everything loaded are ignored
 * while older pages remain unfetched (they arrive with that page).
 */
export function upsertNode(data: NodesData | undefined, node: Node): NodesData {
  if (!data || data.pages.length === 0) {
    return { pages: [{ nodes: [node], has_more: false }], pageParams: [null] };
  }
  let replaced = false;
  const pages = data.pages.map((p) => {
    const i = p.nodes.findIndex((n) => n.id === node.id);
    if (i < 0) return p;
    replaced = true;
    const nodes = p.nodes.slice();
    nodes[i] = node;
    return { ...p, nodes };
  });
  if (replaced) return { ...data, pages };

  for (let p = 0; p < pages.length; p++) {
    const page = pages[p]!;
    const oldest = page.nodes[0]?.id;
    const isLastLoaded = p === pages.length - 1;
    if (oldest === undefined || node.id > oldest || (isLastLoaded && !page.has_more)) {
      pages[p] = { ...page, nodes: [...page.nodes, node].sort(byId) };
      return { ...data, pages };
    }
  }
  return data;
}

/** Replace a node only if it is loaded (used for `GET /nodes/:id` refetches). */
export function replaceNodeIfPresent(data: NodesData | undefined, node: Node): NodesData | undefined {
  if (!data || !findNode(data, node.id)) return data;
  return upsertNode(data, node);
}

export function upsertThread(list: Thread[] | undefined, thread: Thread): Thread[] {
  const cur = list ?? [];
  const i = cur.findIndex((t) => t.id === thread.id);
  if (i < 0) return [...cur, thread];
  const next = cur.slice();
  next[i] = thread;
  return next;
}

/** Sidebar order: Main first, then by most recent activity. Hidden system threads are excluded. */
export function sortThreads(list: readonly Thread[]): Thread[] {
  return list
    .filter((t) => t.kind !== 'bulletin' && t.kind !== 'system')
    .slice()
    .sort((a, b) => {
      if (a.kind === 'main') return -1;
      if (b.kind === 'main') return 1;
      return b.updated_at - a.updated_at;
    });
}

export function threadTitle(t: Pick<Thread, 'id' | 'kind' | 'title'>): string {
  if (t.title?.trim()) return t.title.trim();
  switch (t.kind) {
    case 'main':
      return 'Main';
    case 'side':
      return 'Side chat';
    case 'card':
      return 'Card chat';
    case 'meeting':
      return 'Meeting notes';
    case 'automation':
      return 'Automation';
    default:
      return `Thread ${t.id}`;
  }
}

/** Newest node id that a reader could have seen (for `POST /threads/:id/read`). */
export function latestReadableId(nodes: readonly Node[]): number | null {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!;
    if (n.status !== 'streaming') return n.id;
  }
  return null;
}
