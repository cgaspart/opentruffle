import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Db, dbMigrationSource, migrate, openDb } from '@opentruffle/db';
import {
  createEventBus,
  createFakeClock,
  createMemoryLogger,
  createSettings,
  type FakeClock,
} from '@opentruffle/kernel';
import type {
  AgentApi,
  AppsApi,
  CallToolCtx,
  CallToolResult,
  ContextItemDraft,
  ContextSink,
  EventBus,
  JobQueue,
  NotificationDraft,
  Notifier,
  PermissionGate,
  SettingsRepo,
  ToolCtx,
} from '@opentruffle/shared';
import { OtConfig } from '@opentruffle/shared';

export const hasPython = spawnSync('python3', ['--version']).status === 0;

export interface ToolCall {
  name: string;
  args: unknown;
  ctx: CallToolCtx;
}

export interface Harness {
  db: Db;
  bus: EventBus;
  clock: FakeClock;
  settings: SettingsRepo;
  config: OtConfig;
  dataDir: string;
  log: ReturnType<typeof createMemoryLogger>['log'];
  logs: ReturnType<typeof createMemoryLogger>['records'];
  jobs: JobQueue;
  agent: AgentApi;
  gate: PermissionGate;
  apps: AppsApi;
  notifier: Notifier & { sent: NotificationDraft[] };
  sink: ContextSink & { items: ContextItemDraft[] };
  calls: ToolCall[];
  /** Answer `agent.callTool` (default: echo the name and args). */
  onCall: (name: string, args: unknown, ctx: CallToolCtx) => Promise<CallToolResult>;
  close(): void;
}

const unused = (what: string) => () => {
  throw new Error(`${what} is not used by these tests`);
};

/** Core schema on an in-memory DB, a fake agent that records `callTool`, and recording sinks. */
export function harness(): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource()] });
  const clock = createFakeClock(Date.UTC(2026, 11, 8, 12, 0));
  const { log, records } = createMemoryLogger('debug');
  const bus = createEventBus({ db, clock, log });
  const settings = createSettings({ db, clock, log });
  const dataDir = mkdtempSync(join(tmpdir(), 'ot-sandbox-test-'));
  const config = OtConfig.parse({ data_dir: dataDir });
  const calls: ToolCall[] = [];
  const sent: NotificationDraft[] = [];
  const items: ContextItemDraft[] = [];
  const h: Harness = {
    db,
    bus,
    clock,
    settings,
    config,
    dataDir,
    log,
    logs: records,
    jobs: { enqueue: unused('jobs.enqueue'), register: unused('jobs.register'), cancel: unused('jobs.cancel') },
    calls,
    onCall: async (name, args) => ({ content: `called ${name}`, data: { name, args } }),
    agent: {
      callTool: async (name, args, ctx) => {
        calls.push({ name, args, ctx });
        return h.onCall(name, args, ctx);
      },
      send: unused('agent.send'),
      startRun: unused('agent.startRun'),
      interrupt: unused('agent.interrupt'),
      appendNode: unused('agent.appendNode'),
      registerProvider: unused('agent.registerProvider'),
      createThread: unused('agent.createThread'),
      findThread: unused('agent.findThread'),
      getThread: unused('agent.getThread'),
      waitRun: unused('agent.waitRun'),
      reconstructPrompt: unused('agent.reconstructPrompt'),
      notePresence: unused('agent.notePresence'),
      updateNode: unused('agent.updateNode'),
    },
    gate: { check: unused('gate.check') },
    apps: {
      vault: { get: unused('vault.get'), put: unused('vault.put'), delete: unused('vault.delete') },
      runCycle: unused('apps.runCycle'),
      callTool: unused('apps.callTool'),
      connections: () => [],
    },
    notifier: {
      sent,
      async notify(n) {
        sent.push(n);
      },
    },
    sink: {
      items,
      async submit(i) {
        items.push(i);
      },
    },
    close() {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return h;
}

export function toolCtx(o: Partial<ToolCtx> = {}): ToolCtx & { progressed: string[] } {
  const progressed: string[] = [];
  return {
    runId: 'run-1',
    threadId: 0,
    trigger: 'user',
    signal: new AbortController().signal,
    progress: (m) => progressed.push(m),
    progressed,
    ...o,
  };
}
