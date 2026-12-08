import { type REST, Routes } from 'discord.js';
import { dcCall, isNoAccess } from './client.js';

// Structural views of the Discord REST objects the connector reads.

export interface DUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DGuild {
  id: string;
  name: string;
}

export interface DChannel {
  id: string;
  type: number;
  name?: string | null;
  guild_id?: string;
  parent_id?: string | null;
  last_message_id?: string | null;
  topic?: string | null;
  recipients?: DUser[];
}

export interface DMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DUser;
  content: string;
  timestamp: string;
  edited_timestamp?: string | null;
  type: number;
  mentions?: DUser[];
  mention_everyone?: boolean;
  attachments?: { filename: string; url?: string }[];
  embeds?: { title?: string; description?: string; url?: string }[];
  sticker_items?: { name: string }[];
  referenced_message?: DMessage | null;
  message_reference?: { message_id?: string; channel_id?: string; guild_id?: string };
}

/** Channel types that carry messages (text, voice text chat, announcements, threads). */
export const MESSAGE_CHANNEL_TYPES: ReadonlySet<number> = new Set([0, 2, 5, 10, 11, 12, 13]);
export const DM_TYPES: ReadonlySet<number> = new Set([1, 3]);
export const THREAD_TYPES: ReadonlySet<number> = new Set([10, 11, 12]);

export const userName = (u: DUser): string => u.global_name?.trim() || u.username;

const SNOWFLAKE = /^\d{15,21}$/;

export class DiscordRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiscordRefError';
  }
}

/** One bot token's view of Discord: guilds, channels and DMs (cached per instance). */
export class DiscordBot {
  private meUser: DUser | undefined;
  private guildList: DGuild[] | undefined;
  private readonly channelCache = new Map<string, DChannel[]>();
  private readonly byId = new Map<string, DChannel>();

  /**
   * `rest` serves reads and idempotent calls (retried on 5xx/timeouts by discord.js); `writer`
   * (default: `rest`) serves message posts and should be created with `retries: 0`, since a
   * repeated POST after a 5xx or timeout can post the same message twice.
   */
  readonly writer: REST;

  constructor(
    readonly rest: REST,
    writer?: REST,
  ) {
    this.writer = writer ?? rest;
  }

  async me(signal?: AbortSignal): Promise<DUser> {
    this.meUser ??= await dcCall<DUser>(() => this.rest.get(Routes.user('@me'), { signal }));
    return this.meUser;
  }

  async guilds(signal?: AbortSignal): Promise<DGuild[]> {
    if (!this.guildList) {
      const out: DGuild[] = [];
      let after: string | undefined;
      for (let page = 0; page < 10; page++) {
        const q = new URLSearchParams({ limit: '200' });
        if (after) q.set('after', after);
        const batch = await dcCall<DGuild[]>(() => this.rest.get(Routes.userGuilds(), { query: q, signal }));
        out.push(...batch);
        if (batch.length < 200) break;
        after = batch.at(-1)!.id;
      }
      this.guildList = out;
    }
    return this.guildList;
  }

  /** Message-carrying channels of a guild, including active threads. */
  async channels(guildId: string, signal?: AbortSignal): Promise<DChannel[]> {
    const hit = this.channelCache.get(guildId);
    if (hit) return hit;
    const all = await dcCall<DChannel[]>(() => this.rest.get(Routes.guildChannels(guildId), { signal }));
    let threads: DChannel[] = [];
    try {
      const res = await dcCall<{ threads: DChannel[] }>(() =>
        this.rest.get(Routes.guildActiveThreads(guildId), { signal }),
      );
      threads = res.threads ?? [];
    } catch (err) {
      if (!isNoAccess(err)) throw err;
    }
    const list = [...all, ...threads]
      .filter((c) => MESSAGE_CHANNEL_TYPES.has(c.type))
      .map((c) => ({ ...c, guild_id: c.guild_id ?? guildId }));
    this.channelCache.set(guildId, list);
    for (const c of list) this.byId.set(c.id, c);
    return list;
  }

  async allChannels(signal?: AbortSignal): Promise<DChannel[]> {
    const out: DChannel[] = [];
    for (const g of await this.guilds(signal)) {
      try {
        out.push(...(await this.channels(g.id, signal)));
      } catch (err) {
        if (!isNoAccess(err)) throw err;
      }
    }
    return out;
  }

  async channel(id: string, signal?: AbortSignal): Promise<DChannel> {
    const hit = this.byId.get(id);
    if (hit) return hit;
    const c = await dcCall<DChannel>(() => this.rest.get(Routes.channel(id), { signal }));
    this.byId.set(c.id, c);
    return c;
  }

  remember(c: DChannel): void {
    this.byId.set(c.id, c);
  }

  /** Name of a known channel (for `<#id>` mentions); undefined when not cached. */
  channelName(id: string): string | undefined {
    return this.byId.get(id)?.name ?? undefined;
  }

  guildName(id: string | undefined): string | undefined {
    return id ? this.guildList?.find((g) => g.id === id)?.name : undefined;
  }

  /**
   * Resolve a channel reference: an id, `#name`, `name`, or `server/#name` (`server #name`).
   * Ambiguous names list the candidates.
   */
  async resolveChannel(ref: string, signal?: AbortSignal): Promise<DChannel> {
    const q = ref.trim().replace(/^<#(\d+)>$/, '$1');
    if (SNOWFLAKE.test(q)) return this.channel(q, signal);
    const m = /^(.*?)\s*(?:\/|\s)\s*#(.+)$/.exec(q);
    const guildPart = m?.[1]?.trim().toLowerCase();
    const name = (m ? m[2]! : q).replace(/^#/, '').trim().toLowerCase();
    const guilds = await this.guilds(signal);
    const scope = guildPart ? guilds.filter((g) => g.id === guildPart || g.name.toLowerCase() === guildPart) : guilds;
    if (guildPart && !scope.length) throw new DiscordRefError(`The bot is not in a server named "${m![1]}".`);
    const matches: DChannel[] = [];
    for (const g of scope) {
      try {
        matches.push(...(await this.channels(g.id, signal)).filter((c) => c.name?.toLowerCase() === name));
      } catch (err) {
        if (!isNoAccess(err)) throw err;
      }
    }
    if (matches.length === 1) return matches[0]!;
    if (!matches.length) throw new DiscordRefError(`No Discord channel named "${name}" is visible to the bot.`);
    throw new DiscordRefError(
      `"${ref}" matches several channels: ${matches
        .map((c) => `${this.guildName(c.guild_id) ?? c.guild_id}/#${c.name} (${c.id})`)
        .join('; ')}. Use the id or "server/#channel".`,
    );
  }

  /** Resolve a user from an id, `<@id>`, or a name searched across the bot's servers. */
  async resolveUser(ref: string, signal?: AbortSignal): Promise<DUser> {
    const q = ref.trim().replace(/^<@!?(\d+)>$/, '$1');
    if (SNOWFLAKE.test(q)) return dcCall<DUser>(() => this.rest.get(Routes.user(q), { signal }));
    const needle = q.replace(/^@/, '').toLowerCase();
    const found = new Map<string, DUser>();
    for (const g of await this.guilds(signal)) {
      try {
        const members = await dcCall<{ user?: DUser; nick?: string | null }[]>(() =>
          this.rest.get(Routes.guildMembersSearch(g.id), {
            query: new URLSearchParams({ query: needle, limit: '10' }),
            signal,
          }),
        );
        for (const mem of members) {
          if (!mem.user) continue;
          const names = [mem.user.username, mem.user.global_name, mem.nick].map((n) => n?.toLowerCase());
          if (names.includes(needle)) found.set(mem.user.id, mem.user);
        }
      } catch (err) {
        if (!isNoAccess(err)) throw err;
      }
    }
    const users = [...found.values()];
    if (users.length === 1) return users[0]!;
    if (!users.length)
      throw new DiscordRefError(`No member named "${ref}" found in the bot's servers; use their user id.`);
    throw new DiscordRefError(
      `"${ref}" matches several members: ${users.map((u) => `${userName(u)} (@${u.username}, ${u.id})`).join('; ')}.`,
    );
  }

  async openDm(userId: string, signal?: AbortSignal): Promise<DChannel> {
    const c = await dcCall<DChannel>(() =>
      this.rest.post(Routes.userChannels(), { body: { recipient_id: userId }, signal }),
    );
    this.byId.set(c.id, c);
    return c;
  }
}
