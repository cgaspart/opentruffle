import { z } from 'zod';

/** Unix epoch milliseconds (all timestamps in opentruffle are Unix ms integers, §3.3). */
export const Timestamp = z.number().int().nonnegative();
export type Timestamp = z.infer<typeof Timestamp>;

/** Opaque string identifier (ulid/uuid/sha256 depending on the table). */
export const Id = z.string().min(1);
export type Id = z.infer<typeof Id>;

/** SQLite INTEGER primary keys (threads may be negative: Bulletin −1, System −2). */
export const IntId = z.number().int();
export type IntId = z.infer<typeof IntId>;

/** Thread ids are integers; 0 = Main, −1 = Bulletin, −2 = System. */
export const ThreadId = z.number().int();
export type ThreadId = z.infer<typeof ThreadId>;

/** Node ids are positive autoincrement integers. */
export const NodeId = z.number().int().positive();
export type NodeId = z.infer<typeof NodeId>;

/** sha256 hex digest (attachments and blob ids). */
export const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export type Sha256 = z.infer<typeof Sha256>;

/** Duration strings such as `30s`, `15m`, `1h`, `2d` (schedules, live cards). */
export const Duration = z.string().regex(/^\d+(ms|s|m|h|d)$/, 'expected a duration like 30s, 15m, 1h, 2d');
export type Duration = z.infer<typeof Duration>;

/** Wall-clock time of day `HH:MM` (24h). */
export const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM');
export type TimeOfDay = z.infer<typeof TimeOfDay>;

export const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
export type Weekday = z.infer<typeof Weekday>;

/**
 * Token estimate used for budgets, chunking and the compaction trigger, the same in every package
 * (agent, memory, dream). The engine's tokenizer is not reachable from core, so this is a
 * heuristic: chars/4 for ASCII (Qwen averages ~3.8–4.2 characters per token on English prose), one
 * token per CJK character and one per two characters of any other script. Without the per-script
 * rates a Chinese, Japanese or Korean text is under-counted about fourfold: a conversation would
 * fill the engine's context long before it reached the compaction trigger, and a search chunk
 * would be four times the size the embedding model is given room for.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) continue;
    // Kana, CJK symbols and ideographs, Hangul syllables, compatibility ideographs, full-width forms.
    if (
      (c >= 0x2e80 && c <= 0x9fff) ||
      (c >= 0xac00 && c <= 0xd7af) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil((text.length - cjk - other) / 4 + other / 2 + cjk);
}

/** Any JSON value. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const JsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.string(), z.number(), z.boolean(), z.null(), z.array(JsonValue), z.record(z.string(), JsonValue)]),
);

/** A free-form JSON object. */
export const JsonObject = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof JsonObject>;

/** A JSON Schema document (tool input schemas, response_format). Kept structural on purpose. */
export const JSONSchema = z.record(z.string(), z.unknown());
export type JSONSchema = { [key: string]: unknown };

/** Standard error envelope for every non-2xx API response. */
export const ApiError = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiError>;

export const Ok = z.object({ ok: z.literal(true) });
export type Ok = z.infer<typeof Ok>;

/** Cursor pagination used by list routes that are not backwards-paged. */
export const Page = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), next_cursor: z.string().nullable().optional() });

/** Query-string booleans arrive as strings. */
export const QueryBool = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .transform((v) => v === true || v === 'true' || v === '1');

/** Query-string integers arrive as strings. */
export const QueryInt = z.coerce.number().int();

/** Urgency used by triage, notifications and the notify policy. */
export const Urgency = z.enum(['low', 'normal', 'high', 'urgent']);
export type Urgency = z.infer<typeof Urgency>;
