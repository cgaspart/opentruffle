import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { rootCertificates } from 'node:tls';
import { describe, expect, it } from 'vitest';
import { ApiClient } from '../src/http/client.js';
import { parseSse } from '../src/http/sse.js';
import { parseBaseUrl, trustedCas } from '../src/http/transport.js';
import { ot, startFakeCore, testEnv } from './helpers.js';

async function collect(chunks: string[]) {
  const out = [];
  for await (const f of parseSse(Readable.from(chunks.map((c) => Buffer.from(c))))) out.push(f);
  return out;
}

describe('parseSse', () => {
  it('parses frames split across chunks, with ids, comments and CRLF', async () => {
    const frames = await collect([
      ': keep-alive\n\nid: 1\nevent: run.st',
      'atus\ndata: {"a":1}\n\r\n',
      'data: line1\r\ndata: line2\r\n\r\n',
      'event: x\n\n',
      'id: 9\nevent: tail\ndata: unterminated',
    ]);
    expect(frames).toEqual([
      { id: '1', event: 'run.status', data: '{"a":1}' },
      { id: '1', event: 'message', data: 'line1\nline2' },
    ]);
  });
});

describe('transport', () => {
  it('adds a custom CA to the system roots instead of replacing them', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    expect(trustedCas(undefined)).toBeUndefined();
    const cas = trustedCas(Buffer.from(pem))!;
    expect(cas.at(-1)).toBe(pem);
    expect(cas.slice(0, -1)).toEqual([...rootCertificates]);
    expect(cas.length).toBeGreaterThan(1);
  });

  it('parses base URLs', () => {
    expect(parseBaseUrl('http://127.0.0.1:7300')).toMatchObject({ protocol: 'http:', host: '127.0.0.1', port: 7300 });
    expect(parseBaseUrl('unix:/run/ot.sock')).toMatchObject({ socketPath: '/run/ot.sock' });
    expect(() => parseBaseUrl('ftp://x')).toThrow();
  });

  it('talks to core over a unix socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ot-sock-'));
    const core = await startFakeCore({
      socketPath: join(dir, 'core.sock'),
      handlers: { 'GET /system/profile': () => ({ json: { profile: 'lean' } }) },
    });
    try {
      const client = new ApiClient({ baseUrl: core.url, apiKey: 'test-key' });
      expect(await client.call('GET /system/profile')).toEqual({ profile: 'lean' });
      const t = testEnv({ env: { OT_URL: core.url, OT_API_KEY: 'test-key' } });
      const r = await ot(t, 'profile', 'get');
      expect(r.out.trim()).toBe('lean');
      t.cleanup();
    } finally {
      await core.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects responses that do not match the shared contract', async () => {
    const core = await startFakeCore({ extra: () => false });
    // Bypass the fake's own response check with a raw handler.
    core.server.removeAllListeners('request');
    core.server.on('request', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"profile":"enormous"}');
    });
    try {
      const client = new ApiClient({ baseUrl: core.url, apiKey: 'k' });
      await expect(client.call('GET /system/profile')).rejects.toThrow(/unexpected response shape/);
    } finally {
      await core.close();
    }
  });
});
