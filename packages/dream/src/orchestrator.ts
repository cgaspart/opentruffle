import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ActivitySource,
  type Adapter,
  type AdapterMetrics,
  DREAM,
  type DreamMode,
  type DreamPhase,
  type DreamRunStatus,
  type DreamStatus,
  EVAL_METRICS,
  type EvalResult,
  type GateDecision,
  type LessonCategory,
  type Palette,
  type TrainerLine,
} from '@opentruffle/shared';
import {
  type AdapterRegistry,
  adapterBindingMatches,
  adapterDir,
  adapterGguf,
  createAdapterRegistry,
  DreamConflictError,
  scalesFor,
} from './adapters.js';
import {
  chatUnitForProfile,
  type DreamContext,
  ENGINES_STOPPED_KEY,
  GIB,
  isDesktopInstall,
  type StoppedEnginesMarker,
  type TrainerRunner,
  UNMANAGED_ENGINES,
  WEIGHT_PROFILES,
} from './context.js';
import { generateLessons } from './datagen.js';
import { type DoctorRunner, runDoctor } from './doctor.js';
import { loadGenerationSuite, runGenerationEvals } from './evalgen.js';
import { baseModelReason, type EvalPackStatus, evalPackReason } from './evalpack.js';
import { exportExtras, exportLessons, writeDataset } from './export.js';
import { decide, expectedMetrics } from './gate.js';
import { createIdleTracker, dreamWindow, type IdleTracker, localDate } from './idle.js';
import { derivePalette } from './palette.js';
import { type EnginesToRestore, restoreEngines, startDesktopEngines, stopEngines } from './restore-engines.js';
import { type DreamRecord, type LessonRecord, publicDream } from './store.js';
import { lowDiskSummary, rejectedSummary, skippedSummary, unjudgeableSummary, writeSummary } from './summary.js';
import { buildTrainerConfig, parseTrainerLine, readTrainerOutputs, writeTrainerConfig } from './trainer-client.js';
import { errorMessage, HOUR, MINUTE } from './util.js';

/**
 * The Dream state machine (§4.7.1), one row of `dreams` per night:
 *
 *   scheduled ─(in window, idle ≥ 45 min, enabled)─► generating
 *   generating: datagen → lint → export (core online, slot 3)
 *     ├─ lessons < 40 or scored tokens < 50K → skipped ("still gathering"; lessons carry over)
 *     └─ review_before and fresh lessons → awaiting_review (trained the next night)
 *   training: stop ot-llm-core + ot-llm-embed, run the trainer container (teacher → train → evals → GGUF)
 *   evaluating: restart core with best + candidate, generation evals, gate
 *   promoted | rejected: restart core with the final set, summary, push
 *   Wake (or shutdown) during the night → stop the trainer, restart core, aborted
 *
 * In insights-only mode (smoke test failed) the night still generates and lints lessons (gallery,
 * review) but never trains. Under the turbo/max profiles (no llama.cpp core, no LoRA serving) Dream
 * does not run at all (§4.7.1 "profile=standard", §0 O8).
 *
 * A night, the smoke test and adapter changes (rollback, reset) all restart the core engine; they
 * are mutually exclusive (the second one gets a DreamConflictError).
 */

export class WakeSignal extends Error {
  override name = 'WakeSignal';
  constructor(readonly why: 'wake' | 'shutdown') {
    super(why === 'wake' ? 'woken by the user' : 'stopped by a shutdown');
  }
}

export interface Orchestrator {
  readonly idle: IdleTracker;
  readonly registry: AdapterRegistry;
  start(): void;
  stop(): Promise<void>;
  /** Check the window, idle and settings; starts tonight's dream when due. */
  tick(): Promise<void>;
  /** Start a dream now, ignoring the window and idle checks. Resolves once it has started. */
  runNow(): Promise<void>;
  /** Abort the dream in flight; resolves when the core engine is back. */
  wake(): Promise<void>;
  activate(adapterId: string | null): Promise<void>;
  noteActivity(source: ActivitySource, at?: number): void;
  status(): DreamStatus;
  mode(): { mode: DreamMode; reason: string | null };
  /** True while a night (any phase) or a maintenance operation (smoke test, adapter change) runs. */
  busy(): boolean;
  /** Why the engines are busy (null when free). */
  busyReason(): string | null;
  /**
   * Run a maintenance operation that restarts the core engine (smoke test, rollback, reset) with
   * nights and other maintenance held off. Throws DreamConflictError, before running `fn`, when a
   * night or another operation is in progress. The lock is taken synchronously.
   */
  exclusive<T>(what: string, fn: () => Promise<T>): Promise<T>;
  /** Resolves when no night is running (tests, shutdown). */
  whenIdle(): Promise<void>;
}

interface Flight {
  dreamId: string;
  night: string;
  trigger: 'scheduled' | 'manual';
  verifying: boolean;
  abort: AbortController;
  done: Promise<void>;
  phase: DreamPhase | null;
  pct: number | null;
  backBy: number | null;
}

/** Training gets this long past its deadline before the orchestrator stops the trainer itself. */
const TRAINER_GRACE_MS = 10 * MINUTE;

export class TrainerTimeoutError extends Error {
  override name = 'TrainerTimeoutError';
}
const RESTART_ESTIMATE_MS = 5 * MINUTE;
const RESUME_KEY = (night: string) => `resume.${night}`;
const PERSONAL_KEY = (dreamId: string) => `personalization.${dreamId}`;

export function createOrchestrator(
  ctx: DreamContext,
  trainer: TrainerRunner,
  verifySkips?: DoctorRunner,
): Orchestrator {
  const { store, log } = ctx;
  const idle = createIdleTracker(ctx.clock);
  const registry = createAdapterRegistry(ctx);
  let flight: Flight | null = null;
  let maintenance: string | null = null;
  let timerCancel: (() => void) | null = null;
  let stopped = false;
  /** Last seen `state:since` of the core engine (a change means it (re)started). */
  let coreSeen: string | null = null;
  let retryRecoveryAt = 0;
  let recoveryBackoff = MINUTE;

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  const now = () => ctx.clock.now();
  const tz = () => ctx.settings.get('timezone') || 'UTC';

  function mode(): { mode: DreamMode; reason: string | null } {
    const s = ctx.settings.get('dream');
    if (!s.enabled) return { mode: 'disabled', reason: 'Dream is turned off in Settings.' };
    const profile = ctx.profile();
    if (!WEIGHT_PROFILES.has(profile)) {
      return {
        mode: 'disabled_profile',
        reason: `Weight updates require the standard, lean, or turbo profile (current: ${profile}).`,
      };
    }
    if (s.mode === 'insights_only') {
      return { mode: 'insights_only', reason: s.mode_reason ?? 'The Dream smoke test failed on this box.' };
    }
    const problem = trainerProblem();
    if (problem) return { mode: 'insights_only', reason: problem };
    return { mode: 'weights', reason: null };
  }

  /**
   * Why the real trainer cannot run on this box, or null.
   *
   * The trainer refuses to train without the likelihood eval pack (§4.7.5): a night that started
   * anyway would stop the engines and fail hours later. A missing or damaged pack is insights-only
   * mode with the reason (L12), until the installer puts the pack back.
   */
  function trainerProblem(): string | null {
    if (!ctx.evalPack && !ctx.baseModelCheck) return null;
    // Training needs the GPU memory the engines hold, so a night that cannot stop them must not start.
    if (ctx.config.engines.supervisor === 'none') return UNMANAGED_ENGINES;
    const desktop = isDesktopInstall(ctx.config);
    if (ctx.evalPack) {
      let st: EvalPackStatus;
      try {
        st = ctx.evalPack();
      } catch (e) {
        return `The Dream eval pack could not be checked: ${errorMessage(e)}`;
      }
      if (!st.ok) return evalPackReason(st, { desktop });
    }
    if (ctx.baseModelCheck) {
      try {
        const bm = ctx.baseModelCheck();
        if (!bm.ok) return baseModelReason(bm, { desktop, profile: ctx.profile() });
      } catch (e) {
        return `The Dream training checkpoint could not be checked: ${errorMessage(e)}`;
      }
    }
    return null;
  }

  /** Whether tonight can update weights (run-now works even with the nightly schedule off). */
  function trainingMode(): { mode: DreamMode; reason: string | null } {
    const m = mode();
    if (m.mode !== 'disabled') return m;
    const s = ctx.settings.get('dream');
    if (!WEIGHT_PROFILES.has(ctx.profile()))
      return { mode: 'disabled_profile', reason: 'Weight updates require the standard, lean, or turbo profile.' };
    if (s.mode === 'insights_only') return { mode: 'insights_only', reason: s.mode_reason };
    const problem = trainerProblem();
    if (problem) return { mode: 'insights_only', reason: problem };
    return { mode: 'weights', reason: null };
  }

  function progress(phase: DreamPhase, pct: number, line?: string, persist = true): void {
    if (!flight) return;
    flight.phase = phase;
    flight.pct = Math.max(0, Math.min(100, Math.round(pct)));
    ctx.bus.emit(
      'dream.progress',
      { dream_id: flight.dreamId, phase, pct: flight.pct, ...(line ? { line } : {}) },
      { persist },
    );
  }

  function setStatus(d: DreamRecord, status: DreamRunStatus, patch: Parameters<typeof store.updateDream>[1] = {}) {
    return store.updateDream(d.id, { status, ...patch });
  }

  function purgeTrainingArtifacts(night: string): void {
    const nightDir = join(ctx.paths.dream, night);
    // `checkpoint` holds the partly trained weights and optimizer state of an interrupted run (the
    // trainer only clears it when it finishes); the `.tmp` file is a teacher cache cut off mid-write.
    for (const file of ['dataset.jsonl', 'teacher_topk.safetensors', 'teacher_topk.safetensors.tmp', 'checkpoint']) {
      try {
        rmSync(join(nightDir, file), { recursive: true, force: true });
      } catch (e) {
        log.warn('dream: could not purge training artifact', { night, file, err: errorMessage(e) });
      }
    }
  }

  function finish(
    d: DreamRecord,
    status: DreamRunStatus,
    patch: Parameters<typeof store.updateDream>[1] = {},
  ): DreamRecord {
    const row = store.updateDream(d.id, { status, ended_at: now(), ...patch });
    if (status === 'promoted' || status === 'rejected' || status === 'failed' || status === 'skipped') {
      purgeTrainingArtifacts(row.night);
    }
    ctx.bus.emit('dream.finished', {
      dream_id: row.id,
      status,
      adapter_id: status === 'promoted' ? row.adapter_id : null,
      summary: row.summary,
    });
    log.info('dream: night finished', {
      night: row.night,
      status,
      lessons: row.lessons_count,
      scored_tokens: row.scored_tokens,
      error: row.error ?? undefined,
    });
    return row;
  }

  /** Lessons consumed by nights that never finished training become pending again. */
  function releaseStale(exceptId: string): void {
    for (const d of store.dreams(400)) {
      if (d.id === exceptId) continue;
      if (d.status === 'aborted' || d.status === 'failed' || d.status === 'skipped') {
        const n = store.releaseTrained(d.id);
        if (n) log.info('dream: lessons released from an unfinished night', { night: d.night, lessons: n });
        if (d.adapter_id) {
          const a = store.adapter(d.adapter_id);
          if (a?.status === 'candidate') store.updateAdapter(a.id, { status: 'rejected' });
        }
        purgeTrainingArtifacts(d.night);
      }
    }
  }

  function canResume(row: DreamRecord | undefined): boolean {
    if (row?.status !== 'aborted' || !row.adapter_id) return false;
    if (store.adapter(row.adapter_id)?.status !== 'candidate') return false;
    if (
      !existsSync(join(ctx.paths.dream, row.night, 'dataset.jsonl')) ||
      !existsSync(join(ctx.paths.dream, row.night, 'config.json'))
    ) {
      return false;
    }
    // If the user rejected any assigned lesson while awake, do not reuse the stale dataset/checkpoint.
    const trained = store.trainedLessons(row.id);
    if (trained.some((l) => l.rejected)) return false;
    return true;
  }

  /** Find an aborted night that can resume in the current window (including an older night under review_before). */
  function findResumableAborted(night: string): DreamRecord | null {
    const direct = store.dreamByNight(night);
    if (canResume(direct)) return direct as DreamRecord;
    if (direct?.status === 'awaiting_review') {
      const older = store.dreams(50).find((d) => d.night < night && d.status === 'aborted' && canResume(d));
      if (older) return older;
    }
    return null;
  }

  function genEvalModelKey(adapterId: string | null): string {
    const manifestPath = join(ctx.paths.dataDir, 'models', 'manifest.json');
    let manifestHash = 'none';
    if (existsSync(manifestPath)) {
      try {
        manifestHash = createHash('sha256').update(readFileSync(manifestPath)).digest('hex').slice(0, 16);
      } catch {
        manifestHash = 'unreadable';
      }
    }
    if (!adapterId) return `${ctx.baseModel}|manifest=${manifestHash}|adapter=base`;
    const gguf = adapterGguf(ctx, adapterId);
    let sig = 'missing';
    try {
      const st = statSync(gguf);
      sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
    } catch {
      sig = 'missing';
    }
    return `${ctx.baseModel}|manifest=${manifestHash}|adapter=${adapterId}:${sig}`;
  }

  function lastPalette(): Palette | null {
    const active = registry.active();
    if (active?.palette) return active.palette;
    for (const d of store.dreams(30)) if (d.palette) return d.palette;
    return null;
  }

  function isConsolidationNight(night: string): boolean {
    if (!registry.active()) return false;
    const month = night.slice(0, 7);
    return !store.trainedDreams(62).some((d) => d.night.startsWith(month));
  }

  function consolidationCap(): number {
    const recent = store.trainedDreams(7).filter((d) => !d.consolidation && d.lessons_count > 0);
    const avg = recent.length ? recent.reduce((s, d) => s + d.lessons_count, 0) / recent.length : ctx.tuning.minLessons;
    return Math.max(ctx.tuning.minLessons, Math.round(3 * avg));
  }

  // -------------------------------------------------------------------------
  // the night
  // -------------------------------------------------------------------------

  function beginNight(night: string, windowEnd: number | null, trigger: 'scheduled' | 'manual'): Flight {
    const at = now();
    const duration = ctx.settings.get('dream').duration;
    let row = store.dreamByNight(night);
    const resumable = canResume(row);
    if (row?.status === 'aborted' && !resumable) {
      // Stale aborted night (e.g. a lesson was rejected while awake): release lessons and purge stale artifacts.
      store.releaseTrained(row.id);
      if (row.adapter_id && store.adapter(row.adapter_id)?.status === 'candidate') {
        store.updateAdapter(row.adapter_id, { status: 'rejected' });
      }
      purgeTrainingArtifacts(night);
    }
    if (!row) {
      row = store.insertDream({ id: ctx.newId(), night, status: 'generating', duration, at });
    } else {
      row = store.updateDream(row.id, {
        status: 'generating',
        started_at: at,
        ended_at: null,
        error: null,
        duration_setting: duration,
        ...(resumable ? {} : { adapter_id: null, summary: null, evals: null }),
      });
    }
    const abort = new AbortController();
    const f: Flight = {
      dreamId: row.id,
      night,
      trigger,
      verifying: false,
      abort,
      done: Promise.resolve(),
      phase: 'generating',
      pct: 0,
      backBy: null,
    };
    flight = f;
    // A manual start can also be inside the window. Record the trigger explicitly for overnight verification.
    log.info('dream: night started', { night, trigger, resume: resumable, window_end: windowEnd });
    const startRow = row;
    f.done = runNight(f, startRow, {
      windowEnd,
      resume: resumable,
      budgetEnd: at + DREAM.durationHours[duration] * HOUR,
    })
      .catch((e: unknown) => log.error('dream: night crashed', { err: errorMessage(e) }))
      .finally(() => {
        if (flight === f) flight = null;
      });
    return f;
  }

  /** Optional hardware acceptance in the same exclusive flight, only after real training is ruled out. */
  async function verifySkippedNight(f: Flight, hardEnd: number) {
    const started = now();
    const limit = 45 * MINUTE;
    if (
      !verifySkips ||
      f.trigger !== 'scheduled' ||
      f.abort.signal.aborted ||
      hardEnd - started < limit + 10 * MINUTE ||
      !idle.isIdle(started) ||
      ctx.settings.get('dream').review_before ||
      mode().mode !== 'weights' ||
      store.getState('verification.last_night', '') === f.night
    )
      return;
    // A restart during verification must not launch it a second time.
    store.setState('verification.last_night', f.night, started);
    f.verifying = true;
    f.backBy = started + limit;
    const timeout = new AbortController();
    const cancel = ctx.clock.setTimeout(() => timeout.abort(new Error('verification deadline reached')), limit);
    const signal = AbortSignal.any([timeout.signal, f.abort.signal]);
    const fields = { night: f.night, trigger: f.trigger, synthetic: true };
    log.info('dream: scheduled smoke test started', fields);
    let ok = false;
    try {
      progress('stopping_engines', 0, 'Checking the trainer with synthetic data');
      const result = await runDoctor(ctx, registry, verifySkips, {
        signal,
        steps: 5,
        maxSeqLen: 8192,
        applyMode: false,
        onLine(raw) {
          const line = parseTrainerLine(raw);
          if (line?.type === 'progress') progress(line.phase, line.pct, 'Synthetic hardware check', false);
        },
      });
      ok = result.ok && !signal.aborted;
    } catch (e) {
      log.error('dream: scheduled smoke test failed', { err: errorMessage(e) });
    } finally {
      cancel();
      f.verifying = false;
      f.backBy = null;
      log.info('dream: scheduled smoke test finished', {
        ...fields,
        ok,
        interrupted: signal.aborted,
        elapsed_ms: now() - started,
      });
    }
  }

  async function runNight(
    f: Flight,
    row: DreamRecord,
    o: { windowEnd: number | null; resume: boolean; budgetEnd: number },
  ): Promise<void> {
    const signal = f.abort.signal;
    let trainRow: DreamRecord = row;
    let candidate: Adapter | null = null;
    let stoppedEngines: EnginesToRestore | null = null;
    try {
      const hardEnd = Math.min(o.budgetEnd, o.windowEnd ?? Number.POSITIVE_INFINITY);
      const m = trainingMode();
      const review = ctx.settings.get('dream').review_before;
      let fresh: LessonRecord[] = [];
      if (!o.resume) {
        progress('generating', 1, 'Looking back over the day');
        const gen = await generateLessons(ctx, row, {
          signal,
          until: now(),
          progress: (pct, line) => progress(pct < 60 ? 'generating' : 'linting', pct * 0.5, line, false),
        });
        fresh = gen.lessons.filter((l) => l.lint?.ok !== false);
        row = store.updateDream(row.id, { lessons_count: fresh.length });
      }

      // Which night trains tonight: with review on, tonight's fresh lessons wait for the user and
      // the oldest night awaiting review trains instead (with the lessons the user kept).
      const awaiting = store
        .openDreams()
        .filter((d) => d.status === 'awaiting_review' && d.id !== row.id && d.night < row.night);
      if (!o.resume && review && fresh.length > 0) {
        row = setStatus(row, 'awaiting_review');
        const older = awaiting[0];
        if (!older) {
          progress('generating', 100, `${fresh.length} lessons are waiting for your review`);
          return;
        }
        trainRow = setStatus(older, 'generating', { started_at: now(), ended_at: null, error: null });
        f.dreamId = trainRow.id;
        for (const d of awaiting.slice(1)) finish(d, 'skipped', { error: `merged into the night of ${older.night}` });
      } else {
        for (const d of awaiting) finish(d, 'skipped', { error: `merged into the night of ${row.night}` });
      }
      releaseStale(trainRow.id);

      if (m.mode !== 'weights') {
        const tonight = fresh.length ? fresh : store.lessonsOfDream(trainRow.id).filter((l) => l.lint?.ok !== false);
        const summary = tonight.length ? await writeSummary(ctx, tonight, 'insights_only', signal) : null;
        finish(trainRow, 'skipped', {
          summary,
          lessons_count: tonight.length,
          palette: tonight.length
            ? derivePalette(
                tonight.map((l) => l.category),
                lastPalette(),
                trainRow.night,
              )
            : null,
          error: m.reason,
        });
        return;
      }

      // ---- export -------------------------------------------------------------------------
      const nightDir = join(ctx.paths.dream, trainRow.night);
      const configPath = join(nightDir, 'config.json');
      const consolidation = o.resume ? trainRow.consolidation : isConsolidationNight(trainRow.night);
      let personalMetrics: string[];
      let trained: LessonRecord[];
      if (o.resume) {
        candidate = trainRow.adapter_id ? (store.adapter(trainRow.adapter_id) ?? null) : null;
        if (!candidate) throw new Error('nothing to resume: the candidate adapter is gone');
        trained = store.trainedLessons(trainRow.id);
        personalMetrics = store.getState<string[]>(PERSONAL_KEY(trainRow.id), []);
      } else {
        progress('exporting', 50, 'Gathering what matters most to you');
        const pool = consolidation
          ? store.consolidationLessons(consolidationCap())
          : store.pendingLessons(review && trainRow.id !== row.id ? { excludeDreamId: row.id } : {});
        const lx = await exportLessons(ctx, pool, {
          signal,
          progress: (p) => progress('exporting', 50 + p * 0.2, undefined, false),
        });
        const needed = ctx.tuning.minLessons;
        if (lx.exported.length < needed || lx.scoredTokens < ctx.tuning.minScoredTokens) {
          await verifySkippedNight(f, hardEnd);
          finish(trainRow, 'skipped', {
            summary: skippedSummary(lx.exported.length, needed, lx.scoredTokens, ctx.tuning.minScoredTokens),
            lessons_count: lx.exported.length,
            scored_tokens: lx.scoredTokens,
            error: `still gathering: ${lx.exported.length}/${needed} lessons, ${lx.scoredTokens}/${ctx.tuning.minScoredTokens} scored tokens`,
          });
          return;
        }
        const extras = await exportExtras(ctx, lx.exported, {
          night: trainRow.night,
          until: now(),
          lessonRecords: lx.records.length,
          signal,
        });
        // The gate promotes only on a personalization metric judged on enough held-out items:
        // without them the night cannot promote, so the lessons wait for a night that can.
        const judgeable = extras.personalizationMetrics.filter(
          (k) => (extras.personalizationItems[k] ?? 0) >= ctx.tuning.minJudgeItems,
        );
        if (judgeable.length === 0) {
          await verifySkippedNight(f, hardEnd);
          const have = Object.entries(extras.personalizationItems)
            .map(([k, n]) => `${k} ${n}`)
            .join(', ');
          finish(trainRow, 'skipped', {
            summary: unjudgeableSummary(lx.exported.length),
            lessons_count: lx.exported.length,
            scored_tokens: lx.scoredTokens,
            error: `still gathering: no held-out personalization items to judge a candidate (need ${ctx.tuning.minJudgeItems}${have ? `; have ${have}` : ''})`,
          });
          return;
        }
        // The profile may have changed while the lessons were written.
        const late = trainingMode();
        if (late.mode !== 'weights') {
          finish(trainRow, 'skipped', {
            lessons_count: lx.exported.length,
            scored_tokens: lx.scoredTokens,
            error: late.reason,
          });
          return;
        }
        const deadline = hardEnd - ctx.tuning.postTrainerReserveMs;
        if (deadline - now() < ctx.tuning.minTrainingMs) {
          finish(trainRow, 'skipped', {
            lessons_count: lx.exported.length,
            scored_tokens: lx.scoredTokens,
            error: 'not enough time left in the dream window to train',
          });
          return;
        }
        const freeBytes = ctx.tuning.minFreeDiskBytes > 0 ? ctx.freeDiskBytes(ctx.paths.dataDir) : null;
        if (freeBytes !== null && freeBytes < ctx.tuning.minFreeDiskBytes) {
          const freeGiB = freeBytes / GIB;
          const needGiB = ctx.tuning.minFreeDiskBytes / GIB;
          log.warn('dream: skipping night due to low disk space', { freeGiB, needGiB, dir: ctx.paths.dataDir });
          finish(trainRow, 'skipped', {
            summary: lowDiskSummary(freeGiB, needGiB),
            lessons_count: lx.exported.length,
            scored_tokens: lx.scoredTokens,
            error: `not enough free disk space for Dream (${freeGiB.toFixed(1)} GiB free, need at least ${needGiB.toFixed(1)} GiB)`,
          });
          return;
        }
        writeDataset(join(nightDir, 'dataset.jsonl'), [...lx.records, ...extras.personalization, ...extras.anchors]);
        const active = registry.active();
        candidate = registry.createCandidate({ id: ctx.newId(), dreamId: trainRow.id, parentId: active?.id ?? null });
        trained = lx.exported;
        personalMetrics = extras.personalizationMetrics;
        store.assignTrained(
          trained.map((l) => l.id),
          trainRow.id,
        );
        store.setState(PERSONAL_KEY(trainRow.id), personalMetrics, now());
        trainRow = store.updateDream(trainRow.id, {
          adapter_id: candidate.id,
          lessons_count: trained.length,
          scored_tokens: lx.scoredTokens,
          consolidation,
          log_path: join(nightDir, 'train.log'),
        });
      }
      const deadline = hardEnd - ctx.tuning.postTrainerReserveMs;
      if (deadline - now() < ctx.tuning.minTrainingMs) {
        if (o.resume) {
          // Keep the resumed night aborted with its checkpoint/candidate intact rather than failing it.
          finish(trainRow, 'aborted', { error: 'not enough time left in the dream window to resume training' });
          return;
        }
        finish(trainRow, 'skipped', {
          lessons_count: trained.length,
          error: 'not enough time left in the dream window to train',
        });
        return;
      }
      if (o.resume) {
        const freeBytes = ctx.tuning.minFreeDiskBytes > 0 ? ctx.freeDiskBytes(ctx.paths.dataDir) : null;
        if (freeBytes !== null && freeBytes < ctx.tuning.minFreeDiskBytes) {
          const freeGiB = freeBytes / GIB;
          const needGiB = ctx.tuning.minFreeDiskBytes / GIB;
          log.warn('dream: postponing resumed night due to low disk space', {
            freeGiB,
            needGiB,
            dir: ctx.paths.dataDir,
          });
          finish(trainRow, 'aborted', {
            summary: lowDiskSummary(freeGiB, needGiB),
            error: `not enough free disk space to resume Dream (${freeGiB.toFixed(1)} GiB free, need at least ${needGiB.toFixed(1)} GiB)`,
          });
          return;
        }
        const resumes = store.getState<number>(RESUME_KEY(trainRow.night), 0);
        store.setState(RESUME_KEY(trainRow.night), resumes + 1, now());
      }
      const cfg = buildTrainerConfig({
        night: trainRow.night,
        outputAdapterId: candidate.id,
        activeAdapterId: registry.active()?.id ?? null,
        deadline,
        consolidation,
      });
      writeTrainerConfig(nightDir, cfg);

      // ---- training ------------------------------------------------------------------------
      if (signal.aborted) throw signal.reason;
      trainRow = setStatus(trainRow, 'training');
      f.backBy = deadline + RESTART_ESTIMATE_MS;
      progress('stopping_engines', 0, 'Going to sleep');
      stoppedEngines = { core: false, embed: false, rerank: false };
      await stopEngines(ctx, 'dream', stoppedEngines);
      let fatal: string | null = null;
      // Watchdog: a trainer that hangs past its deadline (GPU hang, stuck conversion) is stopped,
      // so the engines come back and later nights can run.
      const watchdog = ctx.clock.setTimeout(
        () => {
          if (!signal.aborted) {
            log.error('dream: the trainer is past its deadline; stopping it', { night: trainRow.night });
            f.abort.abort(new TrainerTimeoutError('the trainer did not finish by its deadline and was stopped'));
          }
        },
        Math.max(0, deadline + TRAINER_GRACE_MS - now()),
      );
      let res: { code: number };
      try {
        res = await trainer.run(configPath, signal, (raw) => {
          const line = parseTrainerLine(raw);
          if (!line) return;
          relay(line);
          if (line.type === 'error' && line.fatal) fatal = line.message;
        });
      } finally {
        watchdog();
      }
      if (signal.aborted) throw signal.reason;
      if (res.code !== 0) {
        throw new Error(`the trainer failed (exit ${res.code})${fatal ? `: ${fatal}` : ''}`);
      }

      // ---- evaluating ----------------------------------------------------------------------
      const out = readTrainerOutputs(nightDir, adapterDir(ctx, candidate.id));
      const extraReasons: string[] = [...out.problems];
      const ggufOk = existsSync(adapterGguf(ctx, candidate.id));
      if (!ggufOk) extraReasons.push('the candidate has no GGUF adapter to serve');
      trainRow = setStatus(trainRow, 'evaluating', {
        ...(out.metrics?.scored_tokens !== undefined ? { scored_tokens: out.metrics.scored_tokens } : {}),
      });
      f.backBy = null;
      const active = registry.active();
      const previous = registry.previous();
      progress('converting', 0, 'Waking up to check what I learned');
      await registry.restartCore(ggufOk ? { active, previous, candidate } : { active, previous });
      await restoreEngines(ctx, registry, { ...stoppedEngines, core: false });
      stoppedEngines = null;

      let gen: EvalResult[] = [];
      if (ggufOk) {
        const served = await candidateServed(candidate.id);
        if (!served) extraReasons.push('the engine did not load the candidate adapter');
        else {
          progress('evals_generation', 0, 'Checking I can still follow instructions');
          const loaded = registry.loaded();
          let suite: ReturnType<typeof loadGenerationSuite> | null = null;
          try {
            suite = loadGenerationSuite(ctx.paths.evals, log, { requirePack: Boolean(ctx.evalPack) });
          } catch (e) {
            extraReasons.push(`generation eval pack invalid: ${errorMessage(e)}`);
          }
          if (suite) {
            const cacheDir = join(ctx.paths.adapters, '.eval-cache');
            const bestCachePath = active ? join(cacheDir, `${active.id}.gen.json`) : join(cacheDir, 'base.gen.json');
            const candidateCachePath = join(cacheDir, `${candidate.id}.gen.json`);
            gen = await runGenerationEvals({
              chat: ctx.chat,
              log,
              candidateScales: scalesFor(loaded, candidate.id),
              bestScales: scalesFor(loaded, active?.id ?? null),
              suite,
              signal,
              deadline: hardEnd - 10 * MINUTE,
              now,
              seed: cfg.seed,
              resamples: cfg.evals.bootstrap,
              onProgress: (done, total) =>
                progress('evals_generation', (100 * done) / Math.max(1, total), undefined, false),
              cache: {
                bestPath: bestCachePath,
                bestModelKey: genEvalModelKey(active?.id ?? null),
                candidatePath: candidateCachePath,
                candidateModelKey: genEvalModelKey(candidate.id),
              },
            });
          }
        }
      }

      // ---- gate ------------------------------------------------------------------------------
      progress('gating', 0, 'Deciding whether to keep it');
      const results: EvalResult[] = [...(out.evals?.likelihood ?? []), ...(out.evals?.personalization ?? []), ...gen];
      const decision: GateDecision = decide({
        results,
        expected: expectedMetrics({
          likelihood: cfg.evals.metrics ?? EVAL_METRICS.likelihood,
          generation: EVAL_METRICS.generation,
          personalization: personalMetrics,
        }),
      });
      if (extraReasons.length) {
        decision.decision = 'reject';
        decision.reasons = [...extraReasons, ...decision.reasons];
      }
      const metrics: AdapterMetrics = {
        ...(out.metrics
          ? {
              train_loss: out.metrics.train_loss,
              steps: out.metrics.steps,
              scored_tokens: out.metrics.scored_tokens,
              wall_s: out.metrics.wall_s,
              peak_mem_gb: out.metrics.peak_mem_gb,
            }
          : {}),
        consolidation,
        gate: decision,
      };
      for (const k of Object.keys(metrics) as (keyof AdapterMetrics)[]) if (metrics[k] === undefined) delete metrics[k];
      if (signal.aborted) throw signal.reason;

      if (decision.decision === 'promote') {
        const categories: LessonCategory[] = trained.map((l) => l.category);
        const parent = active?.palette ?? lastPalette();
        const palette = derivePalette(categories, parent, trainRow.night);
        registry.setMetrics(candidate.id, metrics, palette);
        progress('restoring', 50, 'Keeping what I learned');
        await registry.promote(candidate.id);
        progress('summarising', 80, 'Writing down what I learned');
        const summary = await writeSummary(ctx, trained, 'promoted');
        finish(trainRow, 'promoted', { summary, palette, evals: decision, adapter_id: candidate.id });
        await notify(`Dream finished: ${summary}`, trainRow);
      } else {
        registry.setMetrics(candidate.id, metrics, null);
        progress('restoring', 50, 'Letting this one go');
        await registry.reject(candidate.id);
        const summary = rejectedSummary(trained.length);
        finish(trainRow, 'rejected', { summary, evals: decision, error: decision.reasons[0] ?? null });
        await notify(summary, trainRow);
      }
    } catch (e) {
      const woke = e instanceof WakeSignal ? e : signal.reason instanceof WakeSignal ? signal.reason : null;
      let error = woke?.message ?? errorMessage(e);
      try {
        // During evals the core can still carry a candidate even though the engines are up.
        if (stoppedEngines || (candidate && registry.loaded().includes(candidate.id))) {
          progress('restoring', 98, 'Waking up');
          await restoreEngines(ctx, registry, stoppedEngines ?? { core: true, embed: false, rerank: false });
        }
      } catch (err) {
        const detail = errorMessage(err);
        log.error('dream: could not restore the engines', { err: detail });
        if (detail !== error) error += `. ${detail}`;
      }
      const current = store.dream(f.dreamId) ?? trainRow;
      if (woke) {
        // Lessons and the candidate stay assigned: the night resumes within the same window
        // (the trainer picks up its checkpoint); otherwise the next night releases them.
        finish(current, 'aborted', { error });
      } else {
        finish(current, 'failed', { error });
        store.releaseTrained(current.id);
        if (candidate && store.adapter(candidate.id)?.status === 'candidate') {
          store.updateAdapter(candidate.id, { status: 'rejected' });
        }
      }
    }
  }

  function relay(line: TrainerLine): void {
    if (line.type === 'progress') progress(line.phase, line.pct, line.line, false);
    else if (line.type === 'error') {
      if (!flight) return;
      ctx.bus.emit(
        'dream.progress',
        { dream_id: flight.dreamId, phase: flight.phase ?? 'training', pct: flight.pct ?? 0, line: line.message },
        { persist: line.fatal },
      );
    } else if (line.type === 'eval' && flight) {
      ctx.bus.emit(
        'dream.progress',
        {
          dream_id: flight.dreamId,
          phase: 'evals_likelihood',
          pct: flight.pct ?? 0,
          line: `${line.result.metric}: ${line.result.best.toPrecision(4)} → ${line.result.candidate.toPrecision(4)}`,
        },
        { persist: false },
      );
    }
  }

  async function candidateServed(candidateId: string): Promise<boolean> {
    try {
      const chatUnit = chatUnitForProfile(ctx.profile());
      const core = (await ctx.supervisor.status()).find((s) => s.unit === chatUnit);
      if (core?.state !== 'active') {
        log.warn('dream: core engine is not active while checking candidate adapter', {
          unit: chatUnit,
          state: core?.state ?? 'missing',
        });
        return false;
      }
      return adapterBindingMatches(core, registry.loaded(), candidateId, chatUnit);
    } catch (e) {
      log.warn('dream: could not confirm the candidate is loaded; failing closed', { err: errorMessage(e) });
      return false;
    }
  }

  async function notify(body: string, d: DreamRecord): Promise<void> {
    try {
      await ctx.notifier.notify({
        title: 'Dream finished',
        body,
        urgency: 'low',
        link: `/dream?night=${d.night}`,
        tag: `dream:${d.night}`,
      });
    } catch (e) {
      log.warn('dream: push failed', { err: errorMessage(e) });
    }
  }

  // -------------------------------------------------------------------------
  // boot recovery
  // -------------------------------------------------------------------------

  const recoveryMarker = () => store.getState<StoppedEnginesMarker | null>(ENGINES_STOPPED_KEY, null);

  async function recoverEngines(marker: StoppedEnginesMarker, boot: boolean): Promise<void> {
    try {
      const full = { core: true, embed: true, rerank: Boolean(marker.rerank || ctx.config.engines.rerank_url) };
      // A failed orphan check must leave every engine eligible for the next
      // attempt, even if the previous process had already recovered some.
      if (boot && marker.pending) store.setState(ENGINES_STOPPED_KEY, { ...marker, pending: full }, now());
      // Never reload the model alongside a possibly orphaned 96 GiB trainer.
      await trainer.stopOrphans?.();
      await restoreEngines(ctx, registry, boot ? full : (marker.pending ?? full));
      retryRecoveryAt = 0;
      recoveryBackoff = MINUTE;
    } catch (e) {
      retryRecoveryAt = now() + recoveryBackoff;
      recoveryBackoff = Math.min(15 * MINUTE, 2 * recoveryBackoff);
      log.error('dream: engine recovery failed, will retry', { err: errorMessage(e), retryAt: retryRecoveryAt });
    }
  }

  async function recover(): Promise<void> {
    let marker = recoveryMarker();
    let enginesMayBeDown = marker !== null;
    for (const d of store.openDreams()) {
      if (d.status === 'awaiting_review') continue;
      if (d.status === 'training' || d.status === 'evaluating') enginesMayBeDown = true;
      finish(d, 'aborted', { error: 'interrupted by a restart' });
    }
    if (enginesMayBeDown) {
      if (!marker) {
        marker = { by: 'dream', rerank: Boolean(ctx.config.engines.rerank_url), at: now() };
        store.setState(ENGINES_STOPPED_KEY, marker, marker.at);
      }
      await recoverEngines(marker, true);
    } else {
      await startDesktopEngines(ctx);
      await registry.reconcile().catch((e: unknown) => log.warn('dream: reconcile failed', { err: errorMessage(e) }));
    }
  }

  // -------------------------------------------------------------------------
  // public
  // -------------------------------------------------------------------------

  /** Re-apply the registry's adapter scales when the core engine (re)started outside Dream. */
  async function watchCore(): Promise<void> {
    let key: string;
    try {
      const chatUnit = chatUnitForProfile(ctx.profile());
      const core = (await ctx.supervisor.status()).find((x) => x.unit === chatUnit);
      key = core ? `${chatUnit}:${core.state}:${core.since ?? ''}` : `${chatUnit}:absent`;
    } catch {
      return;
    }
    const changed = coreSeen !== null && key !== coreSeen && key.includes(':active:');
    coreSeen = key;
    if (!changed || flight || maintenance) return;
    log.info('dream: the core engine restarted; checking its adapters');
    await exclusive('reconciling adapters', () => registry.reconcile()).catch((e: unknown) => {
      if (!(e instanceof DreamConflictError)) {
        log.warn('dream: reconcile failed', { err: errorMessage(e) });
      }
    });
  }

  async function tick(): Promise<void> {
    if (flight || maintenance || stopped) return;
    // A failed restart needs attention even outside the training window, while
    // the app is in use, or after the user has turned nightly training off.
    const marker = recoveryMarker();
    if (marker) {
      if (now() >= retryRecoveryAt) await exclusive('recovering the engines', () => recoverEngines(marker, false));
      return;
    }
    await watchCore();
    if (flight || maintenance || stopped) return;
    const s = ctx.settings.get('dream');
    if (!s.enabled) return;
    if (mode().mode === 'disabled_profile') return;
    const at = now();
    const win = dreamWindow(at, s.window, tz());
    if (!win.current || !idle.isIdle(at)) return;
    const remainingMs = win.current.end - at;
    if (remainingMs < ctx.tuning.minTrainingMs + ctx.tuning.postTrainerReserveMs) return;
    const resumable = findResumableAborted(win.current.night);
    if (resumable) {
      if (store.getState<number>(RESUME_KEY(resumable.night), 0) >= 2) return;
      beginNight(resumable.night, win.current.end, 'scheduled');
      return;
    }
    const existing = store.dreamByNight(win.current.night);
    if (existing && existing.status !== 'scheduled') {
      // An aborted night (woken, restarted) resumes once the user is idle again, at most twice.
      if (existing.status !== 'aborted' || store.getState<number>(RESUME_KEY(existing.night), 0) >= 2) return;
    }
    beginNight(win.current.night, win.current.end, 'scheduled');
  }

  function schedule(): void {
    if (stopped) return;
    timerCancel = ctx.clock.setTimeout(() => {
      timerCancel = null;
      tick()
        .catch((e: unknown) => log.error('dream: tick failed', { err: errorMessage(e) }))
        .finally(schedule);
    }, ctx.tuning.tickMs);
  }

  function statusNow(): DreamStatus {
    const m = mode();
    const s = ctx.settings.get('dream');
    const f = flight;
    const current = f
      ? (store.dream(f.dreamId) ?? null)
      : (store.openDreams().find((d) => d.status === 'awaiting_review') ?? null);
    const at = now();
    const win = s.enabled ? dreamWindow(at, s.window, tz()) : null;
    return {
      mode: m.mode,
      mode_reason: m.reason,
      current: current ? publicDream(current) : null,
      phase: f?.phase ?? null,
      pct: f?.pct ?? null,
      active_adapter_id: registry.active()?.id ?? null,
      previous_adapter_id: registry.previous()?.id ?? null,
      pending_lessons: store.countPending(),
      next_window_start: win ? (win.current?.start ?? win.next.start) : null,
      idle_since: idle.idleSince(),
      back_by: current?.status === 'training' || f?.verifying ? (f?.backBy ?? null) : null,
    };
  }

  function exclusive<T>(what: string, fn: () => Promise<T>): Promise<T> {
    if (flight) return Promise.reject(new DreamConflictError(`a dream is running; ${what} has to wait`));
    if (maintenance) return Promise.reject(new DreamConflictError(`the engines are busy (${maintenance})`));
    maintenance = what;
    let p: Promise<T>;
    try {
      p = fn();
    } catch (e) {
      maintenance = null;
      return Promise.reject(e);
    }
    return p.finally(() => {
      maintenance = null;
    });
  }

  return {
    idle,
    registry,
    start() {
      stopped = false;
      void exclusive('recovering after restart', () => recover())
        .catch((e: unknown) => log.error('dream: boot recovery failed', { err: errorMessage(e) }))
        .finally(() => {
          if (!stopped && !timerCancel) schedule();
        });
    },
    async stop() {
      stopped = true;
      timerCancel?.();
      timerCancel = null;
      const f = flight;
      if (f) {
        f.abort.abort(new WakeSignal('shutdown'));
        await f.done;
      }
    },
    tick,
    async runNow() {
      if (flight) throw new DreamConflictError('a dream is already running');
      if (maintenance) throw new DreamConflictError(`the engines are busy (${maintenance}); try again later`);
      if (recoveryMarker()) throw new DreamConflictError('the engines are recovering; try again later');
      const tm = trainingMode();
      if (tm.mode === 'disabled_profile') throw new DreamConflictError(tm.reason ?? 'Dream needs the standard profile');
      const win = dreamWindow(now(), ctx.settings.get('dream').window, tz());
      const night = win.current?.night ?? localDate(now(), tz());
      const existing = store.dreamByNight(night);
      if (existing && (existing.status === 'promoted' || existing.status === 'rejected')) {
        throw new DreamConflictError(`already dreamed for the night of ${night}`);
      }
      if (existing?.status === 'awaiting_review') {
        throw new DreamConflictError(`the lessons of ${night} are waiting for review`);
      }
      beginNight(night, win.current?.end ?? null, 'manual');
    },
    async wake() {
      const f = flight;
      if (!f) return;
      // A local wake bypasses HTTP activity tracking. Give the user a full idle
      // interval before the scheduler can stop the restored engines again.
      idle.note('api', now());
      f.abort.abort(new WakeSignal('wake'));
      await f.done;
    },
    activate(adapterId) {
      if (flight) return Promise.reject(new DreamConflictError('cannot change adapters while a dream is running'));
      return exclusive(adapterId === null ? 'resetting the adapters' : 'rolling back', () =>
        registry.activate(adapterId),
      );
    },
    exclusive,
    noteActivity(source, at) {
      idle.note(source, at);
      if (flight?.verifying && !idle.isIdle(now())) flight.abort.abort(new WakeSignal('wake'));
    },
    status: statusNow,
    mode,
    busy: () => flight !== null || maintenance !== null,
    busyReason: () => (flight ? 'a dream is running' : maintenance),
    async whenIdle() {
      while (flight) await flight.done;
    },
  };
}
