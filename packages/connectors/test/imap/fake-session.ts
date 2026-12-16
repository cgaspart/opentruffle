import { EventEmitter } from 'node:events';
import type { SearchObject } from 'imapflow';
import type { FolderInfo, ImapSession } from '../../src/imap/index.js';
import { ConnectorError } from '../../src/imap/kit.js';
import type { MailMessage } from '../../src/imap/mail.js';

interface Folder {
  uv: string;
  uidNext: number;
  specialUse?: string;
  msgs: Map<number, MailMessage>;
}

/** An in-memory IMAP account implementing ImapSession. */
export function fakeImap(o: { gmail?: boolean } = {}) {
  const folders = new Map<string, Folder>();
  const events = new EventEmitter();
  const log: string[] = [];
  const appended: { folder: string; raw: Buffer; flags: string[]; uid: number }[] = [];
  let closed = 0;
  const folder = (path: string) => {
    const f = folders.get(path);
    if (!f) throw new ConnectorError(`${path}: folder not found`, { status: 404, code: 'not_found' });
    return f;
  };
  const addFolder = (path: string, specialUse?: string, uv = '1') =>
    folders.set(path, { uv, uidNext: 1, msgs: new Map(), ...(specialUse ? { specialUse } : {}) });
  const deliver = (path: string, m: Partial<MailMessage> & { subject: string }) => {
    const f = folder(path);
    const uid = f.uidNext++;
    const msg: MailMessage = {
      id: `${path}:${uid}`,
      to: [{ address: 'me@example.com' }],
      cc: [],
      date: Date.UTC(2026, 11, 8, 8),
      text: `${m.subject} body`,
      labels: [path],
      folder: path,
      unread: true,
      flagged: false,
      attachments: [],
      bulk: false,
      from: { name: 'Alice', address: 'alice@example.com' },
      messageId: `<${path}-${uid}@example.com>`,
      ...m,
    };
    msg.id = `${path}:${uid}`;
    f.msgs.set(uid, msg);
    events.emit('exists', path);
    return uid;
  };
  const session: ImapSession = {
    gmail: !!o.gmail,
    async folders(): Promise<FolderInfo[]> {
      return [...folders].map(([path, f]) => ({
        path,
        name: path.split('/').at(-1)!,
        ...(f.specialUse ? { specialUse: f.specialUse } : {}),
        messages: f.msgs.size,
        unseen: [...f.msgs.values()].filter((m) => m.unread).length,
      }));
    },
    async specialFolder(use) {
      return [...folders].find(([, f]) => f.specialUse === use)?.[0];
    },
    async status(path) {
      const f = folder(path);
      return { uidValidity: f.uv, uidNext: f.uidNext, messages: f.msgs.size };
    },
    async search(path, q: SearchObject) {
      log.push(`search ${path} ${JSON.stringify(q)}`);
      const f = folder(path);
      return [...f.msgs.entries()]
        .filter(([uid, m]) => {
          if (q.uid && typeof q.uid === 'string') {
            const [a, b] = q.uid.split(':');
            if (uid < Number(a) || (b !== '*' && uid > Number(b))) return false;
          }
          if (q.since && m.date < new Date(q.since).getTime() - 86_400_000) return false;
          if (q.seen === false && !m.unread) return false;
          if (q.text && !`${m.subject} ${m.text}`.toLowerCase().includes(q.text.toLowerCase())) return false;
          if (q.from && !m.from?.address.includes(q.from)) return false;
          return true;
        })
        .map(([uid]) => uid)
        .sort((a, b) => a - b);
    },
    async fetch(path, uids, opts) {
      log.push(`fetch ${path} ${Array.isArray(uids) ? uids.join(',') : uids} body=${opts.body}`);
      const f = folder(path);
      const list = Array.isArray(uids) ? uids : [];
      return list
        .map((u) => f.msgs.get(u))
        .filter((m): m is MailMessage => !!m)
        .map((m) => (opts.body ? m : { ...m, text: '' }));
    },
    async append(path, raw, flags) {
      log.push(`append ${path} ${flags.join(' ')} ${raw.length}`);
      const copy = Buffer.from(raw);
      const text = copy.toString('utf8');
      const uid = deliver(path, {
        subject: /^Subject: ([^\r\n]*)/m.exec(text)?.[1]?.trim() ?? '',
        text,
        labels: [path, ...flags],
      });
      appended.push({ folder: path, raw: copy, flags: [...flags], uid });
      return uid;
    },
    async move(path, uids, dest) {
      log.push(`move ${path} ${uids.join(',')} -> ${dest}`);
      const f = folder(path);
      for (const u of uids) {
        const m = f.msgs.get(u);
        if (!m) continue;
        f.msgs.delete(u);
        deliver(dest, m);
      }
    },
    async setFlags(path, uids, add, remove) {
      log.push(`flags ${path} ${uids.join(',')} +${add.join(',')} -${remove.join(',')}`);
      const f = folder(path);
      for (const u of uids) {
        const m = f.msgs.get(u);
        if (!m) continue;
        if (add.includes('\\Seen')) m.unread = false;
        if (remove.includes('\\Seen')) m.unread = true;
        if (add.includes('\\Flagged')) m.flagged = true;
        if (remove.includes('\\Flagged')) m.flagged = false;
      }
    },
    waitForMail(path, maxMs, signal, sinceUid) {
      log.push(`wait ${path}${sinceUid === undefined ? '' : ` since ${sinceUid}`}`);
      return new Promise((resolve) => {
        if (sinceUid !== undefined && folder(path).uidNext - 1 > sinceUid) {
          resolve('exists');
          return;
        }
        const done = (r: 'exists' | 'timeout' | 'aborted') => {
          clearTimeout(t);
          events.off('exists', onExists);
          signal.removeEventListener('abort', onAbort);
          resolve(r);
        };
        const onExists = (p: string) => p === path && done('exists');
        const onAbort = () => done('aborted');
        const t = setTimeout(() => done('timeout'), maxMs);
        events.on('exists', onExists);
        signal.addEventListener('abort', onAbort, { once: true });
        events.emit('waiting', path);
      });
    },
    async close() {
      closed++;
    },
  };
  return { session, folders, addFolder, deliver, events, log, appended, closed: () => closed };
}
