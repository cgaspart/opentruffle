import {
  type Memory,
  MemoryCreate,
  type MemoryTrust,
  type MemoryWritePort,
  type ProfileEntry,
} from '@opentruffle/shared';
import { emitChanged, type MemoryContext } from './context.js';
import type { Entities } from './entities.js';
import type { Writer } from './writer.js';

/** A user write the memory module refused (HTTP maps `code` to 400 or 409). */
export class MemoryWriteError extends Error {
  override name = 'MemoryWriteError';
  constructor(
    readonly code: 'validation_error' | 'not_saved' | 'trust_blocked',
    message: string,
  ) {
    super(message);
  }
}

/**
 * MemoryWritePort (shared/interfaces.ts): memory writes as the user makes them in Settings →
 * Memory. The HTTP routes, devworld seeding and composition-root tooling all go through here, so
 * validation, trust and `memory.changed` are the same everywhere.
 */
export function createMemoryWrites(ctx: MemoryContext, writer: Writer, entities: Entities): MemoryWritePort {
  return {
    async writeMemory(raw, o = {}): Promise<Memory> {
      const m = MemoryCreate.parse(raw);
      if (!m.text.trim()) throw new MemoryWriteError('validation_error', 'text must be non-empty');
      if (m.valid_from !== undefined && m.valid_to !== undefined && m.valid_from > m.valid_to) {
        throw new MemoryWriteError('validation_error', 'valid_from must be <= valid_to');
      }
      const unknown = m.entity_ids.filter((id) => !entities.get(id));
      if (unknown.length) throw new MemoryWriteError('validation_error', `unknown entity ids: ${unknown.join(', ')}`);
      const trust: MemoryTrust = o.trust ?? 'user';
      const r = await writer.write(
        {
          text: m.text,
          ...(m.kind ? { kind: m.kind } : {}),
          tags: m.tags,
          entity_ids: m.entity_ids,
          ...(m.importance !== undefined ? { importance: m.importance } : {}),
          ...(m.confidence !== undefined ? { confidence: m.confidence } : {}),
          valid_from: m.valid_from ?? null,
          valid_to: m.valid_to ?? null,
          created_by: trust === 'user' ? 'user' : trust === 'external' ? 'app' : 'agent',
          trust,
        },
        { cause: o.cause ?? 'user_edit' },
      );
      if (!r.memory) {
        throw new MemoryWriteError(r.op === 'blocked' ? 'trust_blocked' : 'not_saved', r.reason ?? 'memory not saved');
      }
      return r.memory;
    },

    async setProfile(key, value, o = {}): Promise<ProfileEntry | null> {
      if (!key.trim() || !value.trim())
        throw new MemoryWriteError('validation_error', 'key and value must be non-empty');
      const r = await writer.setProfile(key, value, { trust: o.trust ?? 'user', cause: o.cause ?? 'user_edit' });
      return r.entry ?? null;
    },

    setCustomInstructions(text) {
      if (text === ctx.settings.get('custom_instructions')) return;
      ctx.settings.set('custom_instructions', text);
      emitChanged(ctx, { entity: 'custom_instructions', op: 'update', id: null, cause: 'user_edit' });
    },
  };
}
