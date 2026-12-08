import { createSocket } from 'node:dgram';

/**
 * Just enough DNS-SD over multicast DNS (RFC 6762/6763) for `ot scan`: one PTR query for
 * `_opentruffle._tcp.local` (the record Avahi publishes from deploy/systemd/opentruffle.avahi-service),
 * and a parser for the answers (PTR, SRV, TXT, A, AAAA, with name compression).
 */

export const MDNS_ADDRESS = '224.0.0.251';
export const MDNS_PORT = 5353;
export const SERVICE_TYPE = '_opentruffle._tcp.local';

export const RR = { A: 1, PTR: 12, TXT: 16, AAAA: 28, SRV: 33 } as const;

export type RecordData =
  | { type: 'PTR'; name: string; target: string }
  | { type: 'SRV'; name: string; priority: number; weight: number; port: number; target: string }
  | { type: 'TXT'; name: string; entries: string[] }
  | { type: 'A'; name: string; address: string }
  | { type: 'AAAA'; name: string; address: string };

export interface DnsMessage {
  id: number;
  response: boolean;
  questions: { name: string; type: number }[];
  records: RecordData[];
}

// ---- Encoding -----------------------------------------------------------------------------------

function encodeName(name: string): Buffer {
  const parts: Buffer[] = [];
  for (const label of name.replace(/\.$/, '').split('.')) {
    if (!label) continue;
    const b = Buffer.from(label, 'utf8');
    if (b.length > 63) throw new Error(`DNS label too long: ${label}`);
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
}

function encodeRdata(r: RecordData): Buffer {
  switch (r.type) {
    case 'PTR':
      return encodeName(r.target);
    case 'SRV':
      return Buffer.concat([u16(r.priority), u16(r.weight), u16(r.port), encodeName(r.target)]);
    case 'TXT':
      return Buffer.concat(
        (r.entries.length ? r.entries : ['']).map((e) => {
          const b = Buffer.from(e, 'utf8');
          return Buffer.concat([Buffer.from([b.length]), b]);
        }),
      );
    case 'A':
      return Buffer.from(r.address.split('.').map(Number));
    case 'AAAA': {
      const [head, tail] = r.address.split('::') as [string, string | undefined];
      const h = head ? head.split(':') : [];
      const t = tail ? tail.split(':') : [];
      const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
      return Buffer.concat(groups.map((g) => u16(Number.parseInt(g, 16))));
    }
  }
}

/** Encode a query or a response (no compression; used for the query and by tests). */
export function encodeMessage(m: {
  id?: number;
  response?: boolean;
  questions?: { name: string; type: number; unicast?: boolean }[];
  answers?: RecordData[];
  additionals?: RecordData[];
}): Buffer {
  const qs = m.questions ?? [];
  const an = m.answers ?? [];
  const ar = m.additionals ?? [];
  const header = Buffer.concat([
    u16(m.id ?? 0),
    u16(m.response ? 0x8400 : 0),
    u16(qs.length),
    u16(an.length),
    u16(0),
    u16(ar.length),
  ]);
  const body: Buffer[] = [];
  for (const q of qs) body.push(encodeName(q.name), u16(q.type), u16(q.unicast ? 0x8001 : 1));
  for (const r of [...an, ...ar]) {
    const rdata = encodeRdata(r);
    const ttl = Buffer.alloc(4);
    ttl.writeUInt32BE(120);
    body.push(encodeName(r.name), u16(RR[r.type]), u16(1), ttl, u16(rdata.length), rdata);
  }
  return Buffer.concat([header, ...body]);
}

export function browseQuery(service = SERVICE_TYPE): Buffer {
  return encodeMessage({ questions: [{ name: service, type: RR.PTR, unicast: true }] });
}

// ---- Decoding -----------------------------------------------------------------------------------

function readName(buf: Buffer, start: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = start;
  let next = -1;
  let jumps = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('truncated name');
    const len = buf[pos]!;
    if (len === 0) {
      pos += 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error('truncated pointer');
      if (++jumps > 32) throw new Error('name compression loop');
      if (next < 0) next = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1]!;
      continue;
    }
    if ((len & 0xc0) !== 0) throw new Error('bad label');
    if (pos + 1 + len > buf.length) throw new Error('truncated label');
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next: next < 0 ? pos : next };
}

function ipv6(b: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(b.readUInt16BE(i).toString(16));
  // Compress the longest run of zero groups.
  let best = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== '0') {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen && j - i > 1) {
      best = i;
      bestLen = j - i;
    }
    i = j;
  }
  if (best < 0) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

/** Parse a DNS message; records of other types are skipped. Throws on a malformed packet. */
export function decodeMessage(buf: Buffer): DnsMessage {
  if (buf.length < 12) throw new Error('short DNS message');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4);
  const total = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let pos = 12;
  const questions: DnsMessage['questions'] = [];
  for (let i = 0; i < qd; i++) {
    const n = readName(buf, pos);
    if (n.next + 4 > buf.length) throw new Error('truncated question');
    questions.push({ name: n.name, type: buf.readUInt16BE(n.next) });
    pos = n.next + 4;
  }
  const records: RecordData[] = [];
  for (let i = 0; i < total; i++) {
    const n = readName(buf, pos);
    if (n.next + 10 > buf.length) throw new Error('truncated record');
    const type = buf.readUInt16BE(n.next);
    const len = buf.readUInt16BE(n.next + 8);
    const at = n.next + 10;
    if (at + len > buf.length) throw new Error('truncated rdata');
    const rd = buf.subarray(at, at + len);
    switch (type) {
      case RR.PTR:
        records.push({ type: 'PTR', name: n.name, target: readName(buf, at).name });
        break;
      case RR.SRV:
        if (len >= 7) {
          records.push({
            type: 'SRV',
            name: n.name,
            priority: rd.readUInt16BE(0),
            weight: rd.readUInt16BE(2),
            port: rd.readUInt16BE(4),
            target: readName(buf, at + 6).name,
          });
        }
        break;
      case RR.TXT: {
        const entries: string[] = [];
        for (let p = 0; p < rd.length; ) {
          const l = rd[p]!;
          if (l) entries.push(rd.toString('utf8', p + 1, Math.min(rd.length, p + 1 + l)));
          p += 1 + l;
        }
        records.push({ type: 'TXT', name: n.name, entries });
        break;
      }
      case RR.A:
        if (len === 4) records.push({ type: 'A', name: n.name, address: [...rd].join('.') });
        break;
      case RR.AAAA:
        if (len === 16) records.push({ type: 'AAAA', name: n.name, address: ipv6(rd) });
        break;
    }
    pos = at + len;
  }
  return { id, response: (flags & 0x8000) !== 0, questions, records };
}

// ---- Browsing -----------------------------------------------------------------------------------

export interface FoundService {
  /** Instance name ("opentruffle on strixbox"). */
  name: string;
  host: string;
  port: number;
  addresses: string[];
  txt: Record<string, string>;
  /** The URL to connect to (https://<host>:<port>). */
  url: string;
}

const lower = (s: string) => s.toLowerCase().replace(/\.$/, '');

/** Fold the records of any number of responses into services of `serviceType`. */
export function collectServices(messages: DnsMessage[], serviceType = SERVICE_TYPE): FoundService[] {
  const all = messages.flatMap((m) => m.records);
  const instances = new Set(
    all
      .filter((r) => r.type === 'PTR' && lower(r.name) === lower(serviceType))
      .map((r) => (r as { target: string }).target),
  );
  const out: FoundService[] = [];
  for (const inst of instances) {
    const srv = all.find(
      (r): r is Extract<RecordData, { type: 'SRV' }> => r.type === 'SRV' && lower(r.name) === lower(inst),
    );
    if (!srv) continue;
    const txt: Record<string, string> = {};
    for (const r of all) {
      if (r.type !== 'TXT' || lower(r.name) !== lower(inst)) continue;
      for (const e of r.entries) {
        const i = e.indexOf('=');
        if (i > 0) txt[e.slice(0, i).toLowerCase()] = e.slice(i + 1);
        else if (e) txt[e.toLowerCase()] = '';
      }
    }
    const addresses = [
      ...new Set(
        all
          .filter(
            (r): r is Extract<RecordData, { type: 'A' | 'AAAA' }> =>
              (r.type === 'A' || r.type === 'AAAA') && lower(r.name) === lower(srv.target),
          )
          .sort((x, y) => (x.type === y.type ? 0 : x.type === 'A' ? -1 : 1))
          .map((r) => r.address),
      ),
    ];
    const suffix = `.${serviceType}`;
    const name = inst.toLowerCase().endsWith(suffix.toLowerCase()) ? inst.slice(0, -suffix.length) : inst;
    const host = srv.target.replace(/\.$/, '');
    const path = txt.path && txt.path !== '/' ? txt.path : '';
    out.push({ name, host, port: srv.port, addresses, txt, url: `https://${host}:${srv.port}${path}` });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Sends a query and hands every datagram that comes back to `onMessage` until `timeoutMs`. */
export type MdnsQuerier = (
  query: Buffer,
  onMessage: (msg: Buffer) => void,
  o: { timeoutMs: number; signal?: AbortSignal },
) => Promise<void>;

/**
 * The real network: a one-shot query from an ephemeral port to 224.0.0.251:5353 with the
 * unicast-response bit set, so responders answer this socket directly (RFC 6762 §5.4, §6.7).
 * The query is repeated once after a second, as RFC 6762 §5.2 suggests for lost packets.
 */
export const udpQuerier: MdnsQuerier = (query, onMessage, o) =>
  new Promise((resolve, reject) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    let finished = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      for (const t of timers) clearTimeout(t);
      o.signal?.removeEventListener('abort', onAbort);
      try {
        socket.close();
      } catch {
        // already closed
      }
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    socket.on('message', (msg) => onMessage(msg));
    socket.on('error', (err) => finish(err));
    socket.bind(0, () => {
      try {
        socket.setMulticastTTL(255);
      } catch {
        // not fatal
      }
      const send = () => socket.send(query, MDNS_PORT, MDNS_ADDRESS, (err) => err && finish(err));
      send();
      timers.push(setTimeout(send, Math.min(1000, o.timeoutMs / 2)));
      timers.push(setTimeout(() => finish(), o.timeoutMs));
    });
  });

export async function browse(
  querier: MdnsQuerier,
  o: { timeoutMs: number; signal?: AbortSignal; serviceType?: string },
): Promise<FoundService[]> {
  const messages: DnsMessage[] = [];
  await querier(
    browseQuery(o.serviceType),
    (msg) => {
      try {
        const m = decodeMessage(msg);
        if (m.response) messages.push(m);
      } catch {
        // ignore malformed packets from other responders
      }
    },
    { timeoutMs: o.timeoutMs, ...(o.signal ? { signal: o.signal } : {}) },
  );
  return collectServices(messages, o.serviceType);
}
