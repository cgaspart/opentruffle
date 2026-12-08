import type { ConnectionCtx } from '@opentruffle/shared';
import {
  SlackApiError,
  SlackAuthError,
  type SlackAuthTest,
  SlackClient,
  type SlackClientOptions,
  type SlackConversation,
  type SlackUser,
} from './client.js';
import { SlackDirectory, userDisplayName } from './format.js';

export const CONVERSATION_TYPES = 'public_channel,private_channel,mpim,im';

export interface SlackRuntimeOptions {
  baseUrl?: string;
  sleep?: SlackClientOptions['sleep'];
  maxRetries?: number;
  timeoutMs?: number;
}

/** The secret keys a Slack connection may carry its user token under. */
export const TOKEN_KEYS = ['user_token', 'access_token'] as const;

export async function slackToken(conn: ConnectionCtx): Promise<string> {
  for (const key of TOKEN_KEYS) {
    const v = (await conn.secret(key))?.trim();
    if (v) return v;
  }
  throw new SlackAuthError('auth', 'not_authed');
}

const ID_RE = /^[CGD][A-Z0-9]{6,}$/;
const USER_ID_RE = /^[UW][A-Z0-9]{6,}$/;

/** One connection's view of a Slack workspace: client, user directory and member conversations. */
export class SlackWorkspace {
  readonly dir: SlackDirectory;
  private authInfo: SlackAuthTest | undefined;
  private convs: SlackConversation[] | undefined;
  private allUsers: SlackUser[] | undefined;

  constructor(readonly client: SlackClient) {
    this.dir = new SlackDirectory(client);
  }

  static async open(conn: ConnectionCtx, o: SlackRuntimeOptions = {}): Promise<SlackWorkspace> {
    const token = await slackToken(conn);
    return new SlackWorkspace(
      new SlackClient({
        token,
        fetch: conn.fetch,
        ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
        ...(o.sleep ? { sleep: o.sleep } : {}),
        ...(o.maxRetries !== undefined ? { maxRetries: o.maxRetries } : {}),
        ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
      }),
    );
  }

  async auth(signal?: AbortSignal): Promise<SlackAuthTest> {
    this.authInfo ??= await this.client.call<SlackAuthTest>('auth.test', {}, signal);
    return this.authInfo;
  }

  /** Conversations the user is a member of (channels, private channels, group DMs, DMs). */
  async conversations(signal?: AbortSignal): Promise<SlackConversation[]> {
    this.convs ??= await this.client.collect<SlackConversation>(
      'users.conversations',
      { types: CONVERSATION_TYPES, exclude_archived: true, limit: 200 },
      'channels',
      { maxPages: 30, ...(signal ? { signal } : {}) },
    );
    return this.convs;
  }

  /** Every workspace member (bounded), for name and email lookups. */
  async users(signal?: AbortSignal): Promise<SlackUser[]> {
    if (!this.allUsers) {
      this.allUsers = await this.client.collect<SlackUser>('users.list', { limit: 200 }, 'members', {
        maxPages: 25,
        ...(signal ? { signal } : {}),
      });
      for (const u of this.allUsers) this.dir.remember(u);
    }
    return this.allUsers;
  }

  /**
   * Resolve a user from an id, an email, `@handle`, or a display/real name. Without `exact`, a
   * unique partial name match is accepted (read tools); with it (write tools) partial matches are
   * only offered as candidates.
   */
  async resolveUser(ref: string, signal?: AbortSignal, o: { exact?: boolean } = {}): Promise<SlackUser> {
    const q = ref.trim().replace(/^<@([^|>]+)(?:\|[^>]*)?>$/, '$1');
    if (USER_ID_RE.test(q)) {
      const u = await this.dir.user(q, signal);
      if (u) return u;
      throw new SlackApiError('users.info', 'user_not_found');
    }
    if (q.includes('@') && !q.startsWith('@')) {
      const res = await this.client.call<{ user: SlackUser }>('users.lookupByEmail', { email: q }, signal);
      this.dir.remember(res.user);
      return res.user;
    }
    const needle = q.replace(/^@/, '').toLowerCase();
    const users = (await this.users(signal)).filter((u) => !u.deleted);
    const exact = users.filter((u) =>
      [u.name, u.profile?.display_name, u.profile?.real_name, u.real_name].some((n) => n?.toLowerCase() === needle),
    );
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) throw new AmbiguousRefError(ref, exact.map(describeUser));
    const partial = users.filter((u) =>
      [u.name, u.profile?.display_name, u.profile?.real_name, u.real_name].some((n) =>
        n?.toLowerCase().includes(needle),
      ),
    );
    if (o.exact && partial.length) throw new AmbiguousRefError(ref, partial.slice(0, 10).map(describeUser), true);
    if (partial.length === 1) return partial[0]!;
    if (partial.length > 1) throw new AmbiguousRefError(ref, partial.slice(0, 10).map(describeUser));
    throw new SlackApiError('users.list', 'user_not_found');
  }

  /**
   * Resolve a conversation reference: an id (`C…`, `G…`, `D…`), `#channel`, a channel name,
   * or a person (`@handle`, name, email, `U…`) meaning the DM with them. With `openDm`, a DM that
   * does not exist yet is opened (`conversations.open`), which only a write tool should do.
   * `exact` (write tools) refuses partial name matches for people.
   */
  async resolveConversation(
    ref: string,
    o: { signal?: AbortSignal; openDm?: boolean; exact?: boolean } = {},
  ): Promise<SlackConversation> {
    const q = ref.trim().replace(/^<#([^|>]+)(?:\|[^>]*)?>$/, '$1');
    const convs = await this.conversations(o.signal);
    if (ID_RE.test(q)) {
      const known = convs.find((c) => c.id === q);
      if (known) return known;
      const res = await this.client.call<{ channel: SlackConversation }>(
        'conversations.info',
        { channel: q },
        o.signal,
      );
      return res.channel;
    }
    if (!q.startsWith('@')) {
      const name = q.replace(/^#/, '').toLowerCase();
      const byName = convs.find((c) => !c.is_im && !c.is_mpim && c.name?.toLowerCase() === name);
      if (byName) return byName;
      if (q.startsWith('#')) throw new SlackApiError('users.conversations', 'channel_not_found');
    }
    const user = await this.resolveUser(q, o.signal, { exact: Boolean(o.exact) });
    const dm = convs.find((c) => c.is_im && c.user === user.id);
    if (dm) return dm;
    if (!o.openDm) {
      throw new SlackApiError('users.conversations', 'channel_not_found');
    }
    const res = await this.client.call<{ channel: SlackConversation }>(
      'conversations.open',
      { users: user.id, return_im: true },
      o.signal,
    );
    const opened: SlackConversation = { ...res.channel, is_im: true, user: res.channel.user ?? user.id };
    this.convs?.push(opened);
    return opened;
  }
}

function describeUser(u: SlackUser): string {
  const email = u.profile?.email ? ` <${u.profile.email}>` : '';
  return `${userDisplayName(u)} (@${u.name ?? u.id}, ${u.id})${email}`;
}

export class AmbiguousRefError extends SlackApiError {
  constructor(
    readonly ref: string,
    readonly candidates: string[],
    /** Only partial matches exist and the caller needs an exact one. */
    readonly inexact = false,
  ) {
    super('resolve', 'ambiguous');
    this.name = 'AmbiguousRefError';
  }

  override describe(): string {
    if (this.inexact) {
      return `"${this.ref}" is not an exact match for any Slack channel or user, so nothing was sent. Did you mean one of: ${this.candidates.join('; ')}? Use the exact @handle, email or id.`;
    }
    return `"${this.ref}" matches several Slack users; use one of: ${this.candidates.join('; ')}`;
  }
}
