import type { Clock } from '@opentruffle/shared';
import type { LightEffect, LightSpec } from './states.js';

/**
 * Home Assistant driver: `light.turn_on` / `light.turn_off` through the REST API
 * (`POST /api/services/light/<service>` with a long-lived access token). Colour, brightness and
 * transition work on any RGB light; animations are sent as an `effect` only when the entity
 * advertises a matching name in its `effect_list` (WLED, Hue, Nanoleaf… each name them
 * differently), so plain lights never get a service call they would reject.
 */

export interface HomeAssistantConn {
  /** e.g. `http://homeassistant.local:8123`. */
  url: string;
  /** Long-lived access token. */
  token: string;
}

/** Effect names tried, in order, against an entity's `effect_list` (case-insensitive). */
export const HA_EFFECT_CANDIDATES: Readonly<Record<LightEffect, readonly string[]>> = {
  solid: ['Solid', 'None', 'Static'],
  breathe: ['Breathe', 'Breath', 'Breathing', 'Pulse', 'Fade'],
  blink: ['Blink', 'Flash', 'Strobe'],
  scan: ['Scan', 'Scanner', 'Running', 'Chase', 'Larson Scanner'],
  colorloop: ['Colorloop', 'Color loop', 'Colorful', 'Rainbow', 'Prism'],
};

/** Pick the entity's own effect name for an animation, or undefined if it has none. */
export function matchEffect(effect: LightEffect, effectList: readonly string[] | null | undefined): string | undefined {
  if (!effectList?.length) return undefined;
  const byLower = new Map(effectList.map((e) => [e.toLowerCase(), e]));
  for (const candidate of HA_EFFECT_CANDIDATES[effect]) {
    const hit = byLower.get(candidate.toLowerCase());
    if (hit) return hit;
  }
  return undefined;
}

export interface HaServiceCall {
  service: 'turn_on' | 'turn_off';
  data: Record<string, unknown>;
}

/** LightSpec → Home Assistant service call. */
export function haServiceCall(spec: LightSpec, entityId: string, effectList?: readonly string[] | null): HaServiceCall {
  const transition = Math.round(spec.transitionMs / 100) / 10;
  if (!spec.on) return { service: 'turn_off', data: { entity_id: entityId, transition } };
  const effect = matchEffect(spec.effect, effectList);
  return {
    service: 'turn_on',
    data: {
      entity_id: entityId,
      rgb_color: spec.color.map((c) => Math.max(0, Math.min(255, Math.round(c)))),
      brightness: Math.max(1, Math.min(255, Math.round(spec.brightness))),
      transition,
      ...(effect ? { effect } : {}),
    },
  };
}

export const isLightEntity = (id: string): boolean => /^light\.[a-z0-9_]+$/.test(id);

export interface HomeAssistantOptions {
  fetch: typeof fetch;
  clock: Clock;
  timeoutMs?: number;
  /** How long an entity's effect_list is cached (default 10 min). */
  effectCacheMs?: number;
}

export interface HomeAssistantDriver {
  apply(spec: LightSpec, entityId: string, conn: HomeAssistantConn): Promise<void>;
  /** Forget cached entity attributes (settings changed). */
  reset(): void;
}

const INTERNAL_PORTS = new Set([7300, 7301, 7302, 7303, 7304, 7305, 7306, 7307, 7443]);

/** Validate and normalise a Home Assistant base URL (rejects non-http(s), credentials, query/hash, metadata/internal ports). */
export function normaliseHaUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('invalid Home Assistant URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`unsupported Home Assistant URL scheme`);
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('Home Assistant URL must not include credentials, query or hash');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '169.254.169.254') throw new Error('Home Assistant URL points to a blocked metadata address');
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && INTERNAL_PORTS.has(port)) {
    throw new Error('Home Assistant URL points to an internal opentruffle port');
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

async function readBounded(res: Response, maxBytes = 64 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      if (take > 0) {
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    // ignore read errors
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

const redactToken = (s: string, token: string): string => (token ? s.split(token).join('<token>') : s);

export function createHomeAssistantDriver(o: HomeAssistantOptions): HomeAssistantDriver {
  const timeoutMs = o.timeoutMs ?? 5000;
  const cacheMs = o.effectCacheMs ?? 10 * 60_000;
  const effects = new Map<string, { list: string[] | null; at: number }>();

  const headers = (token: string) => {
    if (!token || /[\r\n]/.test(token)) throw new Error('invalid Home Assistant token');
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  };

  const fail = async (res: Response, what: string, token: string): Promise<never> => {
    const text = redactToken(await readBounded(res, 16 * 1024), token);
    throw new Error(`Home Assistant ${what} answered ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  };

  async function effectList(entityId: string, baseUrl: string, token: string): Promise<string[] | null> {
    const key = `${baseUrl}|${entityId}`;
    const hit = effects.get(key);
    if (hit && o.clock.now() - hit.at < cacheMs) return hit.list;
    let res: Response;
    try {
      res = await o.fetch(`${baseUrl}/api/states/${encodeURIComponent(entityId)}`, {
        headers: headers(token),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new Error(
        `Home Assistant GET /api/states/${entityId} failed: ${redactToken((err as Error).message, token)}`,
      );
    }
    if (res.status === 404) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Home Assistant entity ${entityId} not found`);
    }
    if (!res.ok) await fail(res, `GET /api/states/${entityId}`, token);
    const bodyText = await readBounded(res, 128 * 1024);
    const state = (bodyText ? JSON.parse(bodyText) : {}) as { attributes?: { effect_list?: unknown } };
    const raw = state.attributes?.effect_list;
    const list = Array.isArray(raw) ? raw.filter((e): e is string => typeof e === 'string') : null;
    effects.set(key, { list, at: o.clock.now() });
    return list;
  }

  return {
    async apply(spec, entityId, conn) {
      if (!isLightEntity(entityId)) throw new Error(`not a light entity: ${entityId}`);
      const baseUrl = normaliseHaUrl(conn.url);
      const hdrs = headers(conn.token);
      const list = spec.on ? await effectList(entityId, baseUrl, conn.token) : null;
      const call = haServiceCall(spec, entityId, list);
      let res: Response;
      try {
        res = await o.fetch(`${baseUrl}/api/services/light/${call.service}`, {
          method: 'POST',
          headers: hdrs,
          redirect: 'error',
          body: JSON.stringify(call.data),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new Error(
          `Home Assistant light.${call.service} failed: ${redactToken((err as Error).message, conn.token)}`,
        );
      }
      if (!res.ok) await fail(res, `light.${call.service}`, conn.token);
      await res.body?.cancel().catch(() => {});
    },
    reset() {
      effects.clear();
    },
  };
}
