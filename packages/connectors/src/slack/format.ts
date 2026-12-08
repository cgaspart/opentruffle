import type { SlackAuthTest, SlackClient, SlackConversation, SlackMessage, SlackUser } from './client.js';
import { SlackAuthError } from './client.js';

/** Message subtypes that carry no conversational content. */
export const SKIP_SUBTYPES: ReadonlySet<string> = new Set([
  'channel_join',
  'channel_leave',
  'channel_topic',
  'channel_purpose',
  'channel_name',
  'channel_archive',
  'channel_unarchive',
  'channel_convert_to_private',
  'channel_convert_to_public',
  'group_join',
  'group_leave',
  'group_topic',
  'group_purpose',
  'group_name',
  'group_archive',
  'group_unarchive',
  'pinned_item',
  'unpinned_item',
  'bot_add',
  'bot_remove',
  'ekm_access_denied',
  'message_deleted',
  'message_changed',
  'tombstone',
  'joiner_notification',
  'sh_room_created',
  'huddle_thread',
]);

/** Display name for a Slack user. */
export function userDisplayName(u: SlackUser): string {
  return u.profile?.display_name?.trim() || u.profile?.real_name?.trim() || u.real_name?.trim() || u.name || u.id;
}

/**
 * Users looked up per workspace, kept across background cycles so `users.info` lookups do not
 * eat each cycle's call budget. Entries expire after `ttlMs`; at most `maxWorkspaces` workspaces
 * (least recently used first out) of at most `maxUsers` users each are kept.
 */
export class SlackUserCache {
  private readonly spaces = new Map<string, { created: number; users: Map<string, SlackUser | null> }>();

  constructor(
    private readonly o: { ttlMs?: number; maxWorkspaces?: number; maxUsers?: number; now?: () => number } = {},
  ) {}

  /** The user map for one connection's workspace (a fresh one once the old one expired). */
  forWorkspace(key: string): Map<string, SlackUser | null> {
    const now = (this.o.now ?? Date.now)();
    const hit = this.spaces.get(key);
    this.spaces.delete(key);
    const space = hit && now - hit.created < (this.o.ttlMs ?? 6 * 3600_000) ? hit : { created: now, users: new Map() };
    if (space.users.size > (this.o.maxUsers ?? 5000)) space.users.clear();
    this.spaces.set(key, space);
    for (const old of this.spaces.keys()) {
      if (this.spaces.size <= (this.o.maxWorkspaces ?? 32)) break;
      this.spaces.delete(old);
    }
    return space.users;
  }
}

/** The process-wide cache the built-in Slack app shares between cycles. */
export const sharedSlackUserCache = new SlackUserCache();

/** Caches user names for one client (users.info, falling back to the raw id). */
export class SlackDirectory {
  private users = new Map<string, SlackUser | null>();

  constructor(private readonly client: SlackClient) {}

  /** Use (and fill) a longer-lived user map, keeping what this directory already resolved. */
  adopt(users: Map<string, SlackUser | null>): void {
    for (const [id, u] of this.users) if (u || !users.has(id)) users.set(id, u);
    this.users = users;
  }

  remember(u: SlackUser): void {
    this.users.set(u.id, u);
  }

  async user(id: string, signal?: AbortSignal): Promise<SlackUser | null> {
    if (this.users.has(id)) return this.users.get(id) ?? null;
    try {
      const res = await this.client.call<{ user: SlackUser }>('users.info', { user: id }, signal);
      this.users.set(id, res.user);
      return res.user;
    } catch (err) {
      if (err instanceof SlackAuthError) throw err;
      this.users.set(id, null);
      return null;
    }
  }

  async name(id: string, signal?: AbortSignal): Promise<string> {
    const u = await this.user(id, signal);
    return u ? userDisplayName(u) : id;
  }

  /** Resolve every `<@U…>` mention and the authors of `messages` in one pass. */
  async prime(messages: SlackMessage[], signal?: AbortSignal): Promise<void> {
    const ids = new Set<string>();
    for (const m of messages) {
      if (m.user) ids.add(m.user);
      for (const match of (m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)) ids.add(match[1]!);
    }
    for (const id of ids) await this.user(id, signal);
  }

  /** Synchronous lookup of an already-resolved user. */
  cached(id: string): string {
    const u = this.users.get(id);
    return u ? userDisplayName(u) : id;
  }
}

const unescapeHtml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Turn Slack mrkdwn control sequences into readable text (mentions resolved through `dir`). */
export function renderSlackText(text: string, dir: Pick<SlackDirectory, 'cached'>): string {
  const out = text.replace(/<([^<>]+)>/g, (_whole, inner: string) => {
    const [target = '', label] = inner.split('|', 2) as [string, string | undefined];
    if (target.startsWith('@')) return `@${label ?? dir.cached(target.slice(1))}`;
    if (target.startsWith('#')) return `#${label ?? target.slice(1)}`;
    if (target.startsWith('!subteam^')) return label ?? '@group';
    if (target.startsWith('!date^')) return label ?? target;
    if (target.startsWith('!')) return `@${target.slice(1)}`;
    const url = unescapeHtml(target);
    if (label && unescapeHtml(label) !== url && unescapeHtml(label) !== url.replace(/^mailto:/, '')) {
      return `${unescapeHtml(label)} (${url})`;
    }
    return url.replace(/^mailto:/, '');
  });
  return unescapeHtml(out);
}

/** Full text of a message: body, attachment fallbacks and file names. */
export function messageBody(m: SlackMessage, dir: Pick<SlackDirectory, 'cached'>): string {
  const parts: string[] = [];
  const text = renderSlackText(m.text ?? '', dir).trim();
  if (text) parts.push(text);
  for (const a of m.attachments ?? []) {
    const t = [a.title, a.text ?? a.fallback].filter(Boolean).join(': ').trim();
    if (t && !text.includes(t)) parts.push(`[attachment] ${renderSlackText(t, dir)}`);
  }
  for (const f of m.files ?? []) parts.push(`[file] ${f.title || f.name || f.id || 'file'}`);
  return parts.join('\n');
}

export function messageAuthor(m: SlackMessage, dir: Pick<SlackDirectory, 'cached'>): string {
  if (m.user) return dir.cached(m.user);
  return m.bot_profile?.name || m.username || (m.bot_id ? `bot ${m.bot_id}` : 'unknown');
}

/** Human name of a conversation: `#general`, `DM with Maya`, `group DM (a, b)`. */
export function conversationName(c: SlackConversation, dir: Pick<SlackDirectory, 'cached'>): string {
  if (c.is_im) return `DM with ${c.user ? dir.cached(c.user) : 'unknown'}`;
  if (c.is_mpim) {
    const names = (c.name ?? '')
      .replace(/^mpdm-/, '')
      .replace(/-\d+$/, '')
      .split('--')
      .filter(Boolean);
    return names.length ? `group DM (${names.join(', ')})` : 'group DM';
  }
  return `#${c.name ?? c.id}`;
}

export const isDirect = (c: SlackConversation): boolean => Boolean(c.is_im || c.is_mpim);

/** Slack ts (`1700000000.000100`) → Unix ms. */
export function tsToMs(ts: string): number {
  return Math.round(Number.parseFloat(ts) * 1000);
}

/** Unix ms → Slack ts string usable as `oldest`/`latest`. */
export function msToTs(ms: number): string {
  return (ms / 1000).toFixed(6);
}

/** Compare Slack timestamps numerically (they are fixed-point decimals). */
export function tsCompare(a: string, b: string): number {
  const [as = '0', af = ''] = a.split('.');
  const [bs = '0', bf = ''] = b.split('.');
  const d = Number(as) - Number(bs);
  if (d !== 0) return d;
  return Number(af.padEnd(6, '0')) - Number(bf.padEnd(6, '0'));
}

export const tsMax = (a: string | undefined, b: string): string => (a === undefined || tsCompare(b, a) > 0 ? b : a);

/** Web permalink built from `auth.test`'s workspace URL (no extra API call). */
export function permalink(auth: Pick<SlackAuthTest, 'url'>, channel: string, ts: string, threadTs?: string): string {
  const base = auth.url.endsWith('/') ? auth.url : `${auth.url}/`;
  const link = `${base}archives/${channel}/p${ts.replace('.', '')}`;
  return threadTs && threadTs !== ts ? `${link}?thread_ts=${threadTs}&cid=${channel}` : link;
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

export function isoTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
