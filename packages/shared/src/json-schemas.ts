import { z } from 'zod';
import {
  DatasetRecord,
  DreamDoctorReport,
  TrainerConfig,
  TrainerEvalsFile,
  TrainerLine,
  TrainerMetricsFile,
} from './dream.js';

/**
 * Machine-readable trainer contract for python/dream-trainer (Chunk 10b, §8.2). Each entry is
 * written to `packages/shared/schemas/<name>.schema.json` by `pnpm --filter @opentruffle/shared
 * gen:schemas` (also run by `build`) and committed; a shared test fails when the files are stale.
 * 10b's pytest checks its pydantic `model_json_schema()` and fixtures against them.
 *
 * Schemas are generated in zod's `input` mode: fields with defaults are optional and carry
 * `default`, matching pydantic models that declare the same defaults.
 */
export const TRAINER_JSON_SCHEMAS = {
  'trainer-config': TrainerConfig,
  'dataset-record': DatasetRecord,
  'trainer-line': TrainerLine,
  'trainer-evals': TrainerEvalsFile,
  'trainer-metrics': TrainerMetricsFile,
  'trainer-doctor': DreamDoctorReport,
} as const;
export type TrainerJsonSchemaName = keyof typeof TRAINER_JSON_SCHEMAS;

/** JSON Schema (draft 2020-12) documents keyed by file stem. */
export function trainerJsonSchemas(): Record<TrainerJsonSchemaName, Record<string, unknown>> {
  const out = {} as Record<TrainerJsonSchemaName, Record<string, unknown>>;
  for (const [name, schema] of Object.entries(TRAINER_JSON_SCHEMAS) as [TrainerJsonSchemaName, z.ZodType][]) {
    out[name] = {
      $id: `https://opentruffle.dev/schemas/${name}.schema.json`,
      ...z.toJSONSchema(schema, { io: 'input', target: 'draft-2020-12' }),
    };
  }
  return out;
}

/** Serialised file content for a schema (stable, newline-terminated). */
export const jsonSchemaFileContent = (doc: Record<string, unknown>): string => `${JSON.stringify(doc, null, 2)}\n`;
