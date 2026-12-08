import type { AmbientState, RunTrigger } from '@opentruffle/shared';

/**
 * Ambient light state model (§1.7 O7): the agent's state (idle, thinking, attention, dreaming,
 * off) is derived from bus signals, optionally overridden (`ambient_set`, the `+` menu
 * "LEDs off"), and rendered through a theme into a provider-neutral LightSpec that the WLED and
 * Home Assistant drivers translate. Scheduled dimming scales brightness inside a daily window.
 */

export type Rgb = readonly [number, number, number];

/** Provider-neutral animation; drivers map these to WLED effects or HA effect names. */
export type LightEffect = 'solid' | 'breathe' | 'blink' | 'scan' | 'colorloop';

export interface LightSpec {
  on: boolean;
  color: Rgb;
  /** 0–255. */
  brightness: number;
  effect: LightEffect;
  /** Animation speed 0–255 (WLED `sx`). */
  speed: number;
  /** Fade between states, ms. */
  transitionMs: number;
}

export type LitState = Exclude<AmbientState, 'off'>;

export interface AmbientTheme {
  name: string;
  label: string;
  states: Readonly<Record<LitState, Omit<LightSpec, 'on' | 'transitionMs'>>>;
}

export const DEFAULT_TRANSITION_MS = 700;

/** Built-in themes. `default` echoes the violet/pink glow of the reference hardware. */
export const THEMES: Readonly<Record<string, AmbientTheme>> = {
  default: {
    name: 'default',
    label: 'Glow',
    states: {
      idle: { color: [124, 58, 237], brightness: 90, effect: 'solid', speed: 0 },
      thinking: { color: [217, 70, 239], brightness: 160, effect: 'breathe', speed: 200 },
      attention: { color: [255, 120, 30], brightness: 210, effect: 'blink', speed: 60 },
      dreaming: { color: [67, 20, 160], brightness: 40, effect: 'breathe', speed: 30 },
    },
  },
  tron: {
    name: 'tron',
    label: 'Tron',
    states: {
      idle: { color: [0, 200, 255], brightness: 100, effect: 'solid', speed: 0 },
      thinking: { color: [0, 230, 255], brightness: 170, effect: 'scan', speed: 180 },
      attention: { color: [255, 100, 0], brightness: 220, effect: 'blink', speed: 70 },
      dreaming: { color: [0, 60, 120], brightness: 45, effect: 'breathe', speed: 25 },
    },
  },
  warm: {
    name: 'warm',
    label: 'Warm',
    states: {
      idle: { color: [255, 150, 60], brightness: 80, effect: 'solid', speed: 0 },
      thinking: { color: [255, 180, 90], brightness: 140, effect: 'breathe', speed: 170 },
      attention: { color: [255, 60, 20], brightness: 200, effect: 'blink', speed: 60 },
      dreaming: { color: [120, 40, 10], brightness: 25, effect: 'breathe', speed: 20 },
    },
  },
  calm: {
    name: 'calm',
    label: 'Calm',
    states: {
      idle: { color: [255, 236, 210], brightness: 30, effect: 'solid', speed: 0 },
      thinking: { color: [255, 236, 210], brightness: 70, effect: 'breathe', speed: 120 },
      attention: { color: [255, 196, 120], brightness: 130, effect: 'solid', speed: 0 },
      dreaming: { color: [255, 236, 210], brightness: 8, effect: 'breathe', speed: 15 },
    },
  },
  rainbow: {
    name: 'rainbow',
    label: 'Rainbow',
    states: {
      idle: { color: [255, 0, 128], brightness: 80, effect: 'colorloop', speed: 40 },
      thinking: { color: [255, 0, 128], brightness: 160, effect: 'colorloop', speed: 200 },
      attention: { color: [255, 255, 255], brightness: 220, effect: 'blink', speed: 80 },
      dreaming: { color: [80, 0, 160], brightness: 30, effect: 'colorloop', speed: 10 },
    },
  },
};

export const THEME_NAMES = Object.keys(THEMES);

export const isTheme = (name: string): boolean => Object.hasOwn(THEMES, name);

/** Brightness multiplier inside the scheduled dimming window (A19 "dim LEDs 8pm–6am"). */
export const DIM_FACTOR = 0.25;

export const OFF_SPEC: LightSpec = {
  on: false,
  color: [0, 0, 0],
  brightness: 0,
  effect: 'solid',
  speed: 0,
  transitionMs: DEFAULT_TRANSITION_MS,
};

/** The light for a state under a theme (unknown themes fall back to `default`). */
export function lightFor(state: AmbientState, themeName: string, o: { dimmed?: boolean } = {}): LightSpec {
  if (state === 'off') return OFF_SPEC;
  const theme = isTheme(themeName) ? THEMES[themeName]! : THEMES.default!;
  const s = theme.states[state];
  const brightness = o.dimmed ? Math.max(1, Math.round(s.brightness * DIM_FACTOR)) : s.brightness;
  return {
    on: true,
    color: s.color,
    brightness,
    effect: s.effect,
    speed: s.speed,
    transitionMs: DEFAULT_TRANSITION_MS,
  };
}

// ---------------------------------------------------------------------------
// Signals → automatic state
// ---------------------------------------------------------------------------

/** Run triggers that light up "thinking"; housekeeping (worker) and Dream datagen runs do not. */
export const THINKING_TRIGGERS: ReadonlySet<RunTrigger> = new Set<RunTrigger>([
  'user',
  'card',
  'schedule',
  'proactive',
  'api',
]);

/** A running run with no status for this long is treated as gone (the agent's wall clock is 10 min). */
export const RUN_STALE_MS = 11 * 60_000;
/** A high/urgent notification keeps "attention" on for this long. */
export const ATTENTION_HOLD_MS = 5 * 60_000;
/** Dream counts as running until this long after its last progress event. */
export const DREAM_STALE_MS = 30 * 60_000;

export interface AmbientSignals {
  /** run_id → time it was last seen running. */
  runs: Map<string, number>;
  /** Pending approval ids. */
  approvals: Set<string>;
  /** Attention requested (e.g. urgent notification) until this time. */
  attentionUntil: number | null;
  /** Dream in progress until this time (refreshed by every progress event). */
  dreamingUntil: number | null;
}

export const emptySignals = (): AmbientSignals => ({
  runs: new Map(),
  approvals: new Set(),
  attentionUntil: null,
  dreamingUntil: null,
});

/** Priority: attention (something needs the user) > thinking > dreaming > idle. */
export function autoState(s: AmbientSignals, now: number): LitState {
  if (s.approvals.size > 0 || (s.attentionUntil !== null && s.attentionUntil > now)) return 'attention';
  for (const seen of s.runs.values()) if (now - seen < RUN_STALE_MS) return 'thinking';
  if (s.dreamingUntil !== null && s.dreamingUntil > now) return 'dreaming';
  return 'idle';
}

/** Drop expired signals; returns true when anything changed. */
export function pruneSignals(s: AmbientSignals, now: number): boolean {
  let changed = false;
  for (const [id, seen] of s.runs) {
    if (now - seen >= RUN_STALE_MS) {
      s.runs.delete(id);
      changed = true;
    }
  }
  if (s.attentionUntil !== null && s.attentionUntil <= now) {
    s.attentionUntil = null;
    changed = true;
  }
  if (s.dreamingUntil !== null && s.dreamingUntil <= now) {
    s.dreamingUntil = null;
    changed = true;
  }
  return changed;
}

/** The earliest future time at which a signal expires (for the wake-up timer). */
export function nextSignalExpiry(s: AmbientSignals): number | null {
  const times: number[] = [];
  for (const seen of s.runs.values()) times.push(seen + RUN_STALE_MS);
  if (s.attentionUntil !== null) times.push(s.attentionUntil);
  if (s.dreamingUntil !== null) times.push(s.dreamingUntil);
  return times.length ? Math.min(...times) : null;
}

/** A manual state (`ambient_set`, POST /ambient). `until: null` holds until replaced. */
export interface StateOverride {
  state: AmbientState;
  until: number | null;
}

export const overrideActive = (o: { until: number | null } | null, now: number): boolean =>
  !!o && (o.until === null || o.until > now);

export function effectiveState(auto: LitState, override: StateOverride | null, now: number): AmbientState {
  return overrideActive(override, now) ? override!.state : auto;
}

// ---------------------------------------------------------------------------
// Scheduled dimming (timezone aware)
// ---------------------------------------------------------------------------

export function parseTimeOfDay(hhmm: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (!m) throw new Error(`invalid time of day: ${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Local minute-of-day (fractional) at `ts` in `timeZone`; unknown zones fall back to UTC. */
export function localMinutes(ts: number, timeZone: string): number {
  let f = formatters.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return localMinutes(ts, 'UTC');
    }
    formatters.set(timeZone, f);
  }
  const parts = f.formatToParts(new Date(ts));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (get('hour') % 24) * 60 + get('minute') + get('second') / 60;
}

export interface DimSchedule {
  enabled: boolean;
  from: string;
  to: string;
}

export function isDimmed(ts: number, dim: DimSchedule, timeZone: string): boolean {
  if (!dim.enabled) return false;
  const from = parseTimeOfDay(dim.from);
  const to = parseTimeOfDay(dim.to);
  if (from === to) return false;
  const m = localMinutes(ts, timeZone);
  return from < to ? m >= from && m < to : m >= from || m < to;
}

/**
 * The next instant after `ts` when dimming switches on or off (or null if dimming is disabled).
 * Found by stepping a minute at a time across the next 25 hours and refining to the second:
 * exact across DST changes without date arithmetic.
 */
export function nextDimBoundary(ts: number, dim: DimSchedule, timeZone: string): number | null {
  if (!dim.enabled || dim.from === dim.to) return null;
  const now = isDimmed(ts, dim, timeZone);
  const minute = 60_000;
  let t = Math.floor(ts / minute) * minute + minute;
  for (let i = 0; i < 25 * 60; i++, t += minute) {
    if (isDimmed(t, dim, timeZone) !== now) {
      // Zones with sub-minute offsets are vanishingly rare; refine to the second anyway.
      let lo = t - minute;
      let hi = t;
      while (hi - lo > 1000) {
        const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
        if (mid <= lo) break;
        if (isDimmed(mid, dim, timeZone) !== now) hi = mid;
        else lo = mid;
      }
      return Math.max(hi, ts + 1);
    }
  }
  // Narrow windows skipped by a spring-forward DST jump still resume checking the next day.
  return ts + 24 * 60 * 60_000;
}
