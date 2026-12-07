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

export function createHomeAssistantDriver(o: HomeAssistantOptions): HomeAssistantDriver {
  const timeoutMs = o.timeoutMs ?? 5000;
  const cacheMs = o.effectCacheMs ?? 10 * 60_000;
  const effects = new Map<string, { list: string[] | null; at: number }>();

  const base = (url: string) => url.replace(/\/+$/, '');
  const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

  const fail = async (res: Response, what: string): Promise<never> => {
    const text = await res.text().catch(() => '');
    throw new Error(`Home Assistant ${what} answered ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  };

  async function effectList(entityId: string, conn: HomeAssistantConn): Promise<string[] | null> {
    const key = `${base(conn.url)}|${entityId}`;
    const hit = effects.get(key);
    if (hit && o.clock.now() - hit.at < cacheMs) return hit.list;
    const res = await o.fetch(`${base(conn.url)}/api/states/${encodeURIComponent(entityId)}`, {
      headers: headers(conn.token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) throw new Error(`Home Assistant entity ${entityId} not found`);
    if (!res.ok) await fail(res, `GET /api/states/${entityId}`);
    const state = (await res.json()) as { attributes?: { effect_list?: unknown } };
    const raw = state.attributes?.effect_list;
    const list = Array.isArray(raw) ? raw.filter((e): e is string => typeof e === 'string') : null;
    effects.set(key, { list, at: o.clock.now() });
    return list;
  }

  return {
    async apply(spec, entityId, conn) {
      if (!isLightEntity(entityId)) throw new Error(`not a light entity: ${entityId}`);
      const list = spec.on ? await effectList(entityId, conn) : null;
      const call = haServiceCall(spec, entityId, list);
      const res = await o.fetch(`${base(conn.url)}/api/services/light/${call.service}`, {
        method: 'POST',
        headers: headers(conn.token),
        body: JSON.stringify(call.data),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) await fail(res, `light.${call.service}`);
      await res.body?.cancel().catch(() => {});
    },
    reset() {
      effects.clear();
    },
  };
}
