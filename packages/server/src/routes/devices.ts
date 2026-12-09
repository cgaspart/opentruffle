import { type AgentApi, type DreamApi, routes, type SqlDb } from '@opentruffle/shared';
import { Hono } from 'hono';
import {
  type AuthEnv,
  type AuthServices,
  CLEAR_SITE_CACHE,
  clearSessionCookie,
  requireRecentIfSession,
  toDevice,
} from '../auth/index.js';
import { HttpError, isSecureRequest, readJson, readParams } from '../http-util.js';
import { audit } from '../state.js';

export interface DeviceRoutesDeps {
  db: SqlDb;
  auth: AuthServices;
  agent: Pick<AgentApi, 'notePresence'>;
  dream: () => Pick<DreamApi, 'noteActivity'> | undefined;
  now: () => number;
}

const R = routes;

/** Devices, presence pings and API keys (§3.4 Auth and devices; push subscription is notify's). */
export function deviceRoutes(d: DeviceRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const { sessions, apiKeys } = d.auth;
  const currentDevice = (c: { get(k: 'principal'): AuthEnv['Variables']['principal'] }) => {
    const p = c.get('principal');
    return p.kind === 'session' ? p.deviceId : null;
  };

  app.post(R['POST /presence'].path, async (c) => {
    const body = await readJson(c, R['POST /presence'].body);
    const deviceId = body.device_id ?? currentDevice(c);
    if (!deviceId) throw new HttpError(400, 'device_required', 'device_id is required without a session');
    if (!sessions.device(deviceId)) throw new HttpError(404, 'not_found', 'no such device');
    d.agent.notePresence({ ...body, device_id: deviceId, at: d.now() });
    if (body.foreground) d.dream()?.noteActivity('pwa', d.now());
    return c.json({ ok: true as const });
  });

  app.get(R['GET /devices'].path, (c) => {
    const current = currentDevice(c);
    return c.json({ devices: sessions.devices().map((r) => toDevice(r, current)) });
  });

  app.get(R['GET /devices/:id'].path, (c) => {
    const { id } = readParams(c, R['GET /devices/:id'].params);
    const row = sessions.device(id);
    if (!row) throw new HttpError(404, 'not_found', 'no such device');
    return c.json(toDevice(row, currentDevice(c)));
  });

  app.patch(R['PATCH /devices/:id'].path, async (c) => {
    const { id } = readParams(c, R['PATCH /devices/:id'].params);
    const body = await readJson(c, R['PATCH /devices/:id'].body);
    const row = sessions.updateDevice(id, body);
    if (!row) throw new HttpError(404, 'not_found', 'no such device');
    return c.json(toDevice(row, currentDevice(c)));
  });

  app.delete(R['DELETE /devices/:id'].path, (c) => {
    const { id } = readParams(c, R['DELETE /devices/:id'].params);
    if (!sessions.deleteDevice(id)) throw new HttpError(404, 'not_found', 'no such device');
    audit(d.db, { now: d.now }, 'user', 'device.removed', id);
    // Removing the device you are on signs you out.
    if (id === currentDevice(c)) {
      c.header('set-cookie', clearSessionCookie(isSecureRequest(c)));
      c.header('clear-site-data', CLEAR_SITE_CACHE);
    }
    return c.json({ ok: true as const });
  });

  app.get(R['GET /api-keys'].path, (c) => c.json({ keys: apiKeys.list() }));

  app.post(R['POST /api-keys'].path, async (c) => {
    requireRecentIfSession(c.get('principal'), d.now());
    const body = await readJson(c, R['POST /api-keys'].body);
    const created = apiKeys.create(body.label, body.scopes);
    audit(d.db, { now: d.now }, 'user', 'api_key.created', created.id, { scopes: created.scopes });
    return c.json(created, 201);
  });

  app.delete(R['DELETE /api-keys/:id'].path, (c) => {
    const { id } = readParams(c, R['DELETE /api-keys/:id'].params);
    if (!apiKeys.revoke(id)) throw new HttpError(404, 'not_found', 'no such API key');
    audit(d.db, { now: d.now }, 'user', 'api_key.revoked', id);
    return c.json({ ok: true as const });
  });

  return app;
}
