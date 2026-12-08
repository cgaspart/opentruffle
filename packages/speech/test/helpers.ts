import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Db, dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createIdGenerator,
  createJobQueue,
  createMemoryLogger,
  createSettings,
  type EventBusControl,
  type FakeClock,
  type LogRecord,
} from '@opentruffle/kernel';
import {
  type AgentApi,
  type JobQueueControl,
  type KernelDeps,
  type Node,
  type NodeDraft,
  OtConfig,
  type Run,
  type RunOutcome,
  type RunStatus,
  type RunTrigger,
  type SettingsRepo,
  type Thread,
  type ThreadCreate,
} from '@opentruffle/shared';
import { encodeWav } from '../src/audio/wav.js';
import { speechMigrationSource } from '../src/index.js';

export const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
export const fixture = (name: string): Buffer => readFileSync(join(FIXTURES, name));

export interface Harness extends KernelDeps {
  db: Db;
  bus: EventBusControl;
  jobs: JobQueueControl;
  clock: FakeClock;
  settings: SettingsRepo;
  logs: LogRecord[];
  tmp: string;
  cleanup(): void;
}

/** In-memory DB with the core schema plus speech's migrations, a fake clock and a real job queue. */
export function harness(start = Date.UTC(2026, 11, 8, 9, 30)): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource(), speechMigrationSource()] });
  const clock = createFakeClock(start);
  const { log, records } = createMemoryLogger('debug');
  const bus = createEventBus({ db, clock });
  const jobs = createJobQueue({ db, clock, log });
  const settings = createSettings({ db, clock });
  const config = OtConfig.parse({});
  const tmp = mkdtempSync(join(tmpdir(), 'ot-speech-test-'));
  return {
    db,
    bus,
    jobs,
    clock,
    settings,
    config,
    log,
    logs: records,
    tmp,
    cleanup() {
      rmSync(tmp, { recursive: true, force: true });
      db.close();
    },
  };
}

/** The same database and clock as `h`, with the bus and job queue a new process would create. */
export function restarted(h: Harness): Harness {
  return {
    ...h,
    bus: createEventBus({ db: h.db, clock: h.clock }),
    jobs: createJobQueue({ db: h.db, clock: h.clock, log: h.log }),
  };
}

/** A recorded call to FakeAgent.startRun. */
export interface StartedRun {
  runId: string;
  threadId: number;
  trigger: RunTrigger;
  seed: NodeDraft[];
}

/**
 * AgentApi stand-in: threads and nodes in memory, runs that finish with a scripted outcome.
 * Only what speech uses is implemented; the rest throws.
 */
export class FakeAgent implements AgentApi {
  threads: Thread[] = [];
  nodes: (Node & { attachment_ids?: string[] })[] = [];
  runs: StartedRun[] = [];
  /** How runs end (default: ok with a canned summary). */
  outcome: (run: StartedRun) => { status: RunStatus; finalText: string | null } = () => ({
    status: 'ok',
    finalText: '**Summary**: The launch moves to Friday.',
  });
  private nextThread = 1;
  private nextNode = 1;
  private readonly id = createIdGenerator();

  constructor(private readonly clock: { now(): number }) {}

  createThread(t: ThreadCreate): Thread {
    const now = this.clock.now();
    const thread: Thread = {
      id: this.nextThread++,
      kind: t.kind,
      title: t.title ?? null,
      parent_thread_id: t.parent_thread_id ?? null,
      parent_node_id: t.parent_node_id ?? null,
      card_id: t.card_id ?? null,
      hidden: t.hidden ?? false,
      last_read_node_id: null,
      latest_node_id: null,
      unread_count: 0,
      slot_hint: null,
      created_at: now,
      updated_at: now,
    };
    this.threads.push(thread);
    return thread;
  }

  appendNode(threadId: number, d: NodeDraft): number {
    const node: Node & { attachment_ids?: string[] } = {
      id: this.nextNode++,
      thread_id: threadId,
      run_id: d.run_id ?? null,
      role: d.role,
      kind: d.kind,
      content: d.content ?? '',
      data: (d.data as Record<string, unknown> | null | undefined) ?? null,
      reply_to: d.reply_to ?? null,
      status: d.status ?? 'ok',
      pending_user_response: d.pending_user_response ?? false,
      covers_from: d.covers_from ?? null,
      covers_to: d.covers_to ?? null,
      tokens: d.tokens ?? null,
      source_app: d.source_app ?? null,
      source_uri: d.source_uri ?? null,
      occurred_at: d.occurred_at ?? null,
      created_at: this.clock.now(),
      ...(d.attachment_ids ? { attachment_ids: d.attachment_ids } : {}),
    };
    this.nodes.push(node);
    return node.id;
  }

  async startRun(threadId: number, trigger: RunTrigger, seed: NodeDraft[] = []): Promise<string> {
    const runId = this.id();
    for (const s of seed) this.appendNode(threadId, s);
    this.runs.push({ runId, threadId, trigger, seed });
    return runId;
  }

  async waitRun(runId: string): Promise<RunOutcome> {
    const started = this.runs.find((r) => r.runId === runId);
    if (!started) throw new Error(`unknown run ${runId}`);
    const o = this.outcome(started);
    const run: Run = {
      id: runId,
      thread_id: started.threadId,
      trigger: started.trigger,
      status: o.status,
      slot: 2,
      adapter_id: null,
      started_at: this.clock.now(),
      ended_at: this.clock.now(),
      error: null,
      metrics: null,
    };
    return { run, finalText: o.finalText, nodes: [] };
  }

  getThread(id: number): Thread | undefined {
    return this.threads.find((t) => t.id === id);
  }

  findThread(q: { card_id?: string; kind?: Thread['kind'] }): Thread | undefined {
    return this.threads.find((t) => (!q.kind || t.kind === q.kind) && (!q.card_id || t.card_id === q.card_id));
  }

  nodesIn(threadId: number): Node[] {
    return this.nodes.filter((n) => n.thread_id === threadId);
  }

  send(): never {
    throw new Error('FakeAgent.send not implemented');
  }
  interrupt(): void {}
  registerProvider(): void {}
  callTool(): never {
    throw new Error('FakeAgent.callTool not implemented');
  }
  reconstructPrompt(): never {
    throw new Error('FakeAgent.reconstructPrompt not implemented');
  }
  notePresence(): void {}
  updateNode(): never {
    throw new Error('FakeAgent.updateNode not implemented');
  }
}

/** `seconds` of a sine tone at 16 kHz. */
export function tone(seconds: number, freq: number, amp = 0.3, rate = 16_000): Float32Array {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

export const silence = (seconds: number, rate = 16_000): Float32Array => new Float32Array(Math.round(seconds * rate));

export function concat(...parts: Float32Array[]): Float32Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Float32Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Split PCM into WAV files of `seconds` each (a client sending self-contained WAV chunks). */
export function wavChunks(pcm: Float32Array, seconds: number, rate = 16_000): Buffer[] {
  const step = Math.round(seconds * rate);
  const out: Buffer[] = [];
  for (let off = 0; off < pcm.length; off += step) out.push(encodeWav(pcm.subarray(off, off + step), rate));
  return out;
}

/** Split bytes into `n` roughly equal slices (MediaRecorder timeslices cut anywhere). */
export function slices(bytes: Uint8Array, n: number): Uint8Array[] {
  const size = Math.ceil(bytes.length / n);
  const out: Uint8Array[] = [];
  for (let off = 0; off < bytes.length; off += size) out.push(bytes.subarray(off, off + size));
  return out;
}

/** Root-mean-square level. */
export function rms(x: Float32Array): number {
  let acc = 0;
  for (let i = 0; i < x.length; i++) acc += x[i]! * x[i]!;
  return Math.sqrt(acc / Math.max(1, x.length));
}
