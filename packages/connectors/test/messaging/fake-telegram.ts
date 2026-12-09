/** A stateful Telegram Bot API double backed by `fixtures/telegram/updates.json`. */
import { fixture, type MockHttp, type MockReply, type MockRequest } from './helpers.js';

interface Fixture {
  token: string;
  me: { id: number; first_name: string; username: string; is_bot: boolean };
  updates: { update_id: number; [k: string]: unknown }[];
}

export class FakeTelegram {
  readonly fx: Fixture = fixture<Fixture>('telegram/updates.json');
  updates = [...this.fx.updates];
  readonly faults = new Map<string, MockReply[]>();
  calls: { method: string; params: Record<string, unknown> }[] = [];
  private nextMessageId = 1000;

  constructor(http: MockHttp) {
    http.route('https://api.telegram.org', (req) => this.handle(req));
  }

  callsTo(method: string) {
    return this.calls.filter((c) => c.method === method);
  }

  fault(method: string, ...replies: MockReply[]) {
    this.faults.set(method, [...(this.faults.get(method) ?? []), ...replies]);
  }

  private handle(req: MockRequest): MockReply {
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.path);
    if (!m) return { status: 404, json: { ok: false, error_code: 404, description: 'Not Found' } };
    const [, token, method] = m as unknown as [string, string, string];
    const p = req.params;
    this.calls.push({ method, params: p });
    const queued = this.faults.get(method);
    if (queued?.length) return queued.shift()!;
    if (token !== this.fx.token)
      return { status: 401, json: { ok: false, error_code: 401, description: 'Unauthorized' } };
    switch (method) {
      case 'getMe':
        return ok(this.fx.me);
      case 'getUpdates': {
        let offset = typeof p.offset === 'number' ? p.offset : undefined;
        // Like the Bot API server: an offset more than 10 past the newest update is not honoured and
        // the pending updates are returned from the oldest one.
        const newest = Math.max(0, ...this.updates.map((u) => u.update_id));
        if (offset !== undefined && this.updates.length && offset > newest + 10) offset = undefined;
        // Like Telegram: an offset confirms (drops) every earlier update.
        if (offset !== undefined) this.updates = this.updates.filter((u) => u.update_id >= offset);
        return ok(this.updates.slice(0, typeof p.limit === 'number' ? p.limit : 100));
      }
      case 'sendMessage': {
        const chatId = p.chat_id as number | string;
        const chat =
          chatId === 4242
            ? { id: 4242, type: 'private', first_name: 'Ana', last_name: 'Silva', username: 'anasilva' }
            : chatId === -1001234567890
              ? { id: -1001234567890, type: 'supergroup', title: 'Climbing crew' }
              : null;
        if (!chat)
          return { status: 400, json: { ok: false, error_code: 400, description: 'Bad Request: chat not found' } };
        return ok({
          message_id: this.nextMessageId++,
          date: 1796731300,
          chat,
          from: this.fx.me,
          text: p.text,
        });
      }
      case 'getChat':
        if (p.chat_id === -1001234567890) {
          return ok({ id: -1001234567890, type: 'supergroup', title: 'Climbing crew', description: 'Tuesdays 7pm' });
        }
        return { status: 400, json: { ok: false, error_code: 400, description: 'Bad Request: chat not found' } };
      case 'getChatMemberCount':
        return ok(14);
      case 'setMessageReaction':
        return ok(true);
      default:
        return { status: 404, json: { ok: false, error_code: 404, description: 'Not Found: method not found' } };
    }
  }
}

function ok(result: unknown): MockReply {
  return { status: 200, json: { ok: true, result } };
}
