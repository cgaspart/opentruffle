/**
 * Gufo engine (profiles `turbo` / `max`, §0.1 and §2.4). Gufo serves the OpenAI routes plus the
 * llama-server routes, but its docs list no LoRA serving, so Dream adapters cannot take effect:
 * non-zero adapter scales are rejected. Slot save/restore uses the llama-server routes when the
 * running build supports them and otherwise degrades to a miss (the caller re-prefills).
 */
import { type ChatEngine, type EngineProfile, PORTS } from '@opentruffle/shared';
import {
  baseRequestBody,
  createOpenAICompatClient,
  EngineError,
  type EngineFlavor,
  type OpenAIEngineOptions,
} from './engine-openai.js';
import { chatTemplateKwargs, slotFilename } from './llamacpp.js';

/** Gufo's grammar has no tuples (`prefixItems`): an array whose every item is one of the tuple's types. */
function withoutTuples(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutTuples);
  if (schema === null || typeof schema !== 'object') return schema;
  const out = Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, withoutTuples(v)]));
  if (!Array.isArray(out.prefixItems)) return out;
  const { prefixItems, items, ...rest } = out;
  const types = new Map([...prefixItems, ...(items ? [items] : [])].map((t) => [JSON.stringify(t), t]));
  return { ...rest, items: types.size === 1 ? [...types.values()][0] : { anyOf: [...types.values()] } };
}

/**
 * A `response_format` Gufo accepts. With `strict` it wants every property listed in `required`,
 * which Zod's schemas (optional and defaulted fields) do not do; without it the grammar still
 * holds the model to the schema. It also refuses the whole request over a tuple.
 */
function gufoResponseFormat(rf: unknown): unknown {
  const format = withoutTuples(rf) as { type?: string; json_schema?: Record<string, unknown> };
  if (format?.type !== 'json_schema' || !format.json_schema) return format;
  return { ...format, json_schema: { ...format.json_schema, strict: false } };
}

export const gufoFlavor: EngineFlavor = {
  name: 'gufo',
  body(req, o) {
    const body = baseRequestBody(req, o);
    if (body.response_format !== undefined) body.response_format = gufoResponseFormat(body.response_format);
    if (o.slot !== undefined) body.id_slot = o.slot;
    if (req.cache_prompt !== undefined) body.cache_prompt = req.cache_prompt;
    if (req.cache_persist !== undefined) body.cache_persist = req.cache_persist;
    if (req.reasoning) {
      // OpenAI-style reasoning control plus the template kwargs llama-server-compatible routes read.
      body.reasoning_effort = req.reasoning.effort === 'off' ? 'none' : req.reasoning.effort;
      body.chat_template_kwargs = chatTemplateKwargs(req);
      // Without thinking Gufo samples with Qwen's chat preset, whose presence penalty (1.5) spoils
      // whatever has to repeat: JSON keys, ids, quotes.
      if (req.reasoning.effort === 'off') body.presence_penalty = 0;
    }
    return body;
  },
};

/** Gufo model ids per profile (§2.4). */
export const GUFO_MODELS: Partial<Record<EngineProfile, string>> = {
  turbo: 'qwen4-35b-a3b',
  max: 'qwen3.8-flash-next',
};

export const WEIGHT_UPDATES_REQUIRE_STANDARD = 'Weight updates require the standard profile';

/**
 * Environment for `ot-gufo.container`. The flag names Gufo needs live in deploy/engines/gufo.env
 * (Chunk 15, checked against Gufo's docs/server.md at the pinned release); these OT_GUFO_*
 * variables are what that file interpolates:
 *   OT_GUFO_MODEL        Gufo's model id
 *   OT_GUFO_MODEL_PATH   container path of the first weight shard (`--model`, Gufo finds the rest)
 *   OT_GUFO_MMPROJ       container path of the vision projector (`--mmproj`)
 *   OT_GUFO_DRAFT_PATH   DFlash2 drafter (`--dflash-model`), when downloaded
 * The paths come from `gufoModelFiles()` over the manifest the registry wrote, so they always
 * point at the files `modelSourcesFor()` downloaded (under the `/models` mount).
 */
export function gufoEnv(
  profile: EngineProfile,
  o: { port?: number; host?: string; slots?: number; modelPath?: string; mmprojPath?: string; draftPath?: string } = {},
): Record<string, string> {
  const model = GUFO_MODELS[profile];
  if (!model) throw new RangeError(`profile ${profile} does not use Gufo`);
  return {
    OT_GUFO_MODEL: model,
    OT_GUFO_HOST: o.host ?? '0.0.0.0',
    OT_GUFO_PORT: String(o.port ?? PORTS.gufo),
    OT_GUFO_SLOTS: String(o.slots ?? 4),
    ...(o.modelPath ? { OT_GUFO_MODEL_PATH: o.modelPath } : {}),
    ...(o.mmprojPath ? { OT_GUFO_MMPROJ: o.mmprojPath } : {}),
    ...(o.draftPath ? { OT_GUFO_DRAFT_PATH: o.draftPath } : {}),
  };
}

export type GufoEngineOptions = Omit<OpenAIEngineOptions, 'flavor'>;

export function createGufoEngine(o: GufoEngineOptions): ChatEngine & { readonly baseUrl: string } {
  // Gufo refuses a request without the model id it serves.
  const model = o.model ?? GUFO_MODELS[o.config.profile];
  const client = createOpenAICompatClient({ ...o, ...(model ? { model } : {}), flavor: gufoFlavor });
  const log = o.log.child({ engine: 'gufo' });
  /** Set once Gufo answers the slot routes with 404/405/501. */
  let slotsUnsupported = false;

  const unsupportedStatus = (s: number) => s === 404 || s === 405 || s === 501;

  return {
    baseUrl: o.baseUrl,
    chat: client.chat,
    complete: client.complete,
    health: client.health,

    async saveSlot(slot, name) {
      if (slotsUnsupported) return;
      const res = await client.request(`/slots/${slot}?action=save`, {
        method: 'POST',
        body: JSON.stringify({ filename: slotFilename(name) }),
        retries: 0,
      });
      if (res.ok) {
        await res.body?.cancel();
        return;
      }
      const text = await res.text().catch(() => '');
      if (unsupportedStatus(res.status)) {
        slotsUnsupported = true;
        log.info('gufo build has no slot save/restore; relying on its prompt cache', { status: res.status });
        return;
      }
      throw new EngineError('http', `gufo slot ${slot} save failed (${res.status}): ${text}`, { status: res.status });
    },

    async restoreSlot(slot, name) {
      if (slotsUnsupported) return false;
      const res = await client.request(`/slots/${slot}?action=restore`, {
        method: 'POST',
        body: JSON.stringify({ filename: slotFilename(name) }),
        retries: 0,
      });
      if (res.ok) {
        await res.body?.cancel();
        return true;
      }
      await res.text().catch(() => '');
      // 404 is a routine slot-save miss; only 405/501 mean the build has no slot endpoints.
      if (res.status === 405 || res.status === 501) slotsUnsupported = true;
      if (unsupportedStatus(res.status) || res.status === 400) return false;
      throw new EngineError('http', `gufo slot ${slot} restore failed (${res.status})`, { status: res.status });
    },

    async setAdapterScales(scales) {
      if (scales.every((s) => s.scale === 0)) return;
      throw new EngineError('unsupported', `Gufo does not serve LoRA adapters. ${WEIGHT_UPDATES_REQUIRE_STANDARD}.`);
    },
  };
}
