/** A stateful Discord REST API double backed by `fixtures/discord/world.json`. */
import { fixture, type MockHttp, type MockReply, type MockRequest } from './helpers.js';

interface Msg {
  id: string;
  type: number;
  content: string;
  author: { id: string; username: string };
  [k: string]: unknown;
}

interface Chan {
  id: string;
  type: number;
  name?: string;
  guild_id?: string;
  last_message_id?: string | null;
  recipients?: { id: string; username: string; global_name?: string | null }[];
}

interface World {
  token: string;
  me: { id: string; username: string; global_name?: string; bot: boolean };
  users: { id: string; username: string; global_name: string | null }[];
  guilds: { id: string; name: string }[];
  channels: Record<string, Chan[]>;
  threads: Record<string, Chan[]>;
  forbidden: string[];
  dms: Chan[];
  messages: Record<string, Msg[]>;
}

const big = (s: string) => BigInt(s);

export class FakeDiscord {
  readonly w: World = fixture<World>('discord/world.json');
  readonly faults = new Map<string, MockReply[]>();
  calls: { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }[] = [];
  /** `GET /oauth2/applications/@me` (null → 404, as for a token without that access). */
  application: { id: string; owner?: { id: string; username: string } } | null = null;
  private seq = 0n;

  constructor(http: MockHttp) {
    http.route('https://discord.com', (req) => this.handle(req));
  }

  /** Calls whose `METHOD path` matches. */
  callsTo(method: string, path: string | RegExp) {
    return this.calls.filter(
      (c) => c.method === method && (typeof path === 'string' ? c.path === path : path.test(c.path)),
    );
  }

  fault(key: string, ...replies: MockReply[]) {
    this.faults.set(key, [...(this.faults.get(key) ?? []), ...replies]);
  }

  /** Post a message as someone else (updates the channel's last_message_id). */
  post(channelId: string, msg: Msg) {
    const list = this.w.messages[channelId] ?? [];
    list.push(msg);
    this.w.messages[channelId] = list;
    const c = this.findChannel(channelId);
    if (c) c.last_message_id = msg.id;
  }

  findChannel(id: string): Chan | undefined {
    for (const list of [...Object.values(this.w.channels), ...Object.values(this.w.threads), this.w.dms]) {
      const hit = list.find((c) => c.id === id);
      if (hit) return hit;
    }
    return undefined;
  }

  private handle(req: MockRequest): MockReply {
    const path = req.path.replace(/^\/api\/v10/, '');
    const key = `${req.method} ${path}`;
    this.calls.push({ method: req.method, path, query: req.url.searchParams, body: req.params });
    const queued = this.faults.get(key);
    if (queued?.length) return queued.shift()!;
    if (req.headers.authorization !== `Bot ${this.w.token}`) return err(401, 0, '401: Unauthorized');
    const q = req.url.searchParams;

    if (key === 'GET /users/@me') return ok(this.w.me);
    if (key === 'GET /users/@me/guilds') return ok(this.w.guilds);
    if (key === 'GET /oauth2/applications/@me') {
      return this.application ? ok(this.application) : err(404, 0, '404: Not Found');
    }
    if (key === 'POST /users/@me/channels') {
      const rid = String(req.params.recipient_id);
      let dm = this.w.dms.find((d) => d.recipients?.[0]?.id === rid);
      if (!dm) {
        const user = this.w.users.find((u) => u.id === rid);
        if (!user) return err(400, 50035, 'Invalid Form Body');
        dm = { id: `17000000000000000${++this.seq}`, type: 1, recipients: [user], last_message_id: null };
        this.w.dms.push(dm);
      }
      return ok(dm);
    }
    const userId = /^\/users\/(\d+)$/.exec(path)?.[1];
    if (userId && req.method === 'GET') {
      const user = this.w.users.find((u) => u.id === userId);
      return user ? ok(user) : err(404, 10013, 'Unknown User');
    }
    const guildChannels = /^\/guilds\/(\d+)\/channels$/.exec(path)?.[1];
    if (guildChannels) return ok(this.w.channels[guildChannels] ?? []);
    const guildThreads = /^\/guilds\/(\d+)\/threads\/active$/.exec(path)?.[1];
    if (guildThreads) return ok({ threads: this.w.threads[guildThreads] ?? [], members: [] });
    const searchGuild = /^\/guilds\/(\d+)\/members\/search$/.exec(path)?.[1];
    if (searchGuild) {
      const needle = (q.get('query') ?? '').toLowerCase();
      if (searchGuild !== this.w.guilds[0]!.id) return ok([]);
      return ok(
        this.w.users
          .filter((u) => u.username.startsWith(needle) || u.global_name?.toLowerCase().startsWith(needle))
          .map((user) => ({ user, nick: null })),
      );
    }
    const channelId = /^\/channels\/(\d+)$/.exec(path)?.[1];
    if (channelId) {
      const c = this.findChannel(channelId);
      return c ? ok(c) : err(404, 10003, 'Unknown Channel');
    }
    const id = /^\/channels\/(\d+)\/messages$/.exec(path)?.[1];
    if (id) {
      if (this.w.forbidden.includes(id)) return err(403, 50001, 'Missing Access');
      const c = this.findChannel(id);
      if (!c) return err(404, 10003, 'Unknown Channel');
      if (req.method === 'POST') {
        const msg: Msg = {
          id: String(big(c.last_message_id ?? '1579831158374400001') + 1000n + ++this.seq),
          channel_id: id,
          ...(c.guild_id ? { guild_id: c.guild_id } : {}),
          type: req.params.message_reference ? 19 : 0,
          content: String(req.params.content),
          author: this.w.me,
          timestamp: '2026-12-08T12:01:00.000000+00:00',
          mentions: [],
        };
        this.post(id, msg);
        return ok(msg);
      }
      let list = [...(this.w.messages[id] ?? [])].map((x) => ({ ...x, channel_id: id }));
      const after = q.get('after');
      const before = q.get('before');
      const limit = Number(q.get('limit') ?? 50);
      if (after) list = list.filter((x) => big(x.id) > big(after));
      if (before) list = list.filter((x) => big(x.id) < big(before));
      list.sort((a, b) => (big(a.id) < big(b.id) ? 1 : -1));
      // With `after`, Discord returns the oldest `limit` messages after it (still newest first).
      list = after ? list.slice(-limit) : list.slice(0, limit);
      return ok(list);
    }
    if (/^\/channels\/\d+\/messages\/\d+\/reactions\/[^/]+\/@me$/.test(path) && req.method === 'PUT') {
      return { status: 204 };
    }
    return err(404, 0, `404: Not Found (${key})`);
  }
}

function ok(json: unknown): MockReply {
  return { status: 200, json };
}

function err(status: number, code: number, message: string): MockReply {
  return { status, json: { code, message } };
}
