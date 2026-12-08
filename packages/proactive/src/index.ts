/**
 * @opentruffle/proactive — Home feed, scheduler and automations (§3.2, §4.8, H1–H11, A3/A19):
 * ingest (ContextSink), triage, Bulletin runs, typed Home cards (dedupe, expiry, curation,
 * live cards, card threads and actions, approval cards), the scheduler (windows, days,
 * coalescing, no overlap, script gates), reminders, system automations (morning briefing,
 * meeting prep, weekly review, map rebuild, backups, app updates, card curation) and
 * onboarding research.
 *
 * Factories (shared/interfaces.ts): `createProactive(deps): ProactiveApi`, `http(deps): Hono`,
 * `tools(deps): ToolProvider`. Migrations (range 0300–0399): `proactiveMigrationSource()`.
 */
import { fileURLToPath } from 'node:url';
import { createIdGenerator } from '@opentruffle/kernel';
import {
  type CreateProactive,
  JOB_TYPES,
  type ProactiveApi,
  type ProactiveDeps,
  type Scheduler,
  type ToolProvider,
} from '@opentruffle/shared';
import type { Hono } from 'hono';
import { type Automations, createAutomations, PROACTIVE_JOB_TYPES } from './automations.js';
import { type Briefing, createBriefing } from './briefing.js';
import { type Bulletin, createBulletin } from './bulletin.js';
import { defaultEvents, type EventsSource } from './calendar.js';
import { type Curation, createCuration } from './cards/curate.js';
import { type CardInteractions, createCardInteractions } from './cards/interact.js';
import { createLivePoller, type LivePoller } from './cards/live.js';
import { type CardRepo, createCardRepo } from './cards/repo.js';
import type { ProactiveContext } from './context.js';
import { type FeedsSource, toolFeeds } from './feeds.js';
import { createProactiveHttp } from './http.js';
import { createIngest, type Ingest } from './ingest.js';
import { createMeetingPrep, type MeetingPrep } from './meeting-prep.js';
import { createOnboardingResearch, type OnboardingResearch } from './onboarding-research.js';
import { loadPrompts, type Prompts } from './prompts.js';
import { createScheduler, type ProactiveScheduler } from './scheduler.js';
import { proactiveToolProvider } from './tools.js';
import { createTriage, type Triage } from './triage.js';

export * from './automations.js';
export * from './briefing.js';
export * from './bulletin.js';
export * from './calendar.js';
export * from './cards/curate.js';
export * from './cards/interact.js';
export * from './cards/live.js';
export * from './cards/repo.js';
export * from './cards/score.js';
export * from './context.js';
export * from './feeds.js';
export * from './http.js';
export * from './ingest.js';
export * from './meeting-prep.js';
export * from './onboarding-research.js';
export * from './prompts.js';
export * from './reminders.js';
export * from './schedule-time.js';
export * from './scheduler.js';
export * from './tool-index.js';
export * from './tools.js';
export * from './triage.js';

// ---------------------------------------------------------------------------
// Migrations (range 0300–0399, §8.1)
// ---------------------------------------------------------------------------

/** This package's migrations directory (works from both src/ and dist/). */
export const PROACTIVE_MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));
/** Migration source for `@opentruffle/db`'s `migrate(db, {sources})`. */
export const proactiveMigrationSource = (): { owner: 'proactive'; dir: string } => ({
  owner: 'proactive',
  dir: PROACTIVE_MIGRATIONS_DIR,
});

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface ProactiveOptions {
  /** Prompt overrides (`prompts/<name>.md` otherwise). */
  prompts?: Partial<Prompts>;
  /** Register the proactive job handlers (default true). */
  registerJobs?: boolean;
  /** Register the proactive ToolProvider on the agent (default true). */
  registerTools?: boolean;
  /** Create/sync the system automation schedules (default true). */
  automations?: boolean;
  /** Calendar events for the briefing and meeting prep (default: connected calendars' list_events tools, plus JSON events in context items). */
  events?: EventsSource;
  /** Feed headlines for the briefing (default: connected feeds apps' feeds_recent tools). */
  feeds?: FeedsSource;
  /** Id generator (default: ULIDs on the injected clock). */
  newId?: () => string;
}

export type ProactiveModuleDeps = ProactiveDeps & ProactiveOptions;

/** The full proactive module: ProactiveApi plus internals the server, tests and tools use. */
export interface ProactiveModule extends ProactiveApi {
  cards: CardRepo;
  /** start() also starts live-card polling; stop() stops both. */
  scheduler: ProactiveScheduler;
  ctx: ProactiveContext;
  ingest: Ingest;
  triage: Triage;
  bulletin: Bulletin;
  interactions: CardInteractions;
  live: LivePoller;
  curation: Curation;
  briefing: Briefing;
  meetingPrep: MeetingPrep;
  onboarding: OnboardingResearch;
  automations: Automations;
  events: EventsSource;
  feeds: FeedsSource;
  toolProvider: ToolProvider;
  routes(): Hono;
  /** Start timers and listeners (scheduler, live cards, pending triage). */
  start(): void;
  /** Stop timers and listeners. */
  stop(): void;
}

function buildModule(deps: ProactiveModuleDeps): ProactiveModule {
  const log = deps.log.child({ pkg: 'proactive' });
  const ctx: ProactiveContext = {
    db: deps.db,
    bus: deps.bus,
    jobs: deps.jobs,
    clock: deps.clock,
    log,
    settings: deps.settings,
    config: deps.config,
    agent: deps.agent,
    retriever: deps.retriever,
    memory: deps.memory,
    notifier: deps.notifier,
    chat: deps.chat,
    newId: deps.newId ?? createIdGenerator(deps.clock),
    prompts: loadPrompts(deps.prompts),
  };
  const cards = createCardRepo(ctx);
  const ingest = createIngest(ctx);
  const triage = createTriage(ctx, cards, ingest);
  const bulletin = createBulletin(ctx, cards);
  const interactions = createCardInteractions(ctx, cards);
  const live = createLivePoller(ctx, cards);
  const curation = createCuration(ctx, cards);
  const events = deps.events ?? defaultEvents(ctx);
  const feeds = deps.feeds ?? toolFeeds(ctx);
  const briefing = createBriefing(ctx, cards, events, feeds);
  const meetingPrep = createMeetingPrep(ctx, cards, events);
  const onboarding = createOnboardingResearch(ctx, cards, ingest);
  const core = createScheduler(ctx);
  const automations = createAutomations(ctx, core);
  const toolProvider = proactiveToolProvider({ ctx, cards, scheduler: core });

  const unsubs: (() => void)[] = [];
  let running = false;

  // Listeners live while the module is in use (approval cards, onboarding, settings sync).
  const listen = () => {
    if (unsubs.length > 0) return;
    unsubs.push(interactions.watchApprovals(), onboarding.watch());
    if (deps.automations !== false) {
      automations.ensure();
      unsubs.push(automations.watchSettings());
    } else {
      unsubs.push(deps.settings.onChange((key) => key === 'timezone' && core.rearmAll()));
    }
  };

  const start = () => {
    listen();
    if (running) return;
    running = true;
    core.start();
    live.start();
    if (triage.pendingCount() > 0) ingest.scheduleTriage(false);
  };
  const stop = () => {
    running = false;
    live.stop();
    core.stop();
  };

  // The Scheduler handed to other packages: starting it starts the whole proactive runtime.
  const scheduler: ProactiveScheduler = { ...core, start, stop };

  const module: ProactiveModule = {
    submit: (item) => ingest.submit(item),
    cards,
    scheduler,
    ctx,
    ingest,
    triage,
    bulletin,
    interactions,
    live,
    curation,
    briefing,
    meetingPrep,
    onboarding,
    automations,
    events,
    feeds,
    toolProvider,
    routes: () => createProactiveHttp({ ctx, cards, interactions, scheduler: core }),
    start,
    /** Stop timers and detach listeners (start() re-attaches them). */
    stop() {
      stop();
      for (const u of unsubs.splice(0)) u();
    },
  };
  listen();
  return module;
}

/**
 * The module createProactive built for each database, so `http(deps)` and `tools(deps)` share its
 * scheduler, card repo and live poller instead of building a second, never-started copy.
 */
const modules = new WeakMap<ProactiveModuleDeps['db'], ProactiveModule>();

export class ProactiveNotCreatedError extends Error {
  override name = 'ProactiveNotCreatedError';
}

/** Build the proactive module, register its jobs and tools. Call `start()` (or `scheduler.start()`). */
export const createProactive = ((deps: ProactiveModuleDeps): ProactiveModule => {
  const m = buildModule(deps);
  modules.set(deps.db, m);
  if (deps.registerJobs !== false) {
    const { jobs } = deps;
    jobs.register(JOB_TYPES.triage, (p, j) => m.triage.job(p, j), { concurrency: 1 });
    jobs.register(JOB_TYPES.proactiveRun, (p, j) => m.bulletin.job(p, j), { concurrency: 1 });
    jobs.register(JOB_TYPES.cardCuration, (p, j) => m.curation.job(p, j), { concurrency: 1 });
    jobs.register(JOB_TYPES.onboardingResearch, (p, j) => m.onboarding.job(p, j), { concurrency: 1 });
    jobs.register(PROACTIVE_JOB_TYPES.briefing, (p, j) => m.briefing.job(p, j), { concurrency: 1 });
    jobs.register(PROACTIVE_JOB_TYPES.meetingPrep, (p, j) => m.meetingPrep.job(p, j), { concurrency: 1 });
  }
  if (deps.registerTools !== false) deps.agent.registerProvider(m.toolProvider);
  return m;
}) satisfies CreateProactive;

/**
 * The running module for these deps: `deps.proactive`, else the one createProactive built on the
 * same database. Throws when there is none: a separate module would have its own scheduler that
 * nothing starts, so schedules created through it would silently never fire.
 */
function moduleFor(
  deps: { db: ProactiveModuleDeps['db']; proactive?: ProactiveModule },
  what: string,
): ProactiveModule {
  const m = deps.proactive ?? modules.get(deps.db);
  if (!m) {
    throw new ProactiveNotCreatedError(
      `proactive ${what}: call createProactive(deps) first (or pass deps.proactive) so they share its scheduler`,
    );
  }
  return m;
}

/** Home and schedule routes (§3.4), served by the module createProactive built. */
export function http(deps: ProactiveModuleDeps & { proactive?: ProactiveModule }): Hono {
  return moduleFor(deps, 'http').routes();
}

/** Proactive tools (§4.2), from the module createProactive built. */
export function tools(deps: ProactiveModuleDeps & { proactive?: ProactiveModule }): ToolProvider {
  return moduleFor(deps, 'tools').toolProvider;
}

export type { Scheduler };
