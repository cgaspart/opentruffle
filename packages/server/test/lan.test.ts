import { X509Certificate } from 'node:crypto';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { type Booted, boot, signedIn, until } from './helpers.js';
import { createTestPki, hasOpenssl, type TestPki } from './tls.js';

/**
 * O1: the LAN listener (§2.2 port 7443, local CA). Boots the whole server with LAN HTTPS on an
 * ephemeral port and talks to it as a phone on the same Wi-Fi would: by name, trusting only the
 * box's CA.
 */

interface TlsResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  /** SHA-256 fingerprint of the certificate the server presented ("AB:CD:..."). */
  peer: string;
}

function get(port: number, path: string, o: { ca?: string; cookie?: string } = {}): Promise<TlsResponse> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        servername: 'opentruffle.local',
        headers: { host: `opentruffle.local:${port}`, ...(o.cookie ? { cookie: o.cookie } : {}) },
        ...(o.ca ? { ca: o.ca } : {}),
        // A fresh connection each time, so a reloaded certificate is what the handshake sees.
        agent: false,
      },
      (res) => {
        const peer = (res.socket as TLSSocket).getPeerCertificate().fingerprint256;
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          body += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body, peer }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const fingerprint = (pem: string) => new X509Certificate(pem).fingerprint256;

describe.skipIf(!hasOpenssl)('LAN HTTPS listener (O1)', () => {
  let b: Booted;
  let pki: TestPki;
  let tlsDir: string;
  let certFile: string;
  let keyFile: string;
  let first: ReturnType<TestPki['issue']>;
  const lanPort = () => (b.ot.server.https!.address() as AddressInfo).port;

  /** Install `issued` where the config points (as `install.sh lan-cert` does on renewal). */
  const install = (issued: ReturnType<TestPki['issue']>) => {
    copyFileSync(issued.cert, certFile);
    copyFileSync(issued.key, keyFile);
  };

  beforeEach(async () => {
    tlsDir = mkdtempSync(join(tmpdir(), 'ot-lan-'));
    pki = createTestPki(tlsDir);
    first = pki.issue('issued-1');
    certFile = join(tlsDir, 'server.crt');
    keyFile = join(tlsDir, 'server.key');
    install(first);
    b = await boot({
      config: {
        lan: { enabled: true, hostname: 'opentruffle.local', port: 7443, cert_file: certFile, key_file: keyFile },
      },
      start: { listen: { lanPort: 0, lanHost: '127.0.0.1', tlsPollMs: 25, controlSocket: null } },
    });
  });

  afterEach(async () => {
    await b.close();
    rmSync(tlsDir, { recursive: true, force: true });
  });

  it('serves the API over HTTPS by name, with a certificate the local CA vouches for', async () => {
    expect(b.ot.server.https).not.toBeNull();
    expect(b.ot.server.lanUrl).toBe(`https://opentruffle.local:${lanPort()}`);
    const r = await get(lanPort(), '/api/auth/status', { ca: pki.caPem });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ setup_complete: false });
    expect(r.peer).toBe(fingerprint(first.certPem));
    // Without the CA a client refuses the box (what installing the certificate fixes).
    await expect(get(lanPort(), '/api/auth/status')).rejects.toThrow(/certificate|self.signed|issuer/i);
  });

  it('hands out the CA without a login, with its fingerprint, matching Settings → Remote', async () => {
    const r = await get(lanPort(), '/api/system/lan/ca.crt', { ca: pki.caPem });
    expect(r.status).toBe(200);
    expect(r.body).toBe(pki.caPem);
    expect(r.headers['content-type']).toBe('application/x-x509-ca-cert');
    expect(r.headers['content-disposition']).toBe('attachment; filename="opentruffle-ca.crt"');
    expect(r.headers['x-ot-ca-sha256']).toBe(pki.caSha256);
    expect(r.headers['cache-control']).toBe('no-store');

    // The signed-in view shows the same fingerprint, so a new device can compare.
    const c = await signedIn(b.url);
    const remote = await c.req<{ lan_url: string; lan_ca_sha256: string }>('GET', '/api/system/remote');
    expect(remote.status).toBe(200);
    expect(remote.body).toMatchObject({ lan_url: 'https://opentruffle.local:7443', lan_ca_sha256: pki.caSha256 });
  });

  it('accepts a session over LAN HTTPS (cookie and origin of the LAN name)', async () => {
    const c = await signedIn(b.url);
    const r = await get(lanPort(), '/api/system/remote', { ca: pki.caPem, cookie: c.cookie });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body).lan_ca_sha256).toBe(pki.caSha256);
  });

  it('reloads a renewed certificate in place and keeps the old one when the new one is broken', async () => {
    const second = pki.issue('issued-2');
    install(second);
    expect(b.ot.server.reloadTls()).toBe(true);
    expect((await get(lanPort(), '/api/auth/status', { ca: pki.caPem })).peer).toBe(fingerprint(second.certPem));

    writeFileSync(certFile, '-----BEGIN CERTIFICATE-----\nbroken\n-----END CERTIFICATE-----\n');
    expect(b.ot.server.reloadTls()).toBe(false);
    expect((await get(lanPort(), '/api/auth/status', { ca: pki.caPem })).peer).toBe(fingerprint(second.certPem));
  });

  it('picks up a renewed certificate by itself (file watch)', async () => {
    const third = pki.issue('issued-3', { cn: 'renewed.opentruffle.local' });
    // mtime resolution: make sure the watcher sees a change.
    await new Promise((r) => setTimeout(r, 30));
    install(third);
    await until(
      async () => (await get(lanPort(), '/api/auth/status', { ca: pki.caPem })).peer === fingerprint(third.certPem),
      5000,
      'the watched certificate to reload',
    );
  });
});

describe.skipIf(!hasOpenssl)('LAN listener edge cases', () => {
  let b: Booted | null = null;
  afterEach(async () => {
    await b?.close();
    b = null;
  });

  it('serves loopback only when the certificate is missing', async () => {
    b = await boot({
      config: {
        lan: { enabled: true, cert_file: '/nonexistent/server.crt', key_file: '/nonexistent/server.key' },
      },
      start: { listen: { lanPort: 0, lanHost: '127.0.0.1', controlSocket: null } },
    });
    expect(b.ot.server.https).toBeNull();
    expect(b.ot.server.lanUrl).toBeNull();
    expect(b.ot.server.reloadTls()).toBe(false);
    expect(b.logs.some((l) => /certificate is missing/.test(l.msg))).toBe(true);
    // No CA on disk: the download answers 404 and the status has no fingerprint.
    const r = await fetch(`${b.url}/api/system/lan/ca.crt`);
    expect(r.status).toBe(404);
  });

  it('reloads the certificate through the installer control socket', async () => {
    const tlsDir = mkdtempSync(join(tmpdir(), 'ot-lan-'));
    const issued = createTestPki(tlsDir).issue('srv');
    onTestFinished(() => rmSync(tlsDir, { recursive: true, force: true }));
    b = await boot({
      config: { lan: { enabled: true, cert_file: issued.cert, key_file: issued.key } },
      start: { listen: { lanPort: 0, lanHost: '127.0.0.1' } },
    });
    const sock = b.ot.server.controlSocket!;
    expect(sock).toBeTruthy();
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpRequest({ socketPath: sock, path: '/tls/reload', method: 'POST' }, (res) => {
        let s = '';
        res.on('data', (c) => {
          s += c;
        });
        res.on('end', () => resolve(s));
      });
      req.on('error', reject);
      req.end();
    });
    expect(JSON.parse(body)).toEqual({ reloaded: true });
  });
});
