/**
 * Local message log for a Telegram bot connection.
 *
 * The Bot API has no history endpoint: a bot only sees updates as they arrive. The background
 * cycle records every chat and message it receives (and the send tool records outgoing ones)
 * in `<dataDir>/telegram-store.json`, which the read tools serve from.
 */
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type TelegramChatType = 'private' | 'group' | 'supergroup' | 'channel';

export interface StoredChat {
  id: number;
  type: TelegramChatType;
  /** Group/channel title, or the person's name for private chats. */
  title: string;
  username?: string;
  /** Unix ms of the latest message seen. */
  last_at: number;
}

export interface StoredMessage {
  id: number;
  chat_id: number;
  /** Unix ms. */
  date: number;
  from?: string;
  from_id?: number;
  from_username?: string;
  text: string;
  reply_to?: number;
  /** Sent by this bot. */
  outgoing?: boolean;
  /** Unix ms of the latest edit. */
  edited?: number;
}

export interface StoreData {
  v: 1;
  chats: Record<string, StoredChat>;
  messages: Record<string, StoredMessage[]>;
}

export const STORE_FILE = 'telegram-store.json';
export const MAX_MESSAGES_PER_CHAT = 300;
export const MAX_CHATS = 500;

const empty = (): StoreData => ({ v: 1, chats: {}, messages: {} });

/** Serialises writers per file within this process. */
const locks = new Map<string, Promise<unknown>>();

export class TelegramStore {
  readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, STORE_FILE);
  }

  async read(): Promise<StoreData> {
    try {
      const v = JSON.parse(await readFile(this.path, 'utf8')) as StoreData;
      if (v?.v !== 1 || typeof v.chats !== 'object' || typeof v.messages !== 'object') return empty();
      return v;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty();
      if (err instanceof SyntaxError) return empty();
      throw err;
    }
  }

  /** Read-modify-write under a per-file lock; the file is replaced atomically. */
  update(fn: (d: StoreData) => void): Promise<void> {
    const prev = locks.get(this.path) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        const data = await this.read();
        fn(data);
        prune(data);
        await mkdir(join(this.path, '..'), { recursive: true });
        const tmp = `${this.path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(data), {
            encoding: 'utf8',
            mode: 0o600,
            flag: constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          });
          await rename(tmp, this.path);
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw err;
        }
      });
    const settled: Promise<void> = next
      .catch(() => undefined)
      .finally(() => {
        if (locks.get(this.path) === settled) locks.delete(this.path);
      });
    locks.set(this.path, settled);
    return next;
  }
}

/** Insert or update one message (edits replace the text) and the chat's metadata. */
export function upsertMessage(d: StoreData, chat: Omit<StoredChat, 'last_at'>, m: StoredMessage): void {
  const key = String(chat.id);
  const prevChat = d.chats[key];
  d.chats[key] = { ...prevChat, ...chat, last_at: Math.max(prevChat?.last_at ?? 0, m.date) };
  const list = d.messages[key] ?? [];
  d.messages[key] = list;
  const idx = list.findIndex((x) => x.id === m.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...m };
  else {
    list.push(m);
    if (list.length > 1 && list[list.length - 2]!.id > m.id) list.sort((a, b) => a.id - b.id);
  }
}

function prune(d: StoreData): void {
  for (const [key, list] of Object.entries(d.messages)) {
    if (list.length > MAX_MESSAGES_PER_CHAT) d.messages[key] = list.slice(-MAX_MESSAGES_PER_CHAT);
  }
  const chats = Object.values(d.chats);
  if (chats.length > MAX_CHATS) {
    chats.sort((a, b) => b.last_at - a.last_at);
    for (const c of chats.slice(MAX_CHATS)) {
      delete d.chats[String(c.id)];
      delete d.messages[String(c.id)];
    }
  }
}
