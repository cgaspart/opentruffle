import { existsSync, readFileSync, rmSync, unwatchFile, watchFile } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { getRequestListener } from '@hono/node-server';
import type { ServerApp } from './app.js';
import { identify } from './auth/index.js';
import { controlApp, listenControl } from './control.js';
import type { Core } from './core.js';

export interface ListenOptions {
  host?: string;
  port?: number;
  /** Serve HTTPS on the LAN port when the certificate exists (default config.lan.enabled). */
  lan?: boolean;
  lanPort?: number;
  lanHost?: string;
  /** Control socket path; null disables it (default `<data>/run/control.sock`). */
  controlSocket?: string | null;
  /** Certificate poll interval (default 30 s). */
  tlsPollMs?: number;
}

export interface RunningServer {
  url: string;
  lanUrl: string | null;
  controlSocket: string | null;
  http: Server;
  https: HttpsServer | null;
  /** Re-read the LAN certificate and key; false when they are missing or invalid. */
  reloadTls(): boolean;
  close(): Promise<void>;
}

const listenOn = (server: Server | HttpsServer, port: number, host: string) =>
  new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

const closeServer = (server: Server | HttpsServer) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

/**
 * Bind core: HTTP on loopback (Tailscale serve and the PWA in dev), HTTPS on the LAN port with
 * the installer's certificate (hot-reloaded when it is renewed), the noVNC WebSocket proxy on both,
 * and the installer's control socket.
 */
export async function listen(core: Core, server: ServerApp, o: ListenOptions = {}): Promise<RunningServer> {
  const { config, log } = core;
  const listener = getRequestListener(server.app.fetch);

  // noVNC WebSocket: same session cookie as the page, and only from the box's own origin.
  const authorize = (req: IncomingMessage) => {
    const who = identify(core.auth, { cookie: req.headers.cookie });
    if (who === 'invalid_key' || who.kind !== 'session') return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };
  const vnc = core.browser.upgradeHandler({ authorize });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!vnc(req, socket, head)) socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
  };

  const http = createHttpServer(listener);
  http.on('upgrade', onUpgrade);
  const host = o.host ?? config.server.host;
  await listenOn(http, o.port ?? config.server.port, host);
  const addr = http.address() as AddressInfo;
  const url = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;

  // ---- LAN HTTPS with certificate hot reload ------------------------------------------------------
  const certFile = config.lan.cert_file;
  const keyFile = config.lan.key_file;
  let https: HttpsServer | null = null;
  let lanUrl: string | null = null;
  const readTls = () => {
    if (!certFile || !keyFile || !existsSync(certFile) || !existsSync(keyFile)) return null;
    try {
      return { cert: readFileSync(certFile), key: readFileSync(keyFile) };
    } catch (err) {
      log.warn('LAN certificate unreadable', { err });
      return null;
    }
  };
  const reloadTls = (): boolean => {
    if (!https) return false;
    const tls = readTls();
    if (!tls) return false;
    try {
      https.setSecureContext(tls);
      log.info('LAN certificate reloaded');
      return true;
    } catch (err) {
      log.warn('LAN certificate rejected; keeping the previous one', { err });
      return false;
    }
  };
  if (o.lan ?? config.lan.enabled) {
    const tls = readTls();
    if (tls) {
      https = createHttpsServer(tls, listener);
      https.on('upgrade', onUpgrade);
      await listenOn(https, o.lanPort ?? config.lan.port, o.lanHost ?? '0.0.0.0');
      const a = https.address() as AddressInfo;
      lanUrl = `https://${config.lan.hostname}:${a.port}`;
      const poll = o.tlsPollMs ?? 30_000;
      for (const f of [certFile, keyFile]) {
        if (f)
          watchFile(f, { interval: poll, persistent: false }, (cur, prev) => {
            if (cur.mtimeMs !== prev.mtimeMs) reloadTls();
          });
      }
    } else {
      log.warn('LAN HTTPS is enabled but the certificate is missing; serving loopback only', { cert: certFile });
    }
  }

  // ---- control socket -------------------------------------------------------------------------------
  const controlPath = o.controlSocket === undefined ? join(config.data_dir, 'run', 'control.sock') : o.controlSocket;
  let control: Server | null = null;
  if (controlPath) {
    try {
      control = await listenControl(controlPath, controlApp(core, { reloadTls }));
    } catch (err) {
      log.warn('control socket unavailable', { path: controlPath, err });
    }
  }

  log.info('listening', { url, lan: lanUrl, control: control ? controlPath : null });
  return {
    url,
    lanUrl,
    controlSocket: control ? controlPath : null,
    http,
    https,
    reloadTls,
    async close() {
      for (const f of [certFile, keyFile]) if (f) unwatchFile(f);
      await Promise.all([
        closeServer(http),
        ...(https ? [closeServer(https)] : []),
        ...(control ? [closeServer(control)] : []),
      ]);
      if (control && controlPath) rmSync(controlPath, { force: true });
    },
  };
}
