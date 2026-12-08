import type { LightEffect, LightSpec } from './states.js';

/**
 * WLED driver: one `POST <wled>/json/state` per change (WLED JSON API). Colour, brightness,
 * effect and speed go to the selected segments; `transition` is in 100 ms units.
 */

/** WLED built-in effect ids (FX_MODE_*): Solid 0, Blink 1, Breathe 2, Colorloop 8, Scan 10. */
export const WLED_EFFECTS: Readonly<Record<LightEffect, number>> = {
  solid: 0,
  blink: 1,
  breathe: 2,
  colorloop: 8,
  scan: 10,
};

export interface WledState {
  on: boolean;
  bri?: number;
  /** Crossfade, in units of 100 ms. */
  transition: number;
  seg?: {
    col: [number, number, number][];
    fx: number;
    sx: number;
    ix: number;
  };
}

const clamp255 = (n: number) => Math.max(0, Math.min(255, Math.round(n)));

/** LightSpec → WLED JSON state body. */
export function wledState(spec: LightSpec): WledState {
  const transition = Math.max(0, Math.min(65535, Math.round(spec.transitionMs / 100)));
  if (!spec.on) return { on: false, transition };
  const [r, g, b] = spec.color.map(clamp255) as [number, number, number];
  return {
    on: true,
    bri: Math.max(1, clamp255(spec.brightness)),
    transition,
    seg: {
      col: [
        [r, g, b],
        [0, 0, 0],
        [0, 0, 0],
      ],
      fx: WLED_EFFECTS[spec.effect],
      sx: clamp255(spec.speed),
      ix: 128,
    },
  };
}

const INTERNAL_PORTS = new Set([7300, 7301, 7302, 7303, 7304, 7305, 7306, 7307, 7443]);

/** `wled.local`, `192.168.1.40`, `http://wled.local/` → `http://wled.local`. */
export function normaliseWledUrl(raw: string): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  const u = new URL(withScheme);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`unsupported WLED url: ${raw}`);
  if (u.username || u.password || u.search || u.hash) {
    throw new Error('WLED url must not include credentials, query or hash');
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === '169.254.169.254') throw new Error('WLED url points to a blocked metadata address');
  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
  if ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && INTERNAL_PORTS.has(port)) {
    throw new Error('WLED url points to an internal opentruffle port');
  }
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

export interface WledOptions {
  url: string;
  fetch: typeof fetch;
  timeoutMs?: number;
}

/** Apply a light state. Throws on network errors or a non-2xx answer. */
export async function applyWled(spec: LightSpec, o: WledOptions): Promise<void> {
  const res = await o.fetch(`${normaliseWledUrl(o.url)}/json/state`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    redirect: 'error',
    body: JSON.stringify(wledState(spec)),
    signal: AbortSignal.timeout(o.timeoutMs ?? 5000),
  });
  if (!res.ok) {
    const reader = res.body?.getReader();
    let text = '';
    if (reader) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < 16 * 1024) {
          const { value, done } = await reader.read();
          if (done || !value) break;
          const take = Math.min(value.byteLength, 16 * 1024 - total);
          chunks.push(take === value.byteLength ? value : value.subarray(0, take));
          total += take;
          if (total >= 16 * 1024) await reader.cancel().catch(() => {});
        }
        text = Buffer.concat(chunks).toString('utf8');
      } catch {
        // ignore read error
      } finally {
        reader.releaseLock();
      }
    }
    throw new Error(`WLED answered ${res.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
  }
  await res.body?.cancel().catch(() => {});
}
