import {
  type AmbientApi,
  AmbientSetArgs,
  type AmbientState,
  type AmbientStatus,
  type ApiError,
  type EventBus,
  type KernelDeps,
  routes,
  type SqlDb,
  type ToolProvider,
  type Vault,
} from '@opentruffle/shared';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { z } from 'zod';
import { createHomeAssistantDriver, type HomeAssistantConn } from './homeassistant.js';
import {
  ATTENTION_HOLD_MS,
  autoState,
  DREAM_STALE_MS,
  effectiveState,
  emptySignals,
  isDimmed,
  isTheme,
  type LightSpec,
  lightFor,
  nextDimBoundary,
  nextSignalExpiry,
  OFF_SPEC,
  overrideActive,
  pruneSignals,
  type StateOverride,
  THEME_NAMES,
  THINKING_TRIGGERS,
} from './states.js';
import { ambientToolProvider } from './tools.js';
import { applyWled, normaliseWledUrl } from './wled.js';

export * from './homeassistant.js';
export * from './states.js';
export * from './tools.js';
export * from './wled.js';

/**
 * Vault record for the Home Assistant light: `{url: string, token: string}`, where `url` is the
 * REST base (e.g. `http://homeassistant.local:8123`) and `token` a long-lived access token.
 *
 * Contract gap: no shared route, tool or settings key writes it yet (`SettingsSchema.ambient` has
 * only `ha_entity_id`). Until one does, the module also reads the vault record of the first
 * healthy `connections` row whose `app_id` is `homeassistant` (or `home_assistant` / `ha`), taking
 * the URL from `url` | `base_url` | `ha_url` and the token from `token` | `access_token` |
 * `ha_token`. The Home Assistant connector (chunks 6b/6c) must store those keys for the light to
 * work through it; otherwise a missing-credentials warning names this record.
 */
export const HA_VAULT_REF = 'ambient.homeassistant';
/** Retry delay after the light could not be reached. */
export const RENDER_RETRY_MS = 30_000;
/**
 * Longest single timer. `until` may be weeks away, beyond what setTimeout accepts (2^31−1 ms; a
 * larger delay fires after 1 ms and would spin); waking daily is harmless since update() reschedules.
 */
export const MAX_WAKE_MS = 24 * 3600_000;

export class AmbientError extends Error {
  override name = 'AmbientError';
}

/** Optional extras alongside KernelDeps (the contract's CreateAmbient takes KernelDeps only). */
export interface AmbientOptions {
  fetch?: typeof fetch;
  /** Used to find the Home Assistant URL and token. */
  vault?: Vault;
  /** Override how the Home Assistant connection is found. */
  homeAssistant?: () => Promise<HomeAssistantConn | null>;
  /** Per-request timeout for the light (default 5 s). */
  timeoutMs?: number;
}

export type AmbientModuleDeps = KernelDeps & AmbientOptions;

export interface AmbientModule extends AmbientApi {
  /** The light state in effect, as `POST /ambient` returns it. */
  status(): AmbientStatus;
  /** The provider-neutral light currently wanted. */
  light(): LightSpec;
  /** Last provider error, or null when the light is in sync (or no provider is configured). */
  lastError(): string | null;
  /** Resolves once pending light updates have been sent. */
  settled(): Promise<void>;
  /** Unsubscribe from the bus and cancel timers. */
  stop(): void;
}

interface Target {
  key: string;
  apply(spec: LightSpec): Promise<void>;
}

const pick = (rec: Record<string, unknown> | null | undefined, ...keys: string[]): string | undefined => {
  for (const k of keys) {
    const v = rec?.[k];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
};

/**
 * Home Assistant URL and token: the vault record `ambient.homeassistant`, else the first healthy
 * Home Assistant connector connection's vault record.
 */
async function vaultHomeAssistant(db: SqlDb, vault: Vault | undefined): Promise<HomeAssistantConn | null> {
  if (!vault) return null;
  const read = (rec: Record<string, unknown> | null) => {
    const url = pick(rec, 'url', 'base_url', 'ha_url');
    const token = pick(rec, 'token', 'access_token', 'ha_token');
    return url && token ? { url, token } : null;
  };
  const own = read(await vault.get(HA_VAULT_REF));
  if (own) return own;
  const conn = db
    .prepare<{ vault_ref: string }>(
      "SELECT vault_ref FROM connections WHERE app_id IN ('homeassistant', 'home_assistant', 'ha') AND status = 'ok' AND vault_ref IS NOT NULL ORDER BY created_at LIMIT 1",
    )
    .get();
  return conn ? read(await vault.get(conn.vault_ref)) : null;
}

/** One ambient module per bus: `createAmbient`, `http` and `tools` share it. */
const instances = new WeakMap<EventBus, AmbientModule>();

/**
 * Ambient lights (§1.7 O7). Follows the agent through the bus — a running user/proactive run is
 * `thinking`, a pending approval or an urgent notification is `attention`, a Dream in progress is
 * `dreaming`, otherwise `idle` — unless overridden by `set()`. Renders the state through the
 * selected theme (with scheduled dimming) to WLED or a Home Assistant light, and announces
 * changes as `ambient.state` events.
 */
export function createAmbient(deps: AmbientModuleDeps): AmbientModule {
  const existing = instances.get(deps.bus);
  if (existing) return existing;

  const { bus, clock, settings, db } = deps;
  const log = deps.log.child({ pkg: 'ambient' });
  const doFetch = deps.fetch ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? 5000;
  const haConn = deps.homeAssistant ?? (() => vaultHomeAssistant(db, deps.vault));
  const ha = createHomeAssistantDriver({ fetch: doFetch, clock, timeoutMs });

  const signals = emptySignals();
  let override: StateOverride | null = null;
  let themeOverride: { name: string; until: number } | null = null;
  let emitted: AmbientStatus | null = null;
  let desired: LightSpec = OFF_SPEC;
  let nextDimAt: number | null | undefined;
  let cancelWake: (() => void) | null = null;
  let cancelRetry: (() => void) | null = null;
  let rendering: Promise<void> | null = null;
  let dirty = false;
  let lastKey: string | null = null;
  let prevTarget: Target | null = null;
  let error: string | null = null;
  let stopped = false;

  try {
    for (const r of db.prepare<{ id: string }>("SELECT id FROM approvals WHERE state = 'pending'").all()) {
      signals.approvals.add(r.id);
    }
  } catch (err) {
    log.debug('could not read pending approvals', { err });
  }

  const compute = (now: number) => {
    if (override && !overrideActive(override, now)) override = null;
    if (themeOverride && !overrideActive(themeOverride, now)) themeOverride = null;
    pruneSignals(signals, now);
    const amb = settings.get('ambient');
    const state = effectiveState(autoState(signals, now), override, now);
    const theme = themeOverride?.name ?? amb.theme;
    const until = override ? override.until : (themeOverride?.until ?? null);
    const dimmed = isDimmed(now, amb.dim, settings.get('timezone'));
    return { status: { state, theme, until } satisfies AmbientStatus, spec: lightFor(state, theme, { dimmed }) };
  };

  const scheduleWake = (now: number) => {
    cancelWake?.();
    cancelWake = null;
    if (nextDimAt === undefined || (nextDimAt !== null && nextDimAt <= now)) {
      nextDimAt = nextDimBoundary(now, settings.get('ambient').dim, settings.get('timezone'));
    }
    const times = [override?.until, themeOverride?.until, nextSignalExpiry(signals), nextDimAt].filter(
      (t): t is number => typeof t === 'number',
    );
    if (!times.length) return;
    const at = Math.min(...times);
    cancelWake = clock.setTimeout(update, Math.min(Math.max(0, at - now), MAX_WAKE_MS));
  };

  const isLanUrl = (raw: string): boolean => {
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (
        host === 'localhost' ||
        host === '::1' ||
        host.endsWith('.local') ||
        host.endsWith('.lan') ||
        host.endsWith('.home.arpa')
      ) {
        return true;
      }
      const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
      if (v4) {
        const [a, b] = [Number(v4[1]), Number(v4[2])];
        return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
      }
      return /^f[cd][0-9a-f]{2}:/.test(host);
    } catch {
      return false;
    }
  };

  const target = async (): Promise<Target | null> => {
    const amb = settings.get('ambient');
    const airgap = settings.get('airgap');
    if (amb.provider === 'wled' && amb.wled_url) {
      const url = normaliseWledUrl(amb.wled_url);
      if (airgap && !isLanUrl(url)) throw new Error('WLED remote URL blocked in air-gap mode');
      return { key: `wled|${url}`, apply: (spec) => applyWled(spec, { url, fetch: doFetch, timeoutMs }) };
    }
    if (amb.provider === 'homeassistant' && amb.ha_entity_id) {
      const entity = amb.ha_entity_id;
      const conn = await haConn();
      if (!conn) {
        throw new Error(
          `Home Assistant is not connected: no URL and token found (store {url, token} in vault record "${HA_VAULT_REF}" or connect the Home Assistant connector)`,
        );
      }
      if (airgap && !isLanUrl(conn.url)) throw new Error('Home Assistant remote URL blocked in air-gap mode');
      return { key: `ha|${conn.url}|${entity}`, apply: (spec) => ha.apply(spec, entity, conn) };
    }
    return null;
  };

  /** Why a selected provider cannot be used (settings incomplete), or null. */
  const incompleteConfig = (): string | null => {
    const amb = settings.get('ambient');
    if (amb.provider === 'wled' && !amb.wled_url) return 'ambient provider is "wled" but ambient.wled_url is not set';
    if (amb.provider === 'homeassistant' && !amb.ha_entity_id) {
      return 'ambient provider is "homeassistant" but ambient.ha_entity_id is not set';
    }
    return null;
  };
  let configWarning: string | null = null;

  /** The light we drove before is no longer the target: switch it off, best effort, once. */
  const retirePrevious = async () => {
    const old = prevTarget;
    prevTarget = null;
    if (old) await old.apply(OFF_SPEC).catch((err) => log.debug('could not switch old light off', { err }));
  };

  const setError = (msg: string | null) => {
    if (msg && msg !== error) log.warn('ambient light update failed', { error: msg });
    if (!msg && error) log.info('ambient light reachable again');
    error = msg;
    if (msg && !cancelRetry && !stopped) {
      cancelRetry = clock.setTimeout(() => {
        cancelRetry = null;
        void flush();
      }, RENDER_RETRY_MS);
    }
    if (!msg && cancelRetry) {
      cancelRetry();
      cancelRetry = null;
    }
  };

  const renderOnce = async () => {
    const spec = desired;
    let t: Target | null;
    try {
      t = await target();
    } catch (err) {
      // The light can no longer be resolved (e.g. Home Assistant credentials gone): do not leave
      // the old one in its last state (say, blinking for attention).
      lastKey = null;
      await retirePrevious();
      setError((err as Error).message);
      return;
    }
    if (!t) {
      const note = incompleteConfig();
      if (note && note !== configWarning) log.warn(note);
      configWarning = note;
      lastKey = null;
      // Provider switched to none (or its settings were cleared): switch the old light off.
      await retirePrevious();
      setError(null);
      return;
    }
    configWarning = null;
    const key = `${t.key}|${JSON.stringify(spec)}`;
    if (key === lastKey) return;
    // The light moved (provider or device changed): switch the old one off, best effort.
    if (prevTarget && prevTarget.key !== t.key) await retirePrevious();
    try {
      await t.apply(spec);
      lastKey = key;
      prevTarget = t;
      setError(null);
    } catch (err) {
      lastKey = null;
      setError((err as Error).message);
    }
  };

  const flush = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (rendering) {
      dirty = true;
      return rendering;
    }
    rendering = (async () => {
      do {
        dirty = false;
        await renderOnce();
      } while (dirty && !stopped);
    })().finally(() => {
      rendering = null;
    });
    return rendering;
  };

  function update() {
    if (stopped) return;
    const now = clock.now();
    const c = compute(now);
    if (
      !emitted ||
      emitted.state !== c.status.state ||
      emitted.theme !== c.status.theme ||
      emitted.until !== c.status.until
    ) {
      emitted = c.status;
      bus.emit(
        'ambient.state',
        {
          state: c.status.state,
          ...(c.status.theme ? { theme: c.status.theme } : {}),
          ...(c.status.until !== null ? { until: c.status.until } : {}),
        },
        { persist: false },
      );
    }
    desired = c.spec;
    scheduleWake(now);
    void flush();
  }

  const unsubscribe = [
    bus.on('run.status', (e) => {
      const { run_id, trigger, status } = e.payload;
      if (status === 'running' && THINKING_TRIGGERS.has(trigger)) signals.runs.set(run_id, clock.now());
      else if (!signals.runs.delete(run_id)) return;
      update();
    }),
    bus.on('approval.created', (e) => {
      if (e.payload.approval.state !== 'pending') return;
      signals.approvals.add(e.payload.approval.id);
      update();
    }),
    bus.on('approval.decided', (e) => {
      if (signals.approvals.delete(e.payload.approval.id)) update();
    }),
    bus.on('notification', (e) => {
      if (e.payload.urgency !== 'high' && e.payload.urgency !== 'urgent') return;
      signals.attentionUntil = Math.max(signals.attentionUntil ?? 0, clock.now() + ATTENTION_HOLD_MS);
      update();
    }),
    bus.on('dream.progress', () => {
      const was = signals.dreamingUntil;
      signals.dreamingUntil = clock.now() + DREAM_STALE_MS;
      if (was === null) update();
      else scheduleWake(clock.now());
    }),
    bus.on('dream.finished', () => {
      if (signals.dreamingUntil === null) return;
      signals.dreamingUntil = null;
      update();
    }),
    settings.onChange((key) => {
      if (key !== 'ambient' && key !== 'timezone' && key !== 'airgap') return;
      nextDimAt = undefined;
      ha.reset();
      lastKey = null;
      update();
    }),
  ];

  const MAX_DATE_MS = 8_640_000_000_000_000;

  const set = async (raw: AmbientSetArgs): Promise<void> => {
    const parsed = AmbientSetArgs.safeParse(raw);
    if (!parsed.success) throw new AmbientError(z.prettifyError(parsed.error));
    const a = parsed.data;
    const now = clock.now();
    if (a.state === undefined && a.theme === undefined) throw new AmbientError('give a state, a theme, or both');
    if (a.theme !== undefined && !isTheme(a.theme)) {
      throw new AmbientError(`unknown theme "${a.theme}" (available: ${THEME_NAMES.join(', ')})`);
    }
    if (a.until !== undefined && (a.until <= now || a.until > MAX_DATE_MS)) {
      throw new AmbientError(a.until <= now ? 'until is in the past' : 'until exceeds maximum valid timestamp');
    }
    // Apply state override before settings.set so synchronous onChange renders the final state directly.
    if (a.state !== undefined) {
      // `idle` without a deadline means "back to automatic".
      override = a.state === 'idle' && a.until === undefined ? null : { state: a.state, until: a.until ?? null };
    }
    if (a.theme !== undefined) {
      if (a.until !== undefined) themeOverride = { name: a.theme, until: a.until };
      else {
        themeOverride = null;
        if (settings.get('ambient').theme !== a.theme)
          settings.set('ambient', { ...settings.get('ambient'), theme: a.theme });
      }
    }
    update();
    await flush();
  };

  const module: AmbientModule = {
    set,
    state: (): AmbientState => compute(clock.now()).status.state,
    status: () => compute(clock.now()).status,
    light: () => compute(clock.now()).spec,
    lastError: () => error,
    settled: async () => {
      while (rendering) await rendering;
    },
    stop() {
      stopped = true;
      for (const off of unsubscribe) off();
      cancelWake?.();
      cancelRetry?.();
      instances.delete(bus);
    },
  };
  instances.set(bus, module);
  update();
  return module;
}

// ---------------------------------------------------------------------------
// Package factories (§3.1 rule)
// ---------------------------------------------------------------------------

const apiError = (code: string, message: string, details?: unknown): ApiError => ({
  error: { code, message, ...(details !== undefined ? { details } : {}) },
});

/** `POST /ambient` (the `+` menu "LEDs off", Settings → Ambient preview). */
export function http(deps: AmbientModuleDeps & { ambient?: AmbientModule }): Hono {
  const ambient = deps.ambient ?? createAmbient(deps);
  const app = new Hono();
  const fail = (status: ContentfulStatusCode, code: string, message: string, details?: unknown) =>
    new Response(JSON.stringify(apiError(code, message, details)), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const r = routes['POST /ambient'];
  app.post(r.path, async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return fail(400, 'invalid_json', 'request body must be JSON');
    }
    const body = r.body.safeParse(raw);
    if (!body.success) return fail(400, 'validation_error', 'invalid ambient request', body.error.issues);
    try {
      await ambient.set(body.data);
    } catch (err) {
      if (err instanceof AmbientError) return fail(400, 'invalid_ambient', err.message);
      throw err;
    }
    return c.json(ambient.status(), 200);
  });
  return app;
}

/** The `ambient_set` tool (§4.2). */
export function tools(deps: AmbientModuleDeps & { ambient?: AmbientModule }): ToolProvider {
  const ambient = deps.ambient ?? createAmbient(deps);
  return ambientToolProvider(ambient, deps.clock);
}
