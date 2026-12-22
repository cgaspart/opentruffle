import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { API_PREFIX, EngineProfile, routes } from '@opentruffle/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Core } from './core.js';
import { apiError, HttpError, readJson } from './http-util.js';
import { SystemError } from './system.js';

/**
 * The local control channel for the installer (`install.sh profile|airgap`, `ot`): HTTP over a
 * Unix socket only the service user (and root) can open, so switching the engine profile or
 * air-gap mode with core running goes through core's own flows instead of a restart.
 *
 *   GET  /status                      {version, profile, profile_error, airgap}
 *   POST /profile {profile}           switch and wait; {profile} or an error
 *   POST /airgap  {on, sync_only?}    toggle (sync_only: the caller already wrote the marker and
 *                                     ran the unit; only reconcile settings); AirgapVerify
 *   POST /resync                      re-read the marker and the profile record
 *   POST /tls/reload                  reload the LAN certificate
 *   GET  /api/dreams                  night history and current state, without an activity ping
 *   POST /api/dreams/{run-now,wake,doctor}   use the running core's single orchestrator
 */
export function controlApp(core: Core, o: { reloadTls: () => boolean }): Hono {
  const app = new Hono();
  app.onError((err) => {
    if (err instanceof HttpError) return err.toResponse();
    if (err instanceof SystemError) return new HttpError(err.status, err.code, err.message).toResponse();
    core.log.error('control request failed', { err });
    return new Response(JSON.stringify(apiError('internal', (err as Error).message)), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  });
  app.get('/status', (c) =>
    c.json({
      version: core.version,
      profile: core.system.profile(),
      profile_error: core.system.profileError(),
      airgap: core.settings.get('airgap'),
    }),
  );
  app.post('/profile', async (c) => {
    const { profile } = await readJson(c, z.object({ profile: EngineProfile }));
    const r = core.system.setProfile(profile);
    try {
      await r.done;
    } catch (err) {
      throw new HttpError(409, 'profile_switch_failed', (err as Error).message);
    }
    return c.json({ profile: core.supervisor.profile() });
  });
  app.post('/airgap', async (c) => {
    const body = await readJson(c, z.object({ on: z.boolean(), sync_only: z.boolean().optional() }));
    return c.json(await core.system.setAirgap(body.on, { syncOnly: body.sync_only === true }));
  });
  app.post('/resync', (c) => c.json(core.resync()));
  app.post('/tls/reload', (c) => c.json({ reloaded: o.reloadTls() }));
  // Only these four operations are available over the owner socket. Dispatch to fixed paths
  // so neither a supplied URL nor new Dream routes can expand the local control surface.
  const dream = core.dream.routes();
  for (const key of ['GET /dreams', 'POST /dreams/run-now', 'POST /dreams/wake', 'POST /dreams/doctor'] as const) {
    const { method, path } = routes[key];
    app.on(method, API_PREFIX + path, (c) => dream.fetch(new Request(`http://localhost${path}`, c.req.raw)));
  }
  app.notFound((c) => c.json(apiError('not_found', 'unknown control endpoint'), 404));
  return app;
}

/** Listen on `path` (mode 0600, a stale socket is replaced). */
export async function listenControl(path: string, app: Hono): Promise<Server> {
  // sockaddr_un.sun_path: 104 bytes on macOS/BSD, 108 on Linux (including the NUL); a longer path
  // would be truncated by the kernel and the socket created somewhere else.
  const max = process.platform === 'linux' ? 107 : 103;
  const len = Buffer.byteLength(path);
  if (len > max) throw new Error(`control socket path is too long for a Unix socket (${len} > ${max} bytes): ${path}`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) rmSync(path, { force: true });
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  return server;
}
