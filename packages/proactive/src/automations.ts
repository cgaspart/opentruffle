import {
  Duration,
  JOB_TYPES,
  type Schedule,
  type ScheduleAction,
  type ScheduleSpec,
  type Settings,
  type SettingsKey,
} from '@opentruffle/shared';
import { type ProactiveContext, stateGet, stateSet } from './context.js';
import { CHECK_EVERY } from './meeting-prep.js';
import type { ProactiveScheduler } from './scheduler.js';

/**
 * System automations (§4.8, `owner:'system'` schedules, created once and kept in sync with
 * settings):
 * - Morning briefing: `settings.briefing.time` (default 08:30), on/off with `settings.briefing.enabled`
 * - Meeting prep: every 5 min (T−15 briefing cards)
 * - Weekly review: Sunday 02:00 → `memory.weekly_review` (memory registers the handler)
 * - Map rebuild: incremental every `settings.map_rebuild_every` (default 6h), full nightly at 00:30
 * - Backups: 03:30 → `system.backup`
 * - App update check: daily 04:45 → `apps.update_check` (the same row apps' ensureUpdateSchedule adopts)
 * - Card curation: hourly → `proactive.curate`
 *
 * Users may disable (not delete) system automations; settings-driven fields are re-applied when
 * the setting changes.
 */

export const PROACTIVE_JOB_TYPES = {
  briefing: 'proactive.briefing',
  meetingPrep: 'proactive.meeting_prep',
} as const;

export interface AutomationDef {
  key: string;
  name: string;
  spec(s: Settings): ScheduleSpec;
  action: ScheduleAction;
  /** When set, `enabled` follows this setting (otherwise the user's choice is kept). */
  enabled?(s: Settings): boolean;
  /** Settings whose change re-syncs this automation. */
  watches: SettingsKey[];
}

const safeDuration = (v: string, fallback: string): string => (Duration.safeParse(v).success ? v : fallback);

export const SYSTEM_AUTOMATIONS: readonly AutomationDef[] = [
  {
    key: 'briefing',
    name: 'Morning briefing',
    spec: (s) => ({ kind: 'times', run_times: [s.briefing.time] }),
    action: { type: 'job', job: PROACTIVE_JOB_TYPES.briefing },
    enabled: (s) => s.briefing.enabled,
    watches: ['briefing'],
  },
  {
    key: 'meeting_prep',
    name: 'Meeting prep',
    spec: () => ({ kind: 'interval', every: CHECK_EVERY }),
    action: { type: 'job', job: PROACTIVE_JOB_TYPES.meetingPrep },
    watches: [],
  },
  {
    key: 'weekly_review',
    name: 'Weekly review',
    spec: () => ({ kind: 'times', run_times: ['02:00'], allowed_days: ['sun'] }),
    action: { type: 'job', job: JOB_TYPES.memoryWeeklyReview },
    watches: [],
  },
  {
    key: 'map_rebuild',
    name: 'Map rebuild',
    spec: (s) => ({ kind: 'interval', every: safeDuration(s.map_rebuild_every, '6h') }),
    action: { type: 'job', job: JOB_TYPES.mapRebuild, payload: { full: false } },
    watches: ['map_rebuild_every'],
  },
  {
    key: 'map_rebuild_full',
    name: 'Map rebuild (full)',
    spec: () => ({ kind: 'times', run_times: ['00:30'] }),
    action: { type: 'job', job: JOB_TYPES.mapRebuild, payload: { full: true } },
    watches: [],
  },
  {
    key: 'backup',
    name: 'Backups',
    spec: () => ({ kind: 'times', run_times: ['03:30'] }),
    action: { type: 'job', job: JOB_TYPES.backup },
    watches: [],
  },
  {
    key: 'app_updates',
    name: 'App updates',
    spec: () => ({ kind: 'times', run_times: ['04:45'] }),
    action: { type: 'job', job: JOB_TYPES.appUpdateCheck },
    watches: [],
  },
  {
    key: 'card_curation',
    name: 'Card curation',
    spec: () => ({ kind: 'interval', every: '1h' }),
    action: { type: 'job', job: JOB_TYPES.cardCuration },
    watches: [],
  },
];

const stateKey = (key: string) => `automation:${key}`;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface Automations {
  /** Create missing system schedules and sync settings-driven fields; returns key → schedule. */
  ensure(): Map<string, Schedule>;
  /** Re-sync when settings change; returns the unsubscribe function. */
  watchSettings(): () => void;
  scheduleFor(key: string): Schedule | undefined;
}

export function createAutomations(ctx: ProactiveContext, scheduler: ProactiveScheduler): Automations {
  const { settings, log, db } = ctx;

  /** A system schedule created elsewhere for the same job and payload (e.g. apps' update check). */
  const adopt = (def: AutomationDef): Schedule | undefined => {
    if (def.action.type !== 'job') return undefined;
    const rows = db
      .prepare<{ id: string }>(
        "SELECT id FROM schedules WHERE owner = 'system' AND json_extract(action, '$.type') = 'job' AND json_extract(action, '$.job') = ? ORDER BY created_at",
      )
      .all(def.action.job);
    for (const r of rows) {
      const s = scheduler.get(r.id);
      if (s && s.action.type === 'job' && same(s.action.payload ?? null, def.action.payload ?? null)) return s;
    }
    return undefined;
  };

  const ensureOne = (def: AutomationDef, all: Settings): Schedule | undefined => {
    const spec = def.spec(all);
    const id = stateGet<string>(ctx, stateKey(def.key));
    let s = id ? scheduler.get(id) : undefined;
    if (!s) s = adopt(def);
    if (!s) {
      s = scheduler.create({
        name: def.name,
        spec,
        action: def.action,
        enabled: def.enabled ? def.enabled(all) : true,
        owner: 'system',
        app_id: null,
      });
      stateSet(ctx, stateKey(def.key), s.id);
      return s;
    }
    if (s.id !== id) stateSet(ctx, stateKey(def.key), s.id);
    const enabled = def.enabled ? def.enabled(all) : s.enabled;
    if (!same(s.spec, spec) || s.enabled !== enabled) {
      s = scheduler.update(s.id, { spec, enabled });
    }
    return s;
  };

  const api: Automations = {
    ensure() {
      const all = settings.all();
      const out = new Map<string, Schedule>();
      for (const def of SYSTEM_AUTOMATIONS) {
        try {
          const s = ensureOne(def, all);
          if (s) out.set(def.key, s);
        } catch (err) {
          log.warn('could not ensure system automation', { automation: def.key, err: String(err) });
        }
      }
      return out;
    },
    watchSettings() {
      const watched = new Set(SYSTEM_AUTOMATIONS.flatMap((d) => d.watches));
      return settings.onChange((key) => {
        if (key === 'timezone') {
          scheduler.rearmAll();
          return;
        }
        if (watched.has(key)) api.ensure();
      });
    },
    scheduleFor(key) {
      const id = stateGet<string>(ctx, stateKey(key));
      return id ? scheduler.get(id) : undefined;
    },
  };
  return api;
}
