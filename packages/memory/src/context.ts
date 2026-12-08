import type {
  CardStore,
  ChatEngine,
  Clock,
  EmbedEngine,
  EventBus,
  EventPayloadInput,
  JobQueue,
  Logger,
  OtConfig,
  RerankEngine,
  SettingsRepo,
  SqlDb,
} from '@opentruffle/shared';
import type { Prompts } from './prompts.js';

/** Everything the memory modules share: kernel deps, engines, the id generator and prompts. */
export interface MemoryContext {
  db: SqlDb;
  bus: EventBus;
  jobs: JobQueue;
  clock: Clock;
  log: Logger;
  settings: SettingsRepo;
  config: OtConfig;
  chat: ChatEngine;
  embed: EmbedEngine;
  rerank?: RerankEngine | undefined;
  cards?: (() => CardStore) | undefined;
  newId: () => string;
  prompts: Prompts;
}

export type MemoryChangedPayload = EventPayloadInput<'memory.changed'>;

/** Emit `memory.changed` (persisted, so SSE clients refetch Settings → Memory). */
export function emitChanged(ctx: Pick<MemoryContext, 'bus' | 'log'>, p: MemoryChangedPayload): void {
  try {
    ctx.bus.emit('memory.changed', p);
  } catch (err) {
    ctx.log.warn('memory.changed emit failed', { err: String(err), ...p });
  }
}

/** Record a memory decision in `audit_log` (trust blocks, review retirements). */
export function audit(
  ctx: Pick<MemoryContext, 'db' | 'clock'>,
  action: string,
  target: string | null,
  details: Record<string, unknown>,
): void {
  ctx.db
    .prepare('INSERT INTO audit_log(ts, actor, action, target, details) VALUES (?, ?, ?, ?, ?)')
    .run(ctx.clock.now(), 'memory', action, target, JSON.stringify(details));
}

/** Read and write `memory_state` rows (reflection cursors, review bookkeeping). */
export function stateGet<T>(ctx: Pick<MemoryContext, 'db'>, key: string): T | undefined {
  const row = ctx.db.prepare<{ value: string }>('SELECT value FROM memory_state WHERE key = ?').get(key);
  if (!row) return undefined;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return undefined;
  }
}

export function stateSet(ctx: Pick<MemoryContext, 'db' | 'clock'>, key: string, value: unknown): void {
  ctx.db
    .prepare(
      `INSERT INTO memory_state(key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, JSON.stringify(value), ctx.clock.now());
}
