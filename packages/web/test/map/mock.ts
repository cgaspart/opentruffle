import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  MapCluster,
  MapClusterItemsResponse,
  MapItem,
  MapItemType,
  MapQueryResult,
  MapResponse,
  MapView,
} from '@opentruffle/shared';
import { MockBackend, type MockOptions } from '../mock/server.ts';

/**
 * The fake backend plus the Map routes (§3.4 Map): `GET /map`, `/map/search`, `/map/items`,
 * `/map/clusters/:id/items` and `POST /map/query`, whose answer run streams over SSE in a hidden
 * side thread like the real `map_query` agent run. Only `import type` from shared, so Node runs
 * it directly with type stripping.
 *
 * Control: `POST /__mock/map`
 * `{empty?: boolean, epoch?: number, pageSize?: number, rich?: boolean, crowded?: boolean}`
 * swaps the dataset; `pageSize` caps the cluster item pages (to exercise `next_cursor` paging);
 * `rich` adds the "Fall shoot" cluster of rich items (a table with tags, a video, a mood board);
 * `crowded` adds eight packed little topics (colliding labels) and a 19-item "Team chat" leaf.
 *
 * M8 routes: `POST /map/projects` (with its confirmation card's File action at
 * `POST /home/cards/:id/action`) and `/map/moodboards`.
 */

const DAY = 86_400_000;

interface MapWorld {
  epoch: number;
  builtAt: number | null;
  clusters: Record<MapView, MapCluster[]>;
  items: MapItem[];
  /** Leaf cluster per view for every item (Now clusters are separate). */
  leaf: Record<MapView, Map<string, string>>;
}

interface Spec {
  id: string;
  type: MapItemType;
  title: string;
  preview?: string;
  ageDays: number;
  itemId?: string;
  thumb?: string;
  mime?: string;
}

/** Labels of the crowded world's packed topics. */
const CROWD = [
  'Kitchen Renovation',
  'Lisbon Trip',
  'Brooklyn Half Training',
  'Work With Priya',
  'Atlas Status Updates',
  'Food and Friends',
  'Coffee Runs',
  'Appointments',
];
/** Authors of the crowded world's big chat leaf (19 threads). */
const CHAT = Array.from(
  { length: 19 },
  (_, i) => ['Priya Raman', 'Maya Lindqvist', 'Leo Brandt', 'Sam Okafor'][i % 4]!,
);

/** A video attachment in the world (`mime` says `video/mp4`; so does its HEAD, for older clients). */
export const MOCK_VIDEO_SHA = 'f'.repeat(64);
/** The saved images of the world's mood board. */
export const MOCK_BOARD_IMAGES = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)];
const SHOT_LIST = [
  '| Shot | Look | Tag |',
  '| --- | --- | --- |',
  '| Coat on the pier | Rust wool | Select |',
  '| Dunes at dusk | Camel | Hero |',
  '| Café window | Charcoal | Hold |',
  '| Lighthouse steps | Rust wool | Alt |',
].join('\n');

interface MockBoard {
  id: string;
  item_id: string;
  title: string;
  query: string | null;
  attachment_ids: string[];
  layout: 'grid' | 'collage';
  project_entity_id: string | null;
  card_id: string | null;
  created_at: number;
  updated_at: number;
}

function clusterOf(p: Partial<MapCluster> & Pick<MapCluster, 'id' | 'label' | 'x' | 'y' | 'radius'>, view: MapView) {
  return { parent_id: null, depth: 0, size: 0, view, epoch: 1, ...p } as MapCluster;
}

/** A small fictional world: a product launch, home life and a photo studio. */
export function mapWorld(
  now: number,
  o: { empty?: boolean; epoch?: number; rich?: boolean; crowded?: boolean } = {},
): MapWorld {
  const epoch = o.epoch ?? 1;
  if (o.empty) {
    return {
      epoch,
      builtAt: null,
      clusters: { all: [], now: [] },
      items: [],
      leaf: { all: new Map(), now: new Map() },
    };
  }
  const all: MapCluster[] = [
    clusterOf({ id: 'launch', label: 'Spring launch', x: -40, y: 20, radius: 22 }, 'all'),
    clusterOf({ id: 'press', parent_id: 'launch', depth: 1, label: 'Press', x: -50, y: 28, radius: 9 }, 'all'),
    clusterOf(
      { id: 'assets', parent_id: 'launch', depth: 1, label: 'Campaign assets', x: -28, y: 10, radius: 9 },
      'all',
    ),
    clusterOf({ id: 'home', label: 'Home and family', x: 40, y: 25, radius: 18 }, 'all'),
    clusterOf({ id: 'studio', label: 'Studio', x: 0, y: -40, radius: 18 }, 'all'),
    ...(o.rich ? [clusterOf({ id: 'fall', label: 'Fall shoot', x: 50, y: -50, radius: 14 }, 'all')] : []),
    // Crowded: eight small topics packed together (their labels collide at the default zoom) and
    // one big chat leaf (its cards must fit a phone's free band).
    ...(o.crowded
      ? [
          ...CROWD.map((label, i) =>
            clusterOf(
              { id: `crowd${i}`, label, x: -6 + (i % 4) * 4, y: 2 + Math.floor(i / 4) * 3, radius: 1.5 },
              'all',
            ),
          ),
          clusterOf({ id: 'chat', label: 'Team chat', x: 45, y: -45, radius: 12 }, 'all'),
        ]
      : []),
  ];
  const nowClusters: MapCluster[] = [
    clusterOf({ id: 'week', label: 'This week', x: 0, y: 0, radius: 20 }, 'now'),
    clusterOf({ id: 'errands', label: 'Errands', x: 40, y: 0, radius: 12 }, 'now'),
  ];
  const groups: Record<string, Spec[]> = {
    press: [
      { id: 'p1', type: 'document', title: 'Press release draft v3', preview: 'Embargoed until March 3.', ageDays: 3 },
      {
        id: 'p2',
        type: 'context_thread',
        title: 'Slack: #launch-press',
        preview: 'Who owns the TechDaily pitch?',
        ageDays: 2,
      },
      { id: 'p3', type: 'person', title: 'Marguerite Duval', ageDays: 20 },
      { id: 'p4', type: 'person', title: 'Tomás Reyes', ageDays: 40 },
      { id: 'p5', type: 'image', title: 'Hero shot, studio B', preview: 'Final pick for the press kit.', ageDays: 4 },
      { id: 'p6', type: 'calendar_event', title: 'Press briefing with TechDaily', ageDays: 1 },
      { id: 'p7', type: 'memory', title: 'Prefers embargo dates on Tuesdays', ageDays: 60 },
    ],
    assets: [
      { id: 'a1', type: 'image', title: 'Billboard mockup', ageDays: 12 },
      { id: 'a2', type: 'document', title: 'Brand guidelines 2027', ageDays: 30 },
      { id: 'a3', type: 'attachment', title: 'Campaign budget.xlsx', ageDays: 15 },
    ],
    home: [
      { id: 'h1', type: 'calendar_event', title: 'Parent-teacher evening', ageDays: 5 },
      { id: 'h2', type: 'memory', title: 'Mia is allergic to peanuts', ageDays: 200 },
      { id: 'h3', type: 'conversation', title: 'Planning the Lisbon trip', ageDays: 9 },
    ],
    studio: [
      { id: 's1', type: 'document', title: 'Studio lease renewal', ageDays: 90 },
      { id: 's2', type: 'image', title: 'Lighting test, softbox', ageDays: 8 },
      { id: 's3', type: 'context_thread', title: 'Email: gate code for the studio', ageDays: 6 },
    ],
    // Rich items: a table with tags, a video, a mood board.
    fall: [
      { id: 'f1', type: 'table', title: 'Shot list, fall lookbook', preview: SHOT_LIST, ageDays: 10 },
      {
        id: 'f2',
        type: 'video',
        title: 'Lighthouse walk.mp4',
        preview: 'Video (0:42): a windy walk up to a white lighthouse. Speech: “Keep the coat moving.”',
        ageDays: 11,
        itemId: MOCK_VIDEO_SHA,
        thumb: MOCK_VIDEO_SHA,
        mime: 'video/mp4',
      },
      {
        id: 'mb:board-fall',
        type: 'moodboard',
        title: 'Autumn coats mood board',
        preview: 'Mood board · 4 images · autumn coats',
        ageDays: 12,
        itemId: 'board-fall',
        thumb: MOCK_BOARD_IMAGES[0],
      },
    ],
  };
  if (!o.rich) delete groups.fall;
  if (o.crowded) {
    CROWD.forEach((label, i) => {
      groups[`crowd${i}`] = [
        { id: `cr${i}a`, type: 'memory', title: `${label}: first note`, ageDays: 30 + i },
        { id: `cr${i}b`, type: 'document', title: `${label} plan`, ageDays: 40 + i },
      ];
    });
    groups.chat = CHAT.map((who, i) => ({
      id: `ch${i}`,
      type: i % 6 === 5 ? ('image' as const) : ('context_thread' as const),
      title:
        i % 6 === 5
          ? `team-offsite-whiteboard-photo-${i}.jpg`
          : `${who}: Reminder about the design review and the onboarding flow walkthrough (${i})`,
      preview: `${CHAT[(i + 1) % CHAT.length]}: Sounds good, I will bring the latest prototype and the notes from the usability sessions.`,
      ageDays: 20 + i,
      ...(i % 6 === 5 ? { thumb: MOCK_BOARD_IMAGES[i % 4] } : {}),
    }));
  }
  const byId = new Map(all.map((c) => [c.id, c]));
  const items: MapItem[] = [];
  const leafAll = new Map<string, string>();
  const leafNow = new Map<string, string>();
  for (const [leaf, specs] of Object.entries(groups)) {
    const c = byId.get(leaf)!;
    const path = c.parent_id ? `${c.parent_id}/${c.id}` : c.id;
    specs.forEach((s, i) => {
      const angle = (i / specs.length) * Math.PI * 2;
      const r = c.radius * 0.55;
      items.push({
        id: s.id,
        item_type: s.type,
        item_id: s.itemId ?? (s.type === 'conversation' ? '1' : `${s.type}:${s.id}`),
        title: s.title,
        preview: s.preview ?? null,
        thumb_id: s.thumb ?? null,
        mime: s.mime ?? null,
        occurred_at: now - s.ageDays * DAY,
        x: c.x + Math.cos(angle) * r,
        y: c.y + Math.sin(angle) * r,
        z: (i % 4) - 1.5,
        cluster_path: path,
        epoch,
      });
      leafAll.set(s.id, leaf);
      if (s.ageDays <= 7) leafNow.set(s.id, leaf === 'home' || leaf === 'studio' ? 'errands' : 'week');
    });
  }
  for (const c of all) {
    c.epoch = epoch;
    c.size = items.filter((it) => {
      const l = leafAll.get(it.id)!;
      return l === c.id || byId.get(l)?.parent_id === c.id;
    }).length;
  }
  for (const c of nowClusters) {
    c.epoch = epoch;
    c.size = [...leafNow.values()].filter((l) => l === c.id).length;
  }
  return {
    epoch,
    builtAt: now - DAY / 4,
    clusters: { all, now: nowClusters },
    items,
    leaf: { all: leafAll, now: leafNow },
  };
}

export class MapMockBackend extends MockBackend {
  private world: MapWorld | null = null;
  private pageSize: number | null = null;
  /** Mood boards by id (the world's board plus any built through `/map/moodboards`). */
  private boards = new Map<string, MockBoard>();
  /** Project confirmation cards (`POST /map/projects`), answered by their File action. */
  private projectCards = new Map<string, { name: string; entityId: string; ids: string[] }>();

  get map(): MapWorld {
    this.world ??= mapWorld(Date.now());
    return this.world;
  }

  private get moodboards(): Map<string, MockBoard> {
    if (!this.boards.has('board-fall')) {
      const t = Date.now() - 12 * DAY;
      this.boards.set('board-fall', {
        id: 'board-fall',
        item_id: 'mb:board-fall',
        title: 'Autumn coats mood board',
        query: 'autumn coats',
        attachment_ids: [...MOCK_BOARD_IMAGES],
        layout: 'collage',
        project_entity_id: null,
        card_id: null,
        created_at: t,
        updated_at: t,
      });
    }
    return this.boards;
  }

  override reset(): void {
    super.reset();
    this.world = null;
    this.pageSize = null;
    this.boards?.clear();
    this.projectCards?.clear();
  }

  override async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mock');
    // The video's media type, for the peek's player (the base mock serves GET only).
    if (req.method === 'HEAD' && url.pathname === `/api/attachments/${MOCK_VIDEO_SHA}`) {
      if (!this.session(req)) return this.err(res, 401, 'unauthorized', 'Sign in to continue.');
      res.writeHead(200, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': '0' });
      return void res.end();
    }
    const action = /^\/api\/home\/cards\/([^/]+)\/action$/.exec(url.pathname);
    if (action && req.method === 'POST' && this.projectCards.has(decodeURIComponent(action[1]!))) {
      const raw = await this.readBody(req);
      const body = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
      this.requests.push({
        method: 'POST',
        path: url.pathname,
        body,
        contentType: req.headers['content-type'] ?? null,
      });
      if (!this.session(req)) return this.err(res, 401, 'unauthorized', 'Sign in to continue.');
      return this.fileProject(decodeURIComponent(action[1]!), String(body.action_id ?? ''), res);
    }
    if (url.pathname === '/__mock/map') {
      const b = JSON.parse((await this.readBody(req)).toString('utf8') || '{}') as {
        empty?: boolean;
        epoch?: number;
        pageSize?: number;
        rich?: boolean;
        crowded?: boolean;
      };
      this.world = mapWorld(Date.now(), b);
      this.pageSize = b.pageSize ?? null;
      return this.json(res, 200, { ok: true });
    }
    if (!url.pathname.startsWith('/api/map')) return super.handle(req, res);
    let body: Record<string, unknown> = {};
    if (req.method === 'POST') {
      const raw = await this.readBody(req);
      body = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
    }
    this.requests.push({
      method: req.method ?? 'GET',
      path: url.pathname,
      body: req.method === 'POST' ? body : Object.fromEntries(url.searchParams),
      contentType: req.headers['content-type'] ?? null,
    });
    if (!this.session(req)) return this.err(res, 401, 'unauthorized', 'Sign in to continue.');
    return this.mapRoute(req.method ?? 'GET', url, body, res);
  }

  private viewItems(view: MapView): MapItem[] {
    const leaf = this.map.leaf[view];
    return this.map.items.filter((it) => leaf.has(it.id));
  }

  private itemIn(view: MapView, it: MapItem): MapItem {
    if (view === 'all') return it;
    // Now items are clustered on their own: a separate layout around the Now clusters.
    const leaf = this.map.leaf.now.get(it.id)!;
    const c = this.map.clusters.now.find((x) => x.id === leaf)!;
    const k = [...this.map.leaf.now.keys()].indexOf(it.id);
    return {
      ...it,
      x: c.x + Math.cos(k) * c.radius * 0.5,
      y: c.y + Math.sin(k) * c.radius * 0.5,
      cluster_path: leaf,
    };
  }

  private matches(q: string, view: MapView): MapItem[] {
    const words = q
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2);
    const scored = this.viewItems(view)
      .map((it) => {
        const hay = `${it.title} ${it.preview ?? ''}`.toLowerCase();
        return { it, score: words.filter((w) => hay.includes(w)).length };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.it.id.localeCompare(b.it.id));
    return scored.map((x) => this.itemIn(view, x.it));
  }

  private async mapRoute(method: string, url: URL, body: Record<string, unknown>, res: ServerResponse): Promise<void> {
    const api = url.pathname.slice(4);
    const view: MapView = url.searchParams.get('view') === 'now' ? 'now' : 'all';
    let m: RegExpExecArray | null;

    if (api === '/map' && method === 'GET') {
      const items = this.viewItems(view).map((it) => this.itemIn(view, it));
      const out: MapResponse = {
        view,
        epoch: this.map.epoch,
        built_at: this.map.builtAt,
        clusters: this.map.clusters[view],
        items: items.map((it) => [it.id, it.x!, it.y!, this.map.leaf[view].get(it.id) ?? null, it.item_type]),
        occurred_at: items.map((it) => it.occurred_at),
      };
      return this.json(res, 200, out);
    }
    if (api === '/map/search' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? 50);
      return this.json(res, 200, { items: this.matches(url.searchParams.get('q') ?? '', view).slice(0, limit) });
    }
    if (api === '/map/items' && method === 'GET') {
      const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
      return this.json(res, 200, { items: this.map.items.filter((it) => ids.includes(it.id)) });
    }
    m = /^\/map\/clusters\/([^/]+)\/items$/.exec(api);
    if (m && method === 'GET') {
      const id = decodeURIComponent(m[1]!);
      const cv: MapView | null = this.map.clusters.all.some((c) => c.id === id)
        ? 'all'
        : this.map.clusters.now.some((c) => c.id === id)
          ? 'now'
          : null;
      if (!cv) return this.err(res, 404, 'not_found', 'No such cluster.');
      const clusters = this.map.clusters[cv];
      const cluster = clusters.find((c) => c.id === id)!;
      const under = (leaf: string) => leaf === id || clusters.find((c) => c.id === leaf)?.parent_id === id;
      const items = this.map.items
        .filter((it) => {
          const leaf = this.map.leaf[cv].get(it.id);
          return leaf !== undefined && under(leaf);
        })
        .map((it) => this.itemIn(cv, it));
      const crumbs: MapClusterItemsResponse['breadcrumb'] = [];
      for (let c: MapCluster | undefined = cluster; c; c = clusters.find((x) => x.id === c!.parent_id)) {
        crumbs.unshift({ id: c.id, label: c.label, depth: c.depth });
      }
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') ?? 50), this.pageSize ?? 500));
      const offset = Math.max(0, Number(url.searchParams.get('cursor') ?? 0) || 0);
      const end = offset + limit;
      const out: MapClusterItemsResponse = {
        cluster,
        breadcrumb: crumbs,
        items: items.slice(offset, end),
        next_cursor: end < items.length ? String(end) : null,
      };
      return this.json(res, 200, out);
    }
    if (api === '/map/query' && method === 'POST') {
      const q = String(body.q ?? '');
      const qview: MapView = body.view === 'now' ? 'now' : 'all';
      const hits = this.matches(q, qview);
      const focus = hits.length > 0 ? (this.map.leaf[qview].get(hits[0]!.id) ?? null) : null;
      if (hits.length === 0) {
        const out: MapQueryResult = { highlight_ids: [], focus_cluster_id: null, answer_run_id: null };
        return this.json(res, 200, out);
      }
      const runId = `run_map_${randomUUID().slice(0, 6)}`;
      const threadId = this.nextThreadId++;
      this.threads.set(threadId, {
        id: threadId,
        kind: 'side',
        title: `Map: ${q.slice(0, 40)}`,
        parent_thread_id: null,
        parent_node_id: null,
        card_id: null,
        hidden: true,
        last_read_node_id: null,
        latest_node_id: null,
        slot_hint: 2,
        created_at: Date.now(),
        updated_at: Date.now(),
      });
      const run = { id: runId, threadId, status: 'queued' as const, aborted: false, steer: [], queue: [] };
      // The run starts (and its first node appears) before the HTTP answer, as it can for real.
      this.setRun(run, 'running');
      const msg = this.addNode({
        thread_id: threadId,
        run_id: runId,
        role: 'assistant',
        kind: 'message',
        status: 'streaming',
      });
      const out: MapQueryResult = {
        highlight_ids: hits.map((h) => h.id),
        focus_cluster_id: focus,
        answer_run_id: runId,
      };
      this.json(res, 200, out);
      const top = hits[0]!;
      const text = `You were working on the **spring launch**, mostly ${top.title.toLowerCase()}.`;
      void (async () => {
        await this.stream(run, msg, text);
        msg.data = {
          citations: hits.slice(0, 3).map((h) => ({ owner_type: 'map_item', owner_id: h.id, title: h.title })),
        };
        this.complete(msg);
        this.setRun(run, 'ok');
      })();
      return;
    }
    if (api === '/map/projects' && method === 'POST') {
      const name = String(body.name ?? '').trim();
      const query = String(body.query ?? '').trim();
      if (!name || !query) return this.err(res, 400, 'invalid_request', 'name and query are required');
      const entityId = `ent_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
      const ids = this.matches(query, 'all').map((it) => it.id);
      if (ids.length === 0) {
        return this.json(res, 200, { entity_id: entityId, candidate_item_ids: [], card_id: null, filed: 0 });
      }
      const cardId = `card_proj_${this.projectCards.size + 1}`;
      this.projectCards.set(cardId, { name, entityId, ids });
      return this.json(res, 200, { entity_id: entityId, candidate_item_ids: ids, card_id: cardId, filed: 0 });
    }
    if (api === '/map/moodboards' && method === 'POST') {
      const query = typeof body.query === 'string' ? body.query.trim() : '';
      if (!query) return this.err(res, 400, 'invalid_request', 'Say what the mood board is about.');
      const images = this.matches(query, 'all').filter((it) => it.item_type === 'image');
      if (images.length < 2) {
        return this.err(
          res,
          422,
          'not_enough_images',
          `I found ${images.length === 0 ? 'no saved images' : 'only one saved image'} for “${query}”. Save a few more and try again.`,
        );
      }
      const now = Date.now();
      const id = `board-${this.moodboards.size + 1}`;
      const board: MockBoard = {
        id,
        item_id: `mb:${id}`,
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : `${query} mood board`,
        query,
        attachment_ids: images.map((_it, i) => MOCK_BOARD_IMAGES[i % MOCK_BOARD_IMAGES.length]!),
        layout: body.layout === 'grid' ? 'grid' : 'collage',
        project_entity_id: null,
        card_id: `card_${id}`,
        created_at: now,
        updated_at: now,
      };
      this.moodboards.set(id, board);
      return this.json(res, 201, { moodboard: board, created: true });
    }
    if (api === '/map/moodboards' && method === 'GET') {
      return this.json(res, 200, { moodboards: [...this.moodboards.values()] });
    }
    m = /^\/map\/moodboards\/([^/]+)$/.exec(api);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const board = this.moodboards.get(id);
      if (!board) return this.err(res, 404, 'not_found', 'No such mood board.');
      if (method === 'GET') return this.json(res, 200, { moodboard: board });
      if (method === 'DELETE') {
        this.moodboards.delete(id);
        return this.json(res, 200, { ok: true });
      }
    }
    return this.err(res, 404, 'not_found', api);
  }

  /** The project card's File action: files the proposed items (and saved images make a board). */
  private fileProject(cardId: string, actionId: string, res: ServerResponse): void {
    const card = this.projectCards.get(cardId)!;
    if (actionId !== 'file') {
      this.json(res, 200, { status: 'done', result: 'Dismissed.' });
      return;
    }
    this.projectCards.delete(cardId);
    const images = card.ids.filter((id) => this.map.items.find((it) => it.id === id)?.item_type === 'image');
    if (images.length > 0) {
      const now = Date.now();
      const id = `board-${card.entityId}`;
      this.moodboards.set(id, {
        id,
        item_id: `mb:${id}`,
        title: `${card.name} mood board`,
        query: null,
        attachment_ids: images.map((_x, i) => MOCK_BOARD_IMAGES[i % MOCK_BOARD_IMAGES.length]!),
        layout: 'collage',
        project_entity_id: card.entityId,
        card_id: `card_${id}`,
        created_at: now,
        updated_at: now,
      });
    }
    this.json(res, 200, { status: 'done', result: { filed: card.ids.length, entity_id: card.entityId } });
  }
}

export async function startMapMockBackend(opts: MockOptions = {}): Promise<MapMockBackend> {
  const m = new MapMockBackend(opts);
  await m.listen();
  return m;
}
