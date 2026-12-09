import { describe, expect, it } from 'vitest';
import { browseQuery, decodeMessage, encodeMessage, type MdnsQuerier, RR, SERVICE_TYPE } from '../src/mdns.js';
import { ot, testEnv } from './helpers.js';

const INSTANCE = `opentruffle on strixbox.${SERVICE_TYPE}`;

function avahiAnswer(): Buffer {
  return encodeMessage({
    response: true,
    answers: [{ type: 'PTR', name: SERVICE_TYPE, target: INSTANCE }],
    additionals: [
      { type: 'SRV', name: INSTANCE, priority: 0, weight: 0, port: 7443, target: 'strixbox.local' },
      { type: 'TXT', name: INSTANCE, entries: ['path=/', 'tls=local-ca'] },
      { type: 'A', name: 'strixbox.local', address: '192.168.1.42' },
      { type: 'AAAA', name: 'strixbox.local', address: 'fe80::1:2' },
    ],
  });
}

/** Compressed names, as real responders send them. */
function compressedAnswer(): Buffer {
  const h = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
  // _opentruffle._tcp.local at offset 12
  const name = Buffer.from([
    12,
    ...Buffer.from('_opentruffle'),
    4,
    ...Buffer.from('_tcp'),
    5,
    ...Buffer.from('local'),
    0,
  ]);
  const rdata = Buffer.from([3, ...Buffer.from('box'), 0xc0, 12]); // box.<ptr to service>
  const rr = Buffer.concat([name, Buffer.from([0, RR.PTR, 0, 1, 0, 0, 0, 120, 0, rdata.length]), rdata]);
  return Buffer.concat([h, rr]);
}

describe('mdns', () => {
  it('builds a PTR query with the unicast-response bit', () => {
    const q = decodeMessage(browseQuery());
    expect(q.response).toBe(false);
    expect(q.questions).toEqual([{ name: SERVICE_TYPE, type: RR.PTR }]);
    expect(browseQuery().readUInt16BE(browseQuery().length - 2)).toBe(0x8001);
  });

  it('decodes answers, including compressed names', () => {
    const m = decodeMessage(avahiAnswer());
    expect(m.records.map((r) => r.type)).toEqual(['PTR', 'SRV', 'TXT', 'A', 'AAAA']);
    expect(m.records.find((r) => r.type === 'AAAA')).toMatchObject({ address: 'fe80::1:2' });
    expect(decodeMessage(compressedAnswer()).records).toEqual([
      { type: 'PTR', name: SERVICE_TYPE, target: `box.${SERVICE_TYPE}` },
    ]);
    expect(() => decodeMessage(Buffer.from([1, 2, 3]))).toThrow();
  });

  it('ot scan lists the boxes that answer', async () => {
    const querier: MdnsQuerier = async (_q, onMessage) => {
      onMessage(Buffer.from('garbage'));
      onMessage(avahiAnswer());
    };
    const t = testEnv({ hooks: { mdnsQuerier: querier } });
    const r = await ot(t, 'scan', '--json');
    expect(r.code).toBe(0);
    expect(r.json()).toEqual({
      boxes: [
        {
          name: 'opentruffle on strixbox',
          host: 'strixbox.local',
          port: 7443,
          addresses: ['192.168.1.42', 'fe80::1:2'],
          txt: { path: '/', tls: 'local-ca' },
          url: 'https://strixbox.local:7443',
        },
      ],
    });
    const none = testEnv({ hooks: { mdnsQuerier: (async () => {}) satisfies MdnsQuerier } });
    expect((await ot(none, 'scan')).code).toBe(1);
    t.cleanup();
    none.cleanup();
  });

  it('ot scan keeps a hostile answer from driving the terminal', async () => {
    // Any device on the network can answer: escape sequences and newlines in what it calls itself.
    const esc = '\u001b';
    const evilInstance = `box${esc}[2K\rconnect with: ot connect attacker.${SERVICE_TYPE}`;
    const evilHost = `evil${esc}]0;owned\u0007\n$(id).local`;
    const querier: MdnsQuerier = async (_q, onMessage) => {
      onMessage(
        encodeMessage({
          response: true,
          answers: [{ type: 'PTR', name: SERVICE_TYPE, target: evilInstance }],
          additionals: [
            { type: 'SRV', name: evilInstance, priority: 0, weight: 0, port: 7443, target: evilHost },
            { type: 'A', name: evilHost, address: '192.168.1.66' },
          ],
        }),
      );
    };
    const t = testEnv({ hooks: { mdnsQuerier: querier } });
    const r = await ot(t, 'scan');
    expect(r.code).toBe(0);
    expect(r.out).toContain('192.168.1.66');
    // Header, one row: the answer could not add or erase lines, nor emit an escape sequence.
    for (const ch of [esc, '\r', '\u0007']) expect(r.out.includes(ch)).toBe(false);
    expect(r.out.trimEnd().split('\n')).toHaveLength(2);
    // No copy-paste suggestion for a host that is not a plain hostname.
    expect(r.out).not.toMatch(/^connect with:/m);
    t.cleanup();
  });
});
