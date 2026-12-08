/** A stateful Slack Web API double backed by `fixtures/slack/workspace.json`. */
import { fixture, type MockHttp, type MockReply, type MockRequest } from './helpers.js';

interface Msg {
  ts: string;
  user?: string;
  text?: string;
  thread_ts?: string;
  subtype?: string;
  [k: string]: unknown;
}

interface Workspace {
  token: string;
  auth: Record<string, unknown> & { user_id: string };
  conversations: { id: string; is_im?: boolean; user?: string; name?: string }[];
  users: { id: string; name: string; profile?: { email?: string } }[];
  history: Record<string, Msg[]>;
  replies: Record<string, Msg[]>;
  search: { total: number; matches: unknown[] };
}

const num = (ts: string) => Number.parseFloat(ts);

export class FakeSlack {
  readonly ws: Workspace = fixture<Workspace>('slack/workspace.json');
  /** Per-method queue of replies served before the normal behaviour (fault injection). */
  readonly faults = new Map<string, MockReply[]>();
  calls: { method: string; params: Record<string, unknown> }[] = [];
  private seq = 0;

  constructor(http: MockHttp) {
    http.route('https://slack.com', (req) => this.handle(req));
  }

  callsTo(method: string) {
    return this.calls.filter((c) => c.method === method);
  }

  fault(method: string, ...replies: MockReply[]) {
    this.faults.set(method, [...(this.faults.get(method) ?? []), ...replies]);
  }

  post(channel: string, msg: Msg) {
    const list = this.ws.history[channel] ?? [];
    list.push(msg);
    this.ws.history[channel] = list;
  }

  reply(channel: string, threadTs: string, msg: Msg) {
    const key = `${channel}:${threadTs}`;
    const replies = this.ws.replies[key] ?? [];
    replies.push({ ...msg, thread_ts: threadTs });
    this.ws.replies[key] = replies;
    const parent = this.ws.history[channel]?.find((m) => m.ts === threadTs);
    if (parent) {
      parent.reply_count = ((parent.reply_count as number | undefined) ?? 0) + 1;
      parent.latest_reply = msg.ts;
    }
  }

  /**
   * Evaluate the structured queries the background cycle sends (`<@U>`, `from:<@U>`, `is:thread`,
   * `after:YYYY-MM-DD`) over history and replies; free-text queries get the fixture's results.
   */
  private search(query: string): unknown[] | null {
    const mention = /(?:^|\s)<@([UW][A-Z0-9]+)>/.exec(query)?.[1];
    const from = /from:<@([UW][A-Z0-9]+)>/.exec(query)?.[1];
    if (!mention && !from) return null;
    const thread = /\bis:thread\b/.test(query);
    const after = /after:(\d{4}-\d{2}-\d{2})/.exec(query)?.[1];
    // Slack's after: is exclusive of the named day.
    const floor = after ? Date.parse(`${after}T00:00:00Z`) / 1000 + 86_400 : 0;
    const out: { m: Msg; channel: string }[] = [];
    for (const [channel, msgs] of Object.entries(this.ws.history)) for (const m of msgs) out.push({ m, channel });
    for (const [key, msgs] of Object.entries(this.ws.replies)) {
      const channel = key.split(':')[0]!;
      for (const m of msgs) out.push({ m, channel });
    }
    return out
      .filter(({ m }) => !m.subtype && num(m.ts) >= floor)
      .filter(({ m }) => !mention || (m.text ?? '').includes(`<@${mention}>`))
      .filter(({ m }) => !from || m.user === from)
      .filter(({ m }) => !thread || (m.thread_ts && m.thread_ts !== m.ts))
      .sort((a, b) => num(b.m.ts) - num(a.m.ts))
      .map(({ m, channel }) => {
        const conv = this.ws.conversations.find((c) => c.id === channel);
        const link = `https://acme.slack.com/archives/${channel}/p${m.ts.replace('.', '')}`;
        const { thread_ts: threadTs, ...rest } = m;
        return {
          ...rest,
          channel: { id: channel, ...(conv?.name ? { name: conv.name } : {}) },
          permalink: threadTs && threadTs !== m.ts ? `${link}?thread_ts=${threadTs}&cid=${channel}` : link,
        };
      });
  }

  private handle(req: MockRequest): MockReply {
    const method = req.path.replace(/^\/api\//, '');
    const p = req.params as Record<string, string>;
    this.calls.push({ method, params: p });
    const queued = this.faults.get(method);
    if (queued?.length) return queued.shift()!;
    if (req.headers.authorization !== `Bearer ${this.ws.token}`) return ok({ ok: false, error: 'invalid_auth' });
    switch (method) {
      case 'auth.test':
        return ok({ ok: true, ...this.ws.auth });
      case 'users.conversations':
        return ok({ ok: true, channels: this.ws.conversations, response_metadata: { next_cursor: '' } });
      case 'users.info': {
        const user = this.ws.users.find((u) => u.id === p.user);
        return ok(user ? { ok: true, user } : { ok: false, error: 'user_not_found' });
      }
      case 'users.list':
        return ok({ ok: true, members: this.ws.users, response_metadata: { next_cursor: '' } });
      case 'users.lookupByEmail': {
        const user = this.ws.users.find((u) => u.profile?.email === p.email);
        return ok(user ? { ok: true, user } : { ok: false, error: 'users_not_found' });
      }
      case 'conversations.info': {
        const channel = this.ws.conversations.find((c) => c.id === p.channel);
        return ok(channel ? { ok: true, channel } : { ok: false, error: 'channel_not_found' });
      }
      case 'conversations.open': {
        let dm = this.ws.conversations.find((c) => c.is_im && c.user === p.users);
        if (!dm) {
          dm = { id: `D0NEW${++this.seq}`, is_im: true, user: p.users };
          this.ws.conversations.push(dm);
        }
        return ok({ ok: true, channel: dm });
      }
      case 'conversations.history': {
        const all = this.ws.history[p.channel!];
        if (!all) return ok({ ok: false, error: 'channel_not_found' });
        const inclusive = p.inclusive === 'true';
        let msgs = all.filter((m) => !m.thread_ts || m.thread_ts === m.ts || m.subtype === 'thread_broadcast');
        if (p.oldest) msgs = msgs.filter((m) => (inclusive ? num(m.ts) >= num(p.oldest!) : num(m.ts) > num(p.oldest!)));
        if (p.latest) msgs = msgs.filter((m) => (inclusive ? num(m.ts) <= num(p.latest!) : num(m.ts) < num(p.latest!)));
        msgs = [...msgs].sort((a, b) => num(b.ts) - num(a.ts));
        const limit = Number(p.limit ?? 100);
        const offset = Number(p.cursor ?? 0);
        const page = msgs.slice(offset, offset + limit);
        const more = offset + limit < msgs.length;
        return ok({
          ok: true,
          messages: page,
          has_more: more,
          response_metadata: { next_cursor: more ? String(offset + limit) : '' },
        });
      }
      case 'conversations.replies': {
        const key = `${p.channel}:${p.ts}`;
        const parent = this.ws.history[p.channel!]?.find((m) => m.ts === p.ts);
        if (!parent) return ok({ ok: false, error: 'thread_not_found' });
        let replies = this.ws.replies[key] ?? [];
        if (p.oldest) replies = replies.filter((m) => num(m.ts) > num(p.oldest!));
        return ok({ ok: true, messages: [parent, ...replies], has_more: false });
      }
      case 'chat.postMessage': {
        const ts = `${1796731300 + ++this.seq}.000100`;
        const msg: Msg = { type: 'message', user: this.ws.auth.user_id, text: p.text, ts };
        if (p.thread_ts) this.reply(p.channel!, p.thread_ts, msg);
        else this.post(p.channel!, msg);
        return ok({ ok: true, channel: p.channel, ts, message: msg });
      }
      case 'reactions.add':
        return ok({ ok: true });
      case 'search.messages': {
        const structured = this.search(p.query ?? '');
        if (!structured) return ok({ ok: true, query: p.query, messages: this.ws.search });
        return ok({ ok: true, query: p.query, messages: { total: structured.length, matches: structured } });
      }
      default:
        return ok({ ok: false, error: 'unknown_method' });
    }
  }
}

function ok(json: unknown): MockReply {
  return { status: 200, json };
}
