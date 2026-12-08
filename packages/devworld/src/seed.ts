import {
  type AgentApi,
  type AttachmentWriter,
  type Card,
  type CardStore,
  type ContextSink,
  type DreamApi,
  type MapApi,
  type MemoryWritePort,
  type SettingsRepo,
  THREAD_IDS,
} from '@opentruffle/shared';
import { DEVWORLD_APP_IDS } from './apps.js';
import type { Devworld } from './generate.js';
import { DAY } from './time.js';

/**
 * Writes a generated devworld into a box through the package interfaces in `@opentruffle/shared`
 * (ContextSink, CardStore, AgentApi, MapApi, DreamApi, SettingsRepo, MemoryWritePort and
 * AttachmentWriter). The composition root that owns the box (the e2e stack, `pnpm dev` tooling)
 * wires them to its modules (`core.memory.writes`, `core.agent.attachments`).
 *
 * Everything flows through the real pipelines: context items are ingested, indexed and triaged;
 * the evenings before each past dream are real agent runs against the engine (mock-llm in
 * tests); the dreams run the real orchestrator; the Map is rebuilt from what was ingested.
 */

/** Memory writes as the user makes them in Settings → Memory: the shared MemoryWritePort. */
export type DevworldMemoryPort = Pick<MemoryWritePort, 'writeMemory' | 'setProfile' | 'setCustomInstructions'>;

/**
 * Stores a file the way `POST /attachments` does (documents extracted and indexed, images queued
 * for captioning): the shared AttachmentWriter's `put`.
 */
export type DevworldAttachmentPort = Pick<AttachmentWriter, 'put'>;

export interface DevworldTarget {
  sink: ContextSink;
  cards: Pick<CardStore, 'upsert'>;
  agent: Pick<AgentApi, 'createThread' | 'appendNode' | 'send' | 'waitRun'>;
  memory: DevworldMemoryPort;
  /**
   * Uploads the images and documents the side chats carry. Without it the chats are written
   * without attachments and cards that show attachments (the moodboard) are skipped.
   */
  attachments?: DevworldAttachmentPort;
  /**
   * Installs one of the persona's apps (`devworldApps()`, registered with the box as built-in
   * apps) by bundle id, resolving once it is installed. Skipped when absent: then the demo's app
   * flows (uninstalling the old weather app, booking a table) find no app to act on.
   */
  apps?: { install(bundleId: string): Promise<void> };
  /** Applies the persona's standing choices (`Devworld.preferences`; skipped when absent). */
  settings?: Pick<SettingsRepo, 'set'>;
  /** Rebuilds the Map once everything is in (skipped when absent). */
  map?: Pick<MapApi, 'rebuild'>;
  /** Runs the past dreams (skipped when absent). */
  dream?: Pick<DreamApi, 'runNow'> & { whenIdle(): Promise<void> };
  /**
   * Set the box's clock (a seeding-only box runs on an adjustable clock). With it every item,
   * memory, conversation and dream lands at its own time; without it everything is written now
   * and only the last dream survives (one dream per night).
   */
  travel?(at: number): void | Promise<void>;
  /** Let background work catch up (e.g. drain the job queue); called before dreams and at the end. */
  settle?(): Promise<void>;
  /** Progress lines. */
  log?(msg: string): void;
}

export interface SeedOptions {
  /** Run the past dreams (default true when the target has `dream`). */
  dreams?: boolean;
  /** Rebuild the Map at the end (default true when the target has `map`). */
  map?: boolean;
  /** Per-run timeout for the seeded evening exchanges (default 30 s). */
  runTimeoutMs?: number;
}

export interface SeedReport {
  context: number;
  /** Images and documents uploaded (each once, however many messages carry it). */
  attachments: number;
  memories: number;
  profile: number;
  /** Bundle ids of the apps installed. */
  apps: string[];
  conversations: { id: string; thread_id: number }[];
  /** Agent runs of the seeded evenings. */
  runs: string[];
  dreams: number;
  cards: Card[];
}

type StepKind = 'context' | 'memory' | 'conversation' | 'evening' | 'dream';
export interface SeedStep {
  at: number;
  kind: StepKind;
  i: number;
}

const ORDER: Record<StepKind, number> = { context: 0, memory: 1, conversation: 2, evening: 3, dream: 4 };

/** The seeding timeline, oldest first (stable for equal times). */
export function seedPlan(world: Devworld): SeedStep[] {
  const steps: SeedStep[] = [
    ...world.context.map((c, i): SeedStep => ({ at: c.occurred_at ?? world.now, kind: 'context', i })),
    ...world.memories.map((m, i): SeedStep => ({ at: m.at, kind: 'memory', i })),
    ...world.conversations.map(
      (c, i): SeedStep => ({
        at: c.messages[0]?.at ?? world.now,
        kind: 'conversation',
        i,
      }),
    ),
    ...world.evenings.map((e, i): SeedStep => ({ at: e.at, kind: 'evening', i })),
    ...world.dreams.map((d, i): SeedStep => ({ at: d.run_at, kind: 'dream', i })),
  ];
  return steps.sort((a, b) => a.at - b.at || ORDER[a.kind] - ORDER[b.kind] || a.i - b.i);
}

const EXCHANGE_GAP_MS = 4 * 60_000;
const RUN_ATTEMPTS = 3;

export async function seedDevworld(world: Devworld, target: DevworldTarget, o: SeedOptions = {}): Promise<SeedReport> {
  const log = target.log ?? (() => {});
  const travel = async (at: number) => {
    if (target.travel) await target.travel(Math.min(at, world.now));
  };
  const runDreams = o.dreams ?? !!target.dream;
  const runTimeoutMs = o.runTimeoutMs ?? 30_000;
  const report: SeedReport = {
    context: 0,
    attachments: 0,
    memories: 0,
    profile: 0,
    apps: [],
    conversations: [],
    runs: [],
    dreams: 0,
    cards: [],
  };

  /** Media key → attachment id in the box (uploaded when a message first carries it). */
  const stored = new Map<string, string>();
  const upload = async (key: string): Promise<string | null> => {
    if (!target.attachments) return null;
    const known = stored.get(key);
    if (known) return known;
    const m = world.media.find((x) => x.key === key);
    if (!m) throw new Error(`devworld: a message attaches unknown media "${key}"`);
    const meta = await target.attachments.put(m.bytes, { mime: m.mime, filename: m.filename });
    stored.set(key, meta.id);
    report.attachments++;
    return meta.id;
  };

  await travel(world.now - world.days * DAY);
  if (target.settings) {
    for (const [k, v] of Object.entries(world.preferences) as [keyof Devworld['preferences'], never][]) {
      target.settings.set(k, v);
    }
  }
  for (const p of world.profile) {
    await target.memory.setProfile(p.key, p.value);
    report.profile++;
  }
  await target.memory.setCustomInstructions(world.custom_instructions);
  if (target.apps) {
    for (const id of DEVWORLD_APP_IDS) {
      await target.apps.install(id);
      report.apps.push(id);
    }
  }

  for (const step of seedPlan(world)) {
    await travel(step.at);
    switch (step.kind) {
      case 'context':
        await target.sink.submit(world.context[step.i]!);
        report.context++;
        break;
      case 'memory':
        await target.memory.writeMemory(world.memories[step.i]!.memory);
        report.memories++;
        break;
      case 'conversation': {
        const c = world.conversations[step.i]!;
        const thread = target.agent.createThread({ kind: 'side', title: c.title });
        for (const m of c.messages) {
          await travel(m.at);
          const ids: string[] = [];
          for (const key of m.attachments ?? []) {
            const id = await upload(key);
            if (id) ids.push(id);
          }
          target.agent.appendNode(thread.id, {
            role: m.role,
            kind: 'message',
            content: m.text,
            status: 'ok',
            occurred_at: m.at,
            ...(ids.length ? { attachment_ids: ids } : {}),
          });
        }
        report.conversations.push({ id: c.id, thread_id: thread.id });
        break;
      }
      case 'evening': {
        const e = world.evenings[step.i]!;
        // Background work between evenings (Main's compaction, reflection) runs while Main is idle,
        // as it would during the day.
        await target.settle?.();
        let t = e.at;
        for (const ex of e.exchanges) {
          await travel(t);
          for (let attempt = 1; ; attempt++) {
            const sent = await target.agent.send(THREAD_IDS.main, { text: ex.text });
            const out = await target.agent.waitRun(sent.runId, { timeoutMs: runTimeoutMs });
            if (out.run.status === 'ok') {
              report.runs.push(sent.runId);
              break;
            }
            // A run refused because Main is being compacted asks to send again in a moment.
            if (attempt >= RUN_ATTEMPTS || !target.settle) {
              throw new Error(
                `devworld: the evening run "${ex.text}" (${e.date}) ended ${out.run.status}: ${out.run.error ?? 'no error recorded'}`,
              );
            }
            log(`evening run "${ex.text}" ended ${out.run.status}; retrying after background work`);
            await target.settle();
          }
          t += EXCHANGE_GAP_MS;
        }
        break;
      }
      case 'dream': {
        if (!runDreams || !target.dream) break;
        const d = world.dreams[step.i]!;
        await target.settle?.();
        await travel(d.run_at);
        log(`dreaming the night after ${d.date}`);
        await target.dream.runNow();
        await target.dream.whenIdle();
        report.dreams++;
        break;
      }
    }
  }

  await travel(world.now);
  await target.settle?.();
  for (const c of world.cards) {
    // A moodboard shows stored images: only when they were uploaded.
    if (c.kind === 'moodboard' && !c.data.attachment_ids.every((id) => [...stored.values()].includes(id))) continue;
    report.cards.push(target.cards.upsert(c));
  }
  if ((o.map ?? true) && target.map) {
    log('building the map');
    await target.map.rebuild({ full: true });
  }
  await target.settle?.();
  log(
    `seeded ${report.apps.length} apps, ${report.context} context items, ${report.attachments} attachments, ${report.memories} memories, ${report.conversations.length} side chats, ${report.runs.length} evening runs, ${report.dreams} dreams, ${report.cards.length} cards`,
  );
  return report;
}
