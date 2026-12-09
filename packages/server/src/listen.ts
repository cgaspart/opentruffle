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
  /** Additional origins allowed for WebSocket upgrades (mirrors `AppOptions.trustedOrigins`). */
  trustedOrigins?: string[];
  /** How often open WebSockets are checked against the session that opened them (default 5 s). */
  upgradeRecheckMs?: number;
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

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/;
const HOST_FORBIDDEN = /[\s/@?#\\]/;

const headerFirst = (v: string | string[] | undefined): string | undefined => {
  const raw = Array.isArray(v) ? v[0] : v;
  return raw?.split(',')[0]?.trim() || undefined;
};

/** Expected `proto://host[:port]` origin for a WebSocket upgrade request (null if Host is malformed). */
export function upgradeRequestOrigin(req: IncomingMessage, isTls: boolean): string | null {
  const remote = req.socket?.remoteAddress;
  const fromLoopback = remote === undefined || LOOPBACK.test(remote);
  const fwdProto = fromLoopback ? headerFirst(req.headers['x-forwarded-proto']) : undefined;
  const fwdHost = fromLoopback ? headerFirst(req.headers['x-forwarded-host']) : undefined;
  const proto = isTls || fwdProto === 'https' ? 'https' : 'http';
  const host = fwdHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  if (!host || HOST_FORBIDDEN.test(host)) return null;
  try {
    const parsed = new URL(`${proto}://${host}`);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Check WebSocket `Origin` / `Sec-Fetch-Site` using full scheme + host + `trustedOrigins`. */
export function isAllowedUpgradeOrigin(req: IncomingMessage, isTls: boolean, trusted: readonly string[]): boolean {
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : undefined;
  if (!originHeader) {
    const site = headerFirst(req.headers['sec-fetch-site']);
    return !site || site === 'same-origin' || site === 'none';
  }
  let parsedOrigin: string;
  try {
    const u = new URL(originHeader);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    parsedOrigin = u.origin;
  } catch {
    return false;
  }
  const expected = upgradeRequestOrigin(req, isTls);
  if (expected && parsedOrigin === expected) return true;
  return trusted.some((t) => {
    try {
      return new URL(t).origin === parsedOrigin;
    } catch {
      return t.replace(/\/+$/, '') === parsedOrigin;
    }
  });
}

/**
 * Bind core: HTTP on loopback (Tailscale serve and the PWA in dev), HTTPS on the LAN port with
 * the installer's certificate (hot-reloaded when it is renewed), the noVNC WebSocket proxy on both,
 * and the installer's control socket.
 */
export async function listen(core: Core, server: ServerApp, o: ListenOptions = {}): Promise<RunningServer> {
  const { config, log } = core;
  const listener = getRequestListener(server.app.fetch);
  const trustedOrigins = () => [
    ...(o.trustedOrigins ?? []),
    ...(config.server.public_url ? [config.server.public_url] : []),
    ...(config.lan.enabled ? [`https://${config.lan.hostname}:${config.lan.port}`] : []),
  ];

  // An upgraded socket leaves the HTTP server's hands: `closeAllConnections()` does not reach it
  // and nothing re-checks the session that opened it. Each one is tracked here (with its session
  // id once authorised) so it ends when that session is signed out, removed or expired, and when
  // the server closes (otherwise `close()` waits for the browser tab to go away).
  const upgraded = new Map<Duplex, string | null>();
  const recheck = setInterval(() => {
    for (const [socket, sessionId] of upgraded) {
      if (sessionId === null) continue;
      let live = false;
      try {
        live = core.auth.sessions.isLive(sessionId);
      } catch {
        // The database is unavailable (shutting down): drop the stream rather than leave it unchecked.
      }
      if (!live) socket.destroy();
    }
  }, o.upgradeRecheckMs ?? 5_000);
  recheck.unref();

  // noVNC WebSocket: same session cookie as the page, and strict scheme+host Origin check.
  const makeOnUpgrade = (isTls: boolean) => {
    const authorize = (req: IncomingMessage) => {
      const who = identify(core.auth, { cookie: req.headers.cookie });
      if (who === 'invalid_key' || who.kind !== 'session') return false;
      if (!isAllowedUpgradeOrigin(req, isTls, trustedOrigins())) return false;
      if (upgraded.has(req.socket)) upgraded.set(req.socket, who.sessionId);
      return true;
    };
    const vnc = core.browser.upgradeHandler({ authorize });
    return (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      upgraded.set(socket, null);
      socket.once('close', () => upgraded.delete(socket));
      // Guard against malformed upgrade URLs before handing off to upgrade handlers.
      try {
        new URL(req.url ?? '/', 'http://localhost');
      } catch {
        socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      try {
        if (!vnc(req, socket, head)) {
          socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
        }
      } catch (err) {
        log.warn('websocket upgrade failed', { err });
        socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      }
    };
  };

  const http = createHttpServer(listener);
  http.on('upgrade', makeOnUpgrade(false));
  const host = o.host ?? config.server.host;
  await listenOn(http, o.port ?? config.server.port, host);
  const addr = http.address() as AddressInfo;
  const url = `http://${addr.family === 'IPv6' ? `[${addr.address}]` : addr.address}:${addr.port}`;

  // ---- LAN HTTPS with certificate hot reload ------------------------------------------------------
  const certFile = config.lan.cert_file;
  const keyFile = config.lan.key_file;
  const lanEnabled = o.lan ?? config.lan.enabled;
  const lanPortOpt = o.lanPort ?? config.lan.port;
  const lanHostOpt = o.lanHost ?? '0.0.0.0';
  let https: HttpsServer | null = null;
  let lanUrl: string | null = null;
  let httpsStarting = false;
  const readTls = () => {
    if (!certFile || !keyFile || !existsSync(certFile) || !existsSync(keyFile)) return null;
    try {
      return { cert: readFileSync(certFile), key: readFileSync(keyFile) };
    } catch (err) {
      log.warn('LAN certificate unreadable', { err });
      return null;
    }
  };
  const startHttpsLate = (tls: { cert: Buffer; key: Buffer }): boolean => {
    if (https || httpsStarting) return false;
    try {
      const srv = createHttpsServer(tls, listener);
      srv.on('upgrade', makeOnUpgrade(true));
      httpsStarting = true;
      void listenOn(srv, lanPortOpt, lanHostOpt).then(
        () => {
          httpsStarting = false;
          https = srv;
          const a = srv.address() as AddressInfo;
          lanUrl = `https://${config.lan.hostname}:${a.port}`;
          log.info('LAN HTTPS listener started after certificate appeared', { lan: lanUrl });
        },
        (err) => {
          httpsStarting = false;
          log.warn('LAN HTTPS late start failed', { err });
          void closeServer(srv);
        },
      );
      return true;
    } catch (err) {
      log.warn('LAN certificate rejected; cannot start HTTPS listener', { err });
      return false;
    }
  };
  const reloadTls = (): boolean => {
    const tls = readTls();
    if (!tls) return false;
    if (!https) {
      return lanEnabled ? startHttpsLate(tls) : false;
    }
    try {
      https.setSecureContext(tls);
      log.info('LAN certificate reloaded');
      return true;
    } catch (err) {
      log.warn('LAN certificate rejected; keeping the previous one', { err });
      return false;
    }
  };
  if (lanEnabled) {
    const tls = readTls();
    if (tls) {
      try {
        https = createHttpsServer(tls, listener);
        https.on('upgrade', makeOnUpgrade(true));
        await listenOn(https, lanPortOpt, lanHostOpt);
        const a = https.address() as AddressInfo;
        lanUrl = `https://${config.lan.hostname}:${a.port}`;
      } catch (err) {
        if (https) await closeServer(https);
        await closeServer(http);
        throw err;
      }
    } else {
      log.warn('LAN HTTPS is enabled but the certificate is missing; serving loopback only', { cert: certFile });
    }
    const poll = o.tlsPollMs ?? 30_000;
    for (const f of [certFile, keyFile]) {
      if (f)
        watchFile(f, { interval: poll, persistent: false }, (cur, prev) => {
          if (cur.mtimeMs !== prev.mtimeMs) reloadTls();
        });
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
    get lanUrl() {
      return lanUrl;
    },
    controlSocket: control ? controlPath : null,
    http,
    get https() {
      return https;
    },
    reloadTls,
    async close() {
      for (const f of [certFile, keyFile]) if (f) unwatchFile(f);
      clearInterval(recheck);
      for (const socket of upgraded.keys()) socket.destroy();
      await Promise.all([
        closeServer(http),
        ...(https ? [closeServer(https)] : []),
        ...(control ? [closeServer(control)] : []),
      ]);
      if (control && controlPath) rmSync(controlPath, { force: true });
    },
  };
}
