import {
  type Adapter,
  type Dream,
  type DreamMode,
  type DreamPhase,
  type DreamRunStatus,
  type DreamStatus,
  EVAL_METRICS,
  type EvalKind,
  type EvalResult,
  type LessonCategory,
} from '@opentruffle/shared';
import { calendarDaysBetween, formatClock, safeZone, zonedParts } from '../../lib/time';
import { adapterDepths } from './palette';

/** Copy and view models for the Dream tab (§5.3 Dream). Pure, so it is unit tested directly. */

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export const STATUS_LABEL: Record<DreamRunStatus, string> = {
  scheduled: 'Scheduled',
  generating: 'Gathering lessons',
  awaiting_review: 'Waiting for your review',
  training: 'Dreaming',
  evaluating: 'Checking the dream',
  promoted: 'Kept',
  rejected: 'Not kept',
  skipped: 'Skipped',
  aborted: 'Woken early',
  failed: 'Failed',
};

/** One-line explanation of how a night ended, shown in the detail sheet. */
export const STATUS_DETAIL: Record<DreamRunStatus, string> = {
  scheduled: 'This dream starts in the next dream window.',
  generating: 'I am going through recent moments and writing lessons.',
  awaiting_review: 'The lessons are ready. Reject anything that is wrong; the rest is learned next night.',
  training: 'I am learning tonight’s lessons.',
  evaluating: 'I am checking that the new version is better and forgot nothing.',
  promoted: 'The new version passed every check and is what you talk to now.',
  rejected: 'The new version did not pass the checks, so I kept the previous one. The lessons carry over.',
  skipped: 'There was not enough to learn from yet, so I kept gathering. The lessons carry over.',
  aborted: 'I was woken before the dream finished. Nothing changed.',
  failed: 'Something went wrong while dreaming. Nothing changed.',
};

export const PHASE_LABEL: Record<DreamPhase, string> = {
  generating: 'Finding the moments that taught me something',
  linting: 'Checking each lesson is fair',
  exporting: 'Setting the lessons out',
  stopping_engines: 'Settling in to dream',
  teacher: 'Remembering how I would answer with each lesson',
  training: 'Dreaming',
  evals_likelihood: 'Making sure I have not forgotten anything',
  converting: 'Waking the new version',
  evals_generation: 'Practising instructions and tools',
  gating: 'Deciding whether to keep tonight’s dream',
  summarising: 'Writing down what I learned',
  restoring: 'Waking up',
};

/**
 * Which run status a progress phase belongs to (§4.7.1): the trainer container runs teacher →
 * likelihood evals → export; core then restarts with both adapters for the generation evals and
 * the gate. Returns null for the phases after the gate has decided (`summarising`) or after Wake
 * (`restoring`): only the server knows whether that night was promoted, rejected or aborted.
 */
export function statusForPhase(phase: DreamPhase): DreamRunStatus | null {
  switch (phase) {
    case 'generating':
    case 'linting':
    case 'exporting':
      return 'generating';
    case 'stopping_engines':
    case 'teacher':
    case 'training':
    case 'evals_likelihood':
    case 'converting':
      return 'training';
    case 'evals_generation':
    case 'gating':
      return 'evaluating';
    default:
      return null;
  }
}

/** Order of the statuses a night moves through while it runs; anything else has ended. */
const ACTIVE_ORDER: Partial<Record<DreamRunStatus, number>> = {
  scheduled: 0,
  generating: 1,
  awaiting_review: 2,
  training: 3,
  evaluating: 4,
};

/** The night has not ended yet (it may still be waiting for its window or a review). */
export const isActiveRun = (s: DreamRunStatus): boolean => ACTIVE_ORDER[s] !== undefined;

/**
 * The status a progress event moves a night to. Phases only move a running night forward
 * (generating → training → evaluating); an ended night (promoted, rejected, aborted, failed,
 * skipped) keeps the status the server gave it, since `summarising` and `restoring` still report
 * progress after the gate or a Wake.
 */
export function advanceStatus(current: DreamRunStatus, phase: DreamPhase): DreamRunStatus {
  const from = ACTIVE_ORDER[current];
  const target = statusForPhase(phase);
  if (from === undefined || target === null) return current;
  return (ACTIVE_ORDER[target] ?? 0) > from ? target : current;
}

export const CATEGORY_LABEL: Record<LessonCategory, string> = {
  intent: 'Intent',
  preference: 'Preference',
  voice: 'Voice',
  tool_use: 'Tools',
  recovery: 'Recovery',
  grounding: 'Grounding',
};

export const IN_PROGRESS: readonly DreamRunStatus[] = ['generating', 'training', 'evaluating'];
export const isInProgress = (s: DreamRunStatus | null | undefined): boolean => !!s && IN_PROGRESS.includes(s);

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** `YYYY-MM-DD` as a local date (not UTC midnight, which shifts the day west of Greenwich). */
export function nightDate(night: string): Date {
  const [y, m, d] = night.split('-').map(Number);
  return new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
}

/** "Dec 7" in the gallery. */
export function formatNightShort(night: string, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(nightDate(night));
}

/** "Sunday, December 7" (plus the year when it is not this year) in the detail sheet. */
export function formatNightLong(night: string, now: number = Date.now(), locale?: string): string {
  const d = nightDate(night);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(d);
}

export function formatWallTime(seconds: number): string {
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}K`;
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(n);
}

// ---------------------------------------------------------------------------
// Status: banners and the "now" line
// ---------------------------------------------------------------------------

export interface ModeBanner {
  tone: 'info' | 'warn';
  title: string;
  body: string;
  /** Technical reason from the smoke test, shown under the body. */
  reason: string | null;
  link: { to: string; label: string } | null;
}

/** The banner for a Dream mode other than full `weights` (§5.3: insights-only explained). */
export function modeBanner(status: Pick<DreamStatus, 'mode' | 'mode_reason'>): ModeBanner | null {
  const reason = status.mode_reason?.trim() || null;
  const m: DreamMode = status.mode;
  switch (m) {
    case 'insights_only':
      return {
        tone: 'warn',
        title: 'Dreaming in insights-only mode',
        body: 'The training check on this box did not pass, so dreams can’t update my weights. I still learn every day through insights and memories, and I keep writing lessons so nothing is lost once training works.',
        reason,
        link: { to: '/settings/system', label: 'System settings' },
      };
    case 'disabled_profile':
      return {
        tone: 'info',
        title: 'Weight updates require the standard profile',
        body: 'The Max engine can’t load dream adapters, so my dreams are inactive and no new ones run. Switch back to Standard, Lean, or Turbo to dream again; every dream and lesson stays saved until then.',
        reason,
        link: { to: '/settings/models', label: 'Engine profile' },
      };
    case 'disabled':
      return {
        tone: 'info',
        title: 'Dreaming is off',
        body: 'I still learn through insights and memories, but I won’t consolidate them into my weights at night.',
        reason,
        link: { to: '/settings/dream', label: 'Turn on dreaming' },
      };
    default:
      return null;
  }
}

/** Whether "Dream now" makes sense: Dream can run in this mode and nothing is in flight. */
export function canRunNow(status: DreamStatus): boolean {
  if (status.mode === 'disabled' || status.mode === 'disabled_profile') return false;
  const s = status.current?.status;
  return !isInProgress(s) && s !== 'awaiting_review';
}

/** "Dreaming — back by 05:40" while the core model is offline (§4.7.1), in the box's zone. */
export function backByLine(status: Pick<DreamStatus, 'back_by'>, locale?: string, timeZone?: string): string | null {
  return status.back_by ? `Dreaming — back by ${formatClock(status.back_by, locale, timeZone)}` : null;
}

/**
 * "Next dream tonight at 1:00 AM". A window that opens in the small hours of the next calendar
 * day is still "tonight" from the evening before. `timeZone` is the box's zone
 * (Settings.timezone): the dream window is box-local, so the clock and the day words are too.
 *
 * While a window is open the server reports the start of that window, which is in the past: the
 * line then says the window is open, instead of naming a "next" time that has already gone by.
 */
export function nextWindowLine(
  next: number | null,
  now: number = Date.now(),
  locale?: string,
  timeZone?: string,
): string | null {
  if (next === null) return null;
  const zone = safeZone(timeZone);
  const clock = formatClock(next, locale, zone);
  if (next <= now) return `Dream window open since ${clock}`;
  const days = calendarDaysBetween(now, next, zone);
  const hour = zonedParts(next, zone).hour;
  if (days <= 0) return `Next dream ${hour >= 18 ? 'tonight' : 'today'} at ${clock}`;
  if (days === 1) return `Next dream ${hour < 6 ? 'tonight' : 'tomorrow'} at ${clock}`;
  const day = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: zone }).format(next);
  return `Next dream ${day} at ${clock}`;
}

// ---------------------------------------------------------------------------
// Gallery
// ---------------------------------------------------------------------------

export interface GalleryItem {
  dream: Dream;
  adapter: Adapter | null;
  /** Palette to paint; null paints a hollow (uncoloured) orb. */
  palette: string[] | null;
  /** Depth of the dream's adapter in the version tree (0 = none). */
  depth: number;
  /** The adapter this dream produced is the one serving now. */
  active: boolean;
  /** The dream produced a kept adapter (promoted, or later rolled back to). */
  kept: boolean;
}

/**
 * Orbs in chronological order (oldest first, so the newest sits at the end of the scroll and
 * colour visibly accumulates left to right). A night without its own palette borrows its
 * adapter's; nights that kept nothing render hollow.
 */
export function galleryItems(
  dreams: readonly Dream[],
  adapters: readonly Adapter[],
  activeAdapterId: string | null,
): GalleryItem[] {
  const byId = new Map(adapters.map((a) => [a.id, a]));
  const depths = adapterDepths(adapters);
  const serving = activeAdapterId ? (byId.get(activeAdapterId) ?? null) : null;
  return [...dreams]
    .sort((a, b) => (a.night === b.night ? (a.started_at ?? 0) - (b.started_at ?? 0) : a.night < b.night ? -1 : 1))
    .map((dream) => {
      const adapter = dream.adapter_id ? (byId.get(dream.adapter_id) ?? null) : null;
      const kept = !!adapter && KEPT_ADAPTER.includes(adapter.status);
      // A night still forming grows out of the version serving now: it shows that orb's colours.
      // Training already points `adapter_id` at its `candidate`, which has no palette of its own yet.
      const forming = !kept && (isInProgress(dream.status) || dream.status === 'awaiting_review');
      const source = kept ? adapter : forming ? serving : null;
      const palette = kept ? (dream.palette ?? adapter?.palette ?? null) : (source?.palette ?? null);
      return {
        dream,
        adapter,
        palette: palette && palette.length > 0 ? palette : null,
        depth: source ? (depths.get(source.id) ?? 1) : 0,
        active: !!adapter && adapter.id === activeAdapterId,
        kept,
      };
    });
}

/** Adapters that passed the gate at some point (the tree you can roll back within). */
const KEPT_ADAPTER: readonly Adapter['status'][] = ['active', 'previous', 'retired'];

/** "Roll back to this" is offered for a kept adapter that is not already serving (§1.4 L19). */
export function canRollBackTo(adapter: Adapter | null, activeAdapterId: string | null): boolean {
  return !!adapter && adapter.id !== activeAdapterId && KEPT_ADAPTER.includes(adapter.status);
}

/**
 * Whether the selected adapter actually serves in this mode. The Turbo and Max profiles run
 * Gufo, which cannot load LoRA adapters (§2, §4.1), so the selection only applies again under
 * Standard.
 */
export const adaptersServe = (mode: DreamMode): boolean => mode !== 'disabled_profile';

/** Badge for the selected version: "Active", or "Selected" while the profile serves the bare model. */
export const selectedLabel = (mode: DreamMode): string => (adaptersServe(mode) ? 'Active' : 'Selected');

/** Explains what selecting the version means right now (detail sheet). */
export function selectedNote(mode: DreamMode): string {
  return adaptersServe(mode)
    ? 'This is the version you are talking to now.'
    : 'This version is selected, but the Turbo and Max engines can’t load it. It applies again when you switch back to the Standard profile.';
}

/** Appended to the roll back / reset confirmation and toast while the selection would not serve. */
export const DEFERRED_SWITCH = 'It takes effect when you switch back to the Standard profile.';

// ---------------------------------------------------------------------------
// Eval deltas (§4.7.5)
// ---------------------------------------------------------------------------

const METRIC_LABEL: Record<string, string> = {
  fineweb_edu_ppl: 'FineWeb-Edu',
  wikitext_ppl: 'Wikitext',
  mmlu_pro: 'MMLU-Pro',
  arc_challenge: 'ARC-Challenge',
  hellaswag: 'HellaSwag',
  gsm8k_gold_ll: 'GSM8K',
  math500_gold_ll: 'MATH-500',
  mbpp_ppl: 'MBPP',
  humaneval_ppl: 'HumanEval',
  hermes_fc_traj_ppl: 'Function-call traces',
  bfcl_traj_ppl: 'BFCL tool traces',
  multiturn_chat_ppl: 'Your conversations',
  flores_ppl: 'Multilingual',
  needle_16k_ll: 'Long context (16K)',
  refusal_pref_ll: 'Safety preferences',
  ifeval: 'Instruction following',
  hermes_fc: 'Function calling',
  gold_ppl: 'Your preferred answers',
  preference_margin: 'Preference margin',
  authorship_margin: 'Sounds like you',
};

export function metricLabel(metric: string): string {
  return METRIC_LABEL[metric] ?? metric.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

export const KIND_LABEL: Record<EvalKind, string> = {
  personalization: 'Personalization',
  generation: 'Instructions and tools',
  likelihood: 'General knowledge',
};

const KIND_ORDER: readonly EvalKind[] = ['personalization', 'generation', 'likelihood'];

/** Spec order inside a kind, then alphabetical for metrics the spec does not list. */
function metricRank(r: EvalResult): number {
  const list = EVAL_METRICS[r.kind] as readonly string[];
  const i = list.indexOf(r.metric);
  return i < 0 ? list.length : i;
}

/** Bars are scaled in standard errors and capped here, so one huge delta does not flatten the rest. */
export const MAX_SE_UNITS = 4;

export interface EvalBar {
  metric: string;
  label: string;
  kind: EvalKind;
  /** Signed change where positive is better, in standard errors, clamped to ±MAX_SE_UNITS. */
  score: number;
  /** -1..1 bar length (score / MAX_SE_UNITS). */
  fraction: number;
  tone: 'better' | 'worse' | 'flat';
  /** "+1.2%", "-0.8 pt", "+0.031 nats/token". */
  deltaText: string;
  /** Plain-language direction for screen readers. */
  description: string;
}

/** Points for accuracy-type scores, which may arrive as fractions (0.62) or percentages (62). */
function asPoints(r: EvalResult, delta: number): number {
  const fractional = Math.abs(r.candidate) <= 1 && Math.abs(r.best) <= 1;
  return fractional ? delta * 100 : delta;
}

const signed = (n: number, digits: number) => {
  const s = n.toFixed(digits);
  return n > 0 ? `+${s}` : Number(s) === 0 ? s.replace(/^-/, '') : s;
};

export function formatDelta(r: EvalResult): string {
  switch (r.measure) {
    case 'ppl': {
      const rel = r.best !== 0 ? (r.delta / Math.abs(r.best)) * 100 : 0;
      return `${signed(rel, 1)}%`;
    }
    case 'accuracy':
    case 'generation':
      return `${signed(asPoints(r, r.delta), 1)} pt`;
    case 'margin':
      return `${signed(r.delta, 3)} nats/token`;
    default:
      return `${signed(r.delta, 3)} nats`;
  }
}

export function evalBar(r: EvalResult): EvalBar {
  const better = r.higher_is_better ? r.delta : -r.delta;
  const raw = r.se > 0 ? better / r.se : better === 0 ? 0 : Math.sign(better) * MAX_SE_UNITS;
  const score = Math.max(-MAX_SE_UNITS, Math.min(MAX_SE_UNITS, raw));
  const tone: EvalBar['tone'] = r.regressed ? 'worse' : r.improved ? 'better' : 'flat';
  const label = metricLabel(r.metric);
  const direction = tone === 'better' ? 'improved' : tone === 'worse' ? 'regressed' : 'no meaningful change';
  return {
    metric: r.metric,
    label,
    kind: r.kind,
    score,
    fraction: score / MAX_SE_UNITS,
    tone,
    deltaText: formatDelta(r),
    description: `${label}: ${direction} (${formatDelta(r)})`,
  };
}

export interface EvalGroup {
  kind: EvalKind;
  label: string;
  bars: EvalBar[];
}

/** Results grouped as the gate reads them: personalization first, then the guard rails. */
export function evalGroups(results: readonly EvalResult[]): EvalGroup[] {
  return KIND_ORDER.map((kind) => ({
    kind,
    label: KIND_LABEL[kind],
    bars: results
      .filter((r) => r.kind === kind)
      .sort((a, b) => metricRank(a) - metricRank(b) || a.metric.localeCompare(b.metric))
      .map(evalBar),
  })).filter((g) => g.bars.length > 0);
}
