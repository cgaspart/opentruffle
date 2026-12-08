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
import {
  type EventBus,
  type JobQueue,
  OtConfig,
  type SettingsRepo,
  type ToolCtx,
  type Vault,
} from '@opentruffle/shared';

export interface Harness {
  db: Db;
  bus: EventBus;
  clock: FakeClock;
  settings: SettingsRepo;
  config: OtConfig;
  log: ReturnType<typeof createMemoryLogger>['log'];
  jobs: JobQueue;
  dataDir: string;
  vault: Vault & { data: Map<string, Record<string, unknown>> };
  close(): void;
}

export function harness(config: Record<string, unknown> = {}): Harness {
  const db = openDb();
  migrate(db, { sources: [dbMigrationSource()] });
  const clock = createFakeClock(Date.UTC(2026, 11, 8, 12));
  const { log } = createMemoryLogger('silent');
  const bus = createEventBus({ db, clock, log });
  const settings = createSettings({ db, clock, log });
  const dataDir = mkdtempSync(join(tmpdir(), 'ot-browser-test-'));
  const data = new Map<string, Record<string, unknown>>();
  const no = () => {
    throw new Error('jobs are not used');
  };
  return {
    db,
    bus,
    clock,
    settings,
    log,
    dataDir,
    config: OtConfig.parse({ data_dir: dataDir, ...config }),
    jobs: { enqueue: no, register: no, cancel: no },
    vault: {
      data,
      get: async (ref) => data.get(ref) ?? null,
      put: async (ref, v) => void data.set(ref, v),
      delete: async (ref) => void data.delete(ref),
    },
    close() {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export const ctx = (): ToolCtx => ({
  runId: 'r1',
  threadId: 0,
  trigger: 'user',
  signal: new AbortController().signal,
  progress: () => {},
});
