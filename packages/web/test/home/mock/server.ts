// biome-ignore-all lint/suspicious/noAssignInExpressions: `if ((m = re.exec(path)))` is the route matching idiom here
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Approval, Card, CardAction, CardRemoveReason } from '@opentruffle/shared';
import { baseNode } from '../../mock/seed.ts';
import { MockBackend, type MockOptions } from '../../mock/server.ts';
import { APPROVAL_CARD_ID, fixtureApproval, fixtureCards } from '../fixtures/cards.ts';
import { fixtureImages } from '../fixtures/images.ts';

/**
 * The Convo fake backend (test/mock/server.ts) plus Home (§3.4 Home routes, §4.8): cards with
 * `card.upserted` / `card.removed` events, dismiss, engage, tool actions through a pretend
 * permission gate, live-card ticks and per-card threads for Ask. Control endpoints live under
 * `/__mock/home/*`.
 */

export interface HomeMockOptions extends MockOptions {
  /** Advance the live tracker on a timer (dev:mock UI work; tests tick explicitly). */
  liveMs?: number;
}

const PLAYLIST = [
  { track: 'Pink + White', artist: 'Frank Ocean', album: 'Blonde', duration_ms: 184_000 },
  { track: 'Ivy', artist: 'Frank Ocean', album: 'Blonde', duration_ms: 249_000 },
  { track: 'Nights', artist: 'Frank Ocean', album: 'Blonde', duration_ms: 307_000 },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HomeMockBackend extends MockBackend {
  homeReady = false;
  cards = new Map<string, Card>();
  homeApprovals = new Map<string, Approval>();
  /** Fixed clock for fixtures (`/__mock/home/reset {now}`), else wall time. */
  homeNow: number | null = null;
  failCards = false;
  /** How long a tool action takes to answer (`/__mock/home/delay`). */
  actionDelayMs = 60;
  liveTimer: ReturnType<typeof setInterval> | null = null;
  /** Delayed server-side effects (a card retired after its action), cancelled by a reset. */
  readonly pending = new Set<ReturnType<typeof setTimeout>>();
  readonly liveMs: number | undefined;

  constructor(opts: HomeMockOptions = {}) {
    super(opts);
    this.liveMs = opts.liveMs;
    this.homeReady = true;
    this.resetHome('seed');
  }

  now(): number {
    return this.homeNow ?? Date.now();
  }

  override reset(): void {
    super.reset();
    if (this.homeReady) {
      this.homeNow = null;
      this.resetHome('seed');
    }
  }

  override async close(): Promise<void> {
    if (this.liveTimer) clearInterval(this.liveTimer);
    await super.close();
  }

  resetHome(mode: 'seed' | 'empty'): void {
    const now = this.now();
    this.cards.clear();
    for (const id of this.homeApprovals.keys()) this.approvals.delete(id);
    this.homeApprovals.clear();
    this.failCards = false;
    this.actionDelayMs = 60;
    for (const t of this.pending) clearTimeout(t);
    this.pending.clear();
    // The fixture approval keeps its id across resets: a decision persisted by an earlier test
    // must not be replayed (approval cards recover details from `GET /events?since=0`).
    this.events = this.events.filter((e) => !e.type.startsWith('approval.'));
    const images = fixtureImages();
    for (const im of Object.values(images)) this.attachments.set(im.meta.id, { meta: im.meta, bytes: im.bytes });
    if (mode === 'seed') {
      const id = (k: keyof typeof images) => images[k].meta.id;
      for (const c of fixtureCards(now, {
        sintra: [id('sintra1'), id('sintra2'), id('sintra3'), id('sintra4')],
        coffee: id('coffee'),
        mood: [id('mood1'), id('mood2'), id('mood3'), id('mood4'), id('mood5')],
      })) {
        this.cards.set(c.id, c);
      }
      // The core's `GET /approvals/:id` only learns of the fixture approval once it is announced,
      // so a card whose approval was never announced stays blind (see announce-approvals).
      const a = fixtureApproval(now);
      this.homeApprovals.set(a.id, a);
    }
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = this.liveMs ? setInterval(() => this.tick(), this.liveMs) : null;
  }

  later(fn: () => void, ms: number): void {
    const t = setTimeout(() => {
      this.pending.delete(t);
      fn();
    }, ms);
    this.pending.add(t);
  }

  upsert(c: Card): void {
    this.cards.set(c.id, c);
    this.emit('card.upserted', { card: c });
  }

  removeCard(id: string, reason: CardRemoveReason): void {
    const c = this.cards.get(id);
    if (c?.state !== 'active') return;
    // Kept (no longer active) so tests can read the final state.
    this.cards.set(id, {
      ...c,
      state: reason === 'dismissed' ? 'dismissed' : reason === 'expired' ? 'expired' : 'done',
    });
    this.emit('card.removed', { id, reason });
  }

  /** One live poll of the delivery tracker: closer, further along, maybe delivered. */
  tick(): Card | null {
    const c = this.cards.get('card_delivery');
    if (c?.state !== 'active') return null;
    const d = c.data as {
      progress?: number;
      eta?: number;
      status: string;
      steps?: { label: string; done: boolean; at?: number }[];
    };
    const progress = Math.min(1, (d.progress ?? 0) + 0.12);
    const now = this.now();
    const delivered = progress >= 1;
    const next: Card = {
      ...c,
      updated_at: Math.max(c.updated_at + 1, now),
      data: {
        ...d,
        progress,
        status: delivered ? 'Delivered' : progress > 0.8 ? 'Around the corner' : d.status,
        eta: Math.max(now, (d.eta ?? now) - 4 * 60_000),
        steps: (d.steps ?? []).map((s, i, all) =>
          i === all.length - 1 && delivered ? { ...s, done: true, at: now } : s,
        ),
      },
      ...(delivered ? { live: null } : {}),
    };
    this.upsert(next);
    return next;
  }

  activeCards(): Card[] {
    const now = this.now();
    return [...this.cards.values()].filter(
      (c) => c.state === 'active' && (c.expires_at === null || c.expires_at > now),
    );
  }

  override async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://mock');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    if (path.startsWith('/__mock/home/')) return this.homeControl(req, res, path);
    let m: RegExpExecArray | null;
    const isHome = path.startsWith('/api/home/');
    const cardApproval =
      method === 'POST' && (m = /^\/api\/approvals\/([\w-]+)$/.exec(path)) && this.homeApprovals.has(m[1]!)
        ? m[1]!
        : null;
    if (!isHome && !cardApproval) return super.handle(req, res);

    const raw = method === 'GET' ? Buffer.alloc(0) : await this.readBody(req);
    const body = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
    this.requests.push({
      method,
      path,
      body: raw.length ? body : null,
      contentType: req.headers['content-type'] ?? null,
    });
    if (!this.session(req)) return this.err(res, 401, 'unauthorized', 'Sign in to continue.');

    if (cardApproval) return this.decideCardApproval(res, cardApproval, body);

    const api = path.slice('/api'.length);
    if (api === '/home/cards' && method === 'GET') {
      if (this.failCards) return this.err(res, 503, 'unavailable', 'The proactive service is restarting.');
      return this.json(res, 200, { cards: this.activeCards() });
    }
    if ((m = /^\/home\/cards\/([\w-]+)\/(dismiss|engage|action|ask)$/.exec(api)) && method === 'POST') {
      const c = this.cards.get(m[1]!);
      if (c?.state !== 'active') return this.err(res, 404, 'not_found', 'No such card.');
      switch (m[2]) {
        case 'dismiss':
          this.removeCard(c.id, 'dismissed');
          return this.json(res, 200, { ok: true });
        case 'engage':
          c.engaged_at = this.now();
          return this.json(res, 200, { ok: true });
        case 'action':
          return this.cardAction(res, c, String(body.action_id ?? ''));
        default:
          return this.cardAsk(res, c, String(body.text ?? ''));
      }
    }
    return this.err(res, 404, 'not_found', `No route for ${method} ${path}`);
  }

  async cardAction(res: ServerResponse, c: Card, actionId: string): Promise<void> {
    const a = c.actions.find((x) => x.id === actionId);
    if (!a) return this.err(res, 404, 'not_found', 'No such action on this card.');
    if (a.type !== 'tool') return this.err(res, 400, 'not_a_tool', 'Navigate actions are handled by the app.');
    const tool = (a as Extract<CardAction, { type: 'tool' }>).tool;
    await sleep(this.actionDelayMs);
    if (/fail/.test(tool)) return this.json(res, 200, { status: 'error', error: 'The app said no.' });

    if (tool.startsWith('spotify.main.')) {
      const d = { ...(c.data as Record<string, unknown>) };
      const verb = tool.slice('spotify.main.'.length);
      if (verb === 'play' || verb === 'pause') {
        d.is_playing = verb === 'play';
      } else if (verb === 'next' || verb === 'previous') {
        const i = PLAYLIST.findIndex((p) => p.track === d.track);
        const j = (i + (verb === 'next' ? 1 : PLAYLIST.length - 1)) % PLAYLIST.length;
        Object.assign(d, PLAYLIST[j], { progress_ms: 0, is_playing: true });
      }
      const next: Card = { ...c, data: d, updated_at: Math.max(c.updated_at + 1, this.now()) };
      this.later(() => this.upsert(next), 120);
      return this.json(res, 200, { status: 'done', result: { ok: true } });
    }
    if (tool === 'ubereats.main.reorder') {
      this.later(() => this.removeCard(c.id, 'done'), 400);
      return this.json(res, 200, { status: 'done', result: { order_id: 'UE-4480' } });
    }
    if (tool === 'meeting_join') {
      return this.json(res, 200, { status: 'approval_required', approval_id: 'apr_meeting_join' });
    }
    return this.json(res, 200, { status: 'done', result: { ok: true } });
  }

  async cardAsk(res: ServerResponse, c: Card, text: string): Promise<void> {
    if (!text.trim()) return this.err(res, 400, 'bad_request', 'Ask something.');
    let threadId = c.thread_id;
    if (threadId === null || !this.threads.has(threadId)) {
      threadId = this.nextThreadId++;
      const now = Date.now();
      this.threads.set(threadId, {
        id: threadId,
        kind: 'card',
        title: c.title,
        parent_thread_id: null,
        parent_node_id: null,
        card_id: c.id,
        hidden: false,
        last_read_node_id: null,
        latest_node_id: null,
        slot_hint: null,
        running: false,
        created_at: now,
        updated_at: now,
      });
      // The card thread's first node is the card itself (§4.8 card threads).
      const seedNode = baseNode({
        id: this.nextNodeId++,
        thread_id: threadId,
        role: 'context',
        kind: 'context_item',
        content: JSON.stringify({ kind: c.kind, title: c.title, body: c.body, data: c.data }),
        data: { purpose: 'card_seed' },
        created_at: now,
      });
      this.nodes.push(seedNode);
      this.upsert({ ...c, thread_id: threadId, updated_at: Math.max(c.updated_at + 1, this.now()) });
    }
    const user = this.addNode({
      thread_id: threadId,
      role: 'user',
      kind: 'message',
      content: text,
      data: { mode: 'send' },
    });
    this.touchThread(threadId);
    const run = await this.startRun(threadId, text);
    return this.json(res, 202, { thread_id: threadId, node_id: user.id, run_id: run.id });
  }

  decideCardApproval(res: ServerResponse, id: string, b: Record<string, unknown>): void {
    const a = this.homeApprovals.get(id)!;
    if (a.state !== 'pending') {
      this.err(res, 409, 'already_decided', 'This approval was already decided.');
      return;
    }
    a.state = b.decision === 'approve' ? 'approved' : 'rejected';
    a.decided_at = Date.now();
    if (typeof b.note === 'string') a.note = b.note;
    this.emit('approval.decided', { approval: a });
    if (a.card_id) {
      const cardId = a.card_id;
      this.later(() => this.removeCard(cardId, 'done'), 900);
    }
    this.json(res, 200, { approval: a });
  }

  async homeControl(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const raw = await this.readBody(req);
    const b = raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {};
    switch (path) {
      case '/__mock/home/reset':
        this.homeNow = typeof b.now === 'number' ? b.now : null;
        this.resetHome(b.cards === 'empty' ? 'empty' : 'seed');
        if (Array.isArray(b.only)) {
          const keep = new Set(b.only as string[]);
          for (const id of [...this.cards.keys()]) if (!keep.has(id)) this.cards.delete(id);
        }
        return this.json(res, 200, { ok: true, cards: [...this.cards.keys()] });
      case '/__mock/home/upsert':
        this.upsert(b.card as Card);
        return this.json(res, 200, { ok: true });
      case '/__mock/home/remove':
        this.removeCard(String(b.id), (b.reason as CardRemoveReason) ?? 'removed');
        return this.json(res, 200, { ok: true });
      case '/__mock/home/announce-approvals':
        for (const a of this.homeApprovals.values()) {
          this.approvals.set(a.id, a);
          this.emit('approval.created', { approval: a });
        }
        return this.json(res, 200, { ok: true });
      case '/__mock/home/tick':
        return this.json(res, 200, { ok: true, card: this.tick() });
      case '/__mock/home/delay':
        this.actionDelayMs = typeof b.actionMs === 'number' ? b.actionMs : 60;
        return this.json(res, 200, { ok: true });
      case '/__mock/home/fail':
        this.failCards = b.on !== false;
        return this.json(res, 200, { ok: true });
      case '/__mock/home/state':
        return this.json(res, 200, {
          cards: [...this.cards.values()].map((c) => ({
            id: c.id,
            state: c.state,
            engaged_at: c.engaged_at,
            thread_id: c.thread_id,
          })),
          approval: [...this.homeApprovals.values()].map((a) => ({ id: a.id, state: a.state, note: a.note ?? null })),
          approvalCardId: APPROVAL_CARD_ID,
        });
      default:
        return this.err(res, 404, 'not_found', path);
    }
  }
}

export async function startHomeMockBackend(opts: HomeMockOptions = {}): Promise<HomeMockBackend> {
  const m = new HomeMockBackend(opts);
  await m.listen();
  return m;
}
