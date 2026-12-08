import type { ConnectionCtx, ContextItemDraft, ContextSink, CycleResult } from '@opentruffle/shared';
import { DiscordAPIError, Routes } from 'discord.js';
import { type DChannel, DiscordBot, type DMessage, type DUser, userName } from './bot.js';
import {
  createDiscordRest,
  DiscordAuthError,
  type DiscordRuntimeOptions,
  dcCall,
  discordToken,
  isNoAccess,
  snowflakeAt,
  snowflakeCompare,
  snowflakeMax,
  snowflakeTime,
} from './client.js';
import { CONTENT_MESSAGE_TYPES, channelLabel, discordPriority, messageText, messageUrl, truncate } from './format.js';

export interface DiscordCycleOptions extends DiscordRuntimeOptions {
  /** Wall clock (Unix ms); injectable for tests. */
  now?: () => number;
  /** How far back a channel seen for the first time is read (default 1 day). */
  backfillDays?: number;
  /** Pages of 100 messages per channel per cycle (default 5). */
  maxPagesPerChannel?: number;
  /** Channel message reads per cycle; channels not reached are read next cycle (default 100). */
  maxChannelReadsPerCycle?: number;
}

const DAY_MS = 86_400_000;
const MAX_ITEM_CHARS = 4000;
const MAX_DMS = 200;
/** People who recently addressed the bot in a server (their DMs with it are looked up). */
const MAX_CONTACTS = 25;
/** DM channel lookups (`POST /users/@me/channels`, which never notifies anyone) per cycle. */
const MAX_DM_LOOKUPS = 10;

/** Persisted per-connection cursor (JSON in `connections.cursor`). */
export interface DiscordCursorState {
  v: 1;
  bot?: string;
  /** Newest message id read per channel (or the channel's last id when the bot cannot read it). */
  channels: Record<string, string>;
  /**
   * DM channels to poll. Discord has no REST call to list a bot's DMs, so these are the DMs the
   * bot opened (send tool) and the DM channels looked up for {@link dmUsers} candidates.
   */
  dms: string[];
  /** User id → DM channel id, for users whose DM channel with the bot is known. */
  dmUsers: Record<string, string>;
  /** People who recently mentioned or replied to the bot in a server, most recent last. */
  contacts: string[];
  /** The bot application's owner(s) (refreshed daily): their DMs with the bot are always polled. */
  owners?: { ids: string[]; at: number };
  /** Rotation offset over guild channels so a tight read budget still reaches every channel. */
  rr: number;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((d): d is string => typeof d === 'string') : []);

export function parseDiscordCursor(raw: string | undefined): DiscordCursorState {
  const fresh: DiscordCursorState = { v: 1, channels: {}, dms: [], dmUsers: {}, contacts: [], rr: 0 };
  if (!raw) return fresh;
  try {
    const v = JSON.parse(raw) as Partial<DiscordCursorState>;
    if (v?.v !== 1 || typeof v.channels !== 'object' || v.channels === null) return fresh;
    return {
      v: 1,
      ...(typeof v.bot === 'string' ? { bot: v.bot } : {}),
      channels: { ...v.channels },
      dms: strings(v.dms),
      dmUsers: Object.fromEntries(
        Object.entries(typeof v.dmUsers === 'object' && v.dmUsers !== null ? v.dmUsers : {}).filter(
          (e): e is [string, string] => typeof e[1] === 'string',
        ),
      ),
      contacts: strings(v.contacts).slice(-MAX_CONTACTS),
      ...(v.owners && Array.isArray(v.owners.ids) && typeof v.owners.at === 'number'
        ? { owners: { ids: strings(v.owners.ids), at: v.owners.at } }
        : {}),
      rr: Number.isInteger(v.rr) && (v.rr ?? 0) >= 0 ? (v.rr as number) : 0,
    };
  } catch {
    return fresh;
  }
}

/**
 * Record a DM channel in the cursor so later cycles read it (used by the send tool). Merges with
 * whatever is stored, so it is safe while a cycle runs: the cycle merges again before returning.
 */
export function rememberDm(conn: ConnectionCtx, channelId: string, lastMessageId?: string, userId?: string): void {
  const state = parseDiscordCursor(conn.cursor.get());
  if (!state.dms.includes(channelId)) state.dms = [...state.dms, channelId].slice(-MAX_DMS);
  if (userId) state.dmUsers[userId] = channelId;
  if (lastMessageId) state.channels[channelId] = snowflakeMax(state.channels[channelId], lastMessageId);
  conn.cursor.set(JSON.stringify(state));
}

/** Optional `channels` setting: comma/space separated channel ids or names. Empty → every channel. */
export function parseChannelFilter(raw: string | undefined): Set<string> | null {
  const parts = (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim().replace(/^#/, '').toLowerCase())
    .filter(Boolean);
  return parts.length ? new Set(parts) : null;
}

/** One background cycle: new messages in the bot's channels and DMs since the cursor → context items. */
export async function discordCycle(
  conn: ConnectionCtx,
  sink: ContextSink,
  signal: AbortSignal,
  o: DiscordCycleOptions = {},
): Promise<CycleResult> {
  const now = (o.now ?? Date.now)();
  const state = parseDiscordCursor(conn.cursor.get());
  const backfillAfter = snowflakeAt(now - (o.backfillDays ?? 1) * DAY_MS);
  const maxPages = o.maxPagesPerChannel ?? 5;
  const budget = o.maxChannelReadsPerCycle ?? 100;
  let items = 0;
  let reads = 0;
  /** DM channels dropped this cycle (the bot lost access): not merged back from storage. */
  const dropped = new Set<string>();

  /** Merge DMs the send tool recorded while this cycle ran (it writes the stored cursor), then serialise. */
  const finalCursor = (): string => {
    const stored = parseDiscordCursor(conn.cursor.get());
    if (!stored.bot || stored.bot === state.bot) {
      for (const d of stored.dms) if (!state.dms.includes(d) && !dropped.has(d)) state.dms.push(d);
      for (const [user, d] of Object.entries(stored.dmUsers)) {
        if (!(user in state.dmUsers) && !dropped.has(d)) state.dmUsers[user] = d;
      }
      for (const [id, last] of Object.entries(stored.channels)) {
        if (dropped.has(id)) continue;
        if (!(id in state.channels)) state.channels[id] = last;
        else state.channels[id] = snowflakeMax(state.channels[id], last);
      }
    }
    state.dms = state.dms.slice(-MAX_DMS);
    const live = new Set(state.dms);
    for (const [user, d] of Object.entries(state.dmUsers)) if (!live.has(d)) delete state.dmUsers[user];
    return JSON.stringify(state);
  };

  try {
    const token = await discordToken(conn);
    const bot = new DiscordBot(createDiscordRest(token, conn.fetch, o));
    const me = await bot.me(signal);
    if (state.bot && state.bot !== me.id) {
      conn.log.info('discord token now belongs to a different bot; restarting from a fresh cursor');
      state.channels = {};
      state.dms = [];
      state.dmUsers = {};
      state.contacts = [];
      delete state.owners;
      state.rr = 0;
    }
    state.bot = me.id;
    await discoverDms(bot, state, me, now, signal, conn, () => reads++, budget - reads);

    const filter = parseChannelFilter(await conn.secret('channels'));
    let channels = await bot.allChannels(signal);
    if (filter) {
      channels = channels.filter((c) => filter.has(c.id) || filter.has((c.name ?? '').toLowerCase()));
    }
    const start = channels.length ? state.rr % channels.length : 0;
    const rotated = [...channels.slice(start), ...channels.slice(0, start)];
    let channelsDone = 0;

    const ingest = async (channel: DChannel, msgs: DMessage[]) => {
      for (const m of msgs) {
        if (channel.guild_id && !m.author.bot && m.author.id !== me.id && addressesBot(m, me)) {
          // They may DM the bot next: look their DM channel up in the next cycles.
          state.contacts = [...state.contacts.filter((c) => c !== m.author.id), m.author.id].slice(-MAX_CONTACTS);
        }
        const item = toContextItem(conn, bot, channel, m, me);
        if (!item) continue;
        await sink.submit(item);
        items++;
      }
    };

    // DMs first: they matter most and cost one read each.
    for (const dmId of [...state.dms]) {
      if (signal.aborted || reads >= budget) break;
      try {
        const channel = await bot.channel(dmId, signal);
        const after = state.channels[dmId] ?? backfillAfter;
        if (!channel.last_message_id || snowflakeCompare(channel.last_message_id, after) <= 0) continue;
        const { msgs, complete } = await readAfter(bot, dmId, after, maxPages, signal, () => reads++);
        await ingest(channel, msgs);
        state.channels[dmId] = snowflakeMax(after, msgs.at(-1)?.id ?? after);
        if (!complete) conn.log.info('discord: busy DM; continuing next cycle', { channel: dmId });
      } catch (err) {
        if (err instanceof DiscordAuthError || signal.aborted) throw err;
        if (isNoAccess(err)) {
          // The DM is gone or closed to the bot: stop polling it.
          state.dms = state.dms.filter((d) => d !== dmId);
          delete state.channels[dmId];
          dropped.add(dmId);
        } else {
          // Skip it this cycle rather than failing the whole cycle (and every channel after it).
          conn.log.warn('discord: skipping DM', { channel: dmId, error: String(err) });
        }
      }
      conn.cursor.set(finalCursor());
    }

    for (const channel of rotated) {
      if (signal.aborted || reads >= budget) break;
      const known = state.channels[channel.id];
      // Nothing new since we last read (or since the bot last failed to read it).
      if (known && channel.last_message_id && snowflakeCompare(channel.last_message_id, known) <= 0) {
        channelsDone++;
        continue;
      }
      if (!channel.last_message_id) {
        channelsDone++;
        continue;
      }
      try {
        let msgs: DMessage[];
        let complete = true;
        if (known) {
          ({ msgs, complete } = await readAfter(bot, channel.id, known, maxPages, signal, () => reads++));
        } else {
          // First sight: only the recent window, newest page.
          reads++;
          const page = await dcCall<DMessage[]>(() =>
            bot.rest.get(Routes.channelMessages(channel.id), {
              query: new URLSearchParams({ limit: '50' }),
              signal,
            }),
          );
          msgs = page
            .filter((m) => snowflakeCompare(m.id, backfillAfter) > 0)
            .sort((a, b) => snowflakeCompare(a.id, b.id));
        }
        await ingest(channel, msgs);
        const lastRead = msgs.at(-1)?.id;
        if (complete) {
          // Everything up to the channel's newest message was read.
          state.channels[channel.id] = snowflakeMax(
            snowflakeMax(known, lastRead ?? channel.last_message_id),
            channel.last_message_id,
          );
        } else {
          // Stopped at the page limit: continue after the last message read next cycle.
          state.channels[channel.id] = snowflakeMax(known, lastRead ?? known!);
          conn.log.info('discord: busy channel; continuing next cycle', { channel: channel.id });
        }
      } catch (err) {
        if (err instanceof DiscordAuthError || signal.aborted) throw err;
        if (isNoAccess(err)) {
          // The bot cannot read this channel: skip it until something new is posted there.
          state.channels[channel.id] = channel.last_message_id;
          conn.log.debug('discord: no access to channel', { channel: channel.id });
        } else {
          // Skip it this cycle; the rotation moves past it so the channels after it are still read.
          conn.log.warn('discord: skipping channel', { channel: channel.id, error: String(err) });
        }
      }
      channelsDone++;
      conn.cursor.set(finalCursor());
    }
    if (channels.length) state.rr = (start + channelsDone) % channels.length;
    if (reads >= budget) conn.log.info('discord: read budget reached; continuing next cycle');
    if (signal.aborted) return { items, error: 'cycle aborted', cursor: finalCursor() };
    return { items, cursor: finalCursor() };
  } catch (err) {
    const cursor = state.bot ? { cursor: finalCursor() } : {};
    if (err instanceof DiscordAuthError) return { items, auth_failure: true, error: err.message, ...cursor };
    if (signal.aborted) return { items, error: 'cycle aborted', ...cursor };
    conn.log.warn('discord cycle failed', { error: String(err) });
    return { items, error: (err as Error).message ?? String(err), ...cursor };
  }
}

/**
 * Messages after `after`, oldest first, up to `maxPages` pages of 100. `complete` is false when the
 * page limit stopped the read (more messages follow the last one returned).
 */
async function readAfter(
  bot: DiscordBot,
  channelId: string,
  after: string,
  maxPages: number,
  signal: AbortSignal,
  onRead: () => void,
): Promise<{ msgs: DMessage[]; complete: boolean }> {
  const out: DMessage[] = [];
  let cursor = after;
  for (let page = 0; page < maxPages; page++) {
    onRead();
    const batch = await dcCall<DMessage[]>(() =>
      bot.rest.get(Routes.channelMessages(channelId), {
        query: new URLSearchParams({ after: cursor, limit: '100' }),
        signal,
      }),
    );
    const sorted = batch.filter((m) => snowflakeCompare(m.id, cursor) > 0).sort((a, b) => snowflakeCompare(a.id, b.id));
    out.push(...sorted);
    if (batch.length < 100 || !sorted.length) return { msgs: out, complete: true };
    cursor = sorted.at(-1)!.id;
  }
  return { msgs: out, complete: false };
}

/** A server message that mentions the bot or replies to it. */
function addressesBot(m: DMessage, me: DUser): boolean {
  return Boolean(m.mentions?.some((u) => u.id === me.id) || m.referenced_message?.author?.id === me.id);
}

/**
 * Find DM channels people may have opened with the bot. REST cannot list a bot's DMs, but
 * `POST /users/@me/channels` returns the existing DM channel with a user (creating it silently
 * when there is none, which notifies no one). The cycle looks it up for the application's owner(s)
 * and for people who recently mentioned or replied to the bot; DMs from anyone else only become
 * visible once the bot has messaged them (send tool).
 */
async function discoverDms(
  bot: DiscordBot,
  state: DiscordCursorState,
  me: DUser,
  now: number,
  signal: AbortSignal,
  conn: ConnectionCtx,
  onRead: () => void,
  allowance: number,
): Promise<void> {
  let used = 0;
  if (!state.owners || now - state.owners.at > DAY_MS) {
    used++;
    onRead();
    try {
      const app = await dcCall<{ owner?: DUser; team?: { members?: { user?: DUser }[] } | null }>(() =>
        bot.rest.get(Routes.oauth2CurrentApplication(), { signal }),
      );
      const ids = [app.owner?.id, ...(app.team?.members ?? []).map((tm) => tm.user?.id)].filter(
        (id): id is string => Boolean(id) && id !== me.id,
      );
      state.owners = { ids: [...new Set(ids)], at: now };
    } catch (err) {
      if (err instanceof DiscordAuthError || signal.aborted) throw err;
      conn.log.debug('discord: could not read the application owner', { error: String(err) });
      state.owners = { ids: state.owners?.ids ?? [], at: now };
    }
  }
  const candidates = [...new Set([...state.owners.ids, ...[...state.contacts].reverse()])].filter(
    (id) => id !== me.id && !(id in state.dmUsers),
  );
  for (const userId of candidates.slice(0, MAX_DM_LOOKUPS)) {
    if (signal.aborted || used >= allowance) break;
    used++;
    onRead();
    try {
      const dm = await bot.openDm(userId, signal);
      state.dmUsers[userId] = dm.id;
      if (!state.dms.includes(dm.id)) state.dms.push(dm.id);
    } catch (err) {
      if (err instanceof DiscordAuthError || signal.aborted) throw err;
      // Unknown user or DMs not allowed: do not try again for them.
      state.contacts = state.contacts.filter((c) => c !== userId);
      conn.log.debug('discord: no DM channel for user', { user: userId, error: String(err) });
      if (!isNoAccess(err) && !(err instanceof DiscordAPIError)) break;
    }
  }
}

function toContextItem(
  conn: ConnectionCtx,
  bot: DiscordBot,
  channel: DChannel,
  m: DMessage,
  me: DUser,
): ContextItemDraft | null {
  if (m.author.id === me.id) return null;
  if (!CONTENT_MESSAGE_TYPES.has(m.type)) return null;
  const names = (id: string) => bot.channelName(id);
  const text = messageText(m, names).trim();
  if (!text) return null;
  const ref = m.referenced_message;
  const reply = ref
    ? ` (replying to ${userName(ref.author)}: "${truncate(messageText(ref, names).replace(/\s+/g, ' '), 80)}")`
    : '';
  const guild = bot.guildName(channel.guild_id ?? m.guild_id);
  return {
    app_id: conn.appId,
    connection_id: conn.connectionId,
    external_id: `${m.channel_id}:${m.id}`,
    content: truncate(
      `[Discord · ${channelLabel(channel, guild)}] ${userName(m.author)}${reply}: ${text}`,
      MAX_ITEM_CHARS,
    ),
    uris: [messageUrl(m, channel.guild_id)],
    priority: discordPriority(channel, m, me),
    occurred_at: Number.isNaN(Date.parse(m.timestamp)) ? snowflakeTime(m.id) : Date.parse(m.timestamp),
  };
}
