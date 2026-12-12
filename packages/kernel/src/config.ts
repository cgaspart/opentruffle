import { existsSync, readFileSync } from 'node:fs';
import { OtConfig, type OtConfigInput, PATHS } from '@opentruffle/shared';
import { parse as parseToml } from 'smol-toml';
import { z } from 'zod';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface LoadConfigOptions {
  /** Path to opentruffle.toml. Default: $OT_CONFIG, then /etc/opentruffle/opentruffle.toml if it exists. */
  path?: string;
  env?: Record<string, string | undefined>;
  /** Highest-precedence overrides (tests, CLI flags). */
  overrides?: OtConfigInput;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Deep-merge plain objects; arrays and scalars from `b` replace `a`. */
export function deepMerge(a: Obj, b: Obj): Obj {
  const out: Obj = { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (v === undefined) continue;
    out[k] = isObj(v) && isObj(out[k]) ? deepMerge(out[k] as Obj, v) : v;
  }
  return out;
}

/** Environment overrides (dev and tests). */
export function envOverrides(env: Record<string, string | undefined>): Obj {
  const o: Obj = {};
  const set = (path: string[], value: unknown) => {
    let cur = o;
    for (const p of path.slice(0, -1)) {
      if (!isObj(cur[p])) cur[p] = {};
      cur = cur[p] as Obj;
    }
    cur[path[path.length - 1]!] = value;
  };
  if (env.OT_HARDWARE) set(['hardware'], env.OT_HARDWARE);
  if (env.OT_PROFILE) set(['profile'], env.OT_PROFILE);
  if (env.OT_DATA_DIR) set(['data_dir'], env.OT_DATA_DIR);
  if (env.OT_LOG_LEVEL) set(['log_level'], env.OT_LOG_LEVEL);
  if (env.OT_DEV) set(['dev'], env.OT_DEV === '1' || env.OT_DEV === 'true');
  if (env.OT_HOST) set(['server', 'host'], env.OT_HOST);
  if (env.OT_PORT) set(['server', 'port'], Number(env.OT_PORT));
  if (env.OT_PUBLIC_URL) set(['server', 'public_url'], env.OT_PUBLIC_URL);
  if (env.OT_ENGINE_URL) set(['engines', 'core_url'], env.OT_ENGINE_URL);
  if (env.OT_EMBED_URL) set(['engines', 'embed_url'], env.OT_EMBED_URL);
  if (env.OT_SUPERVISOR) set(['engines', 'supervisor'], env.OT_SUPERVISOR);
  return o;
}

/** Parse TOML text into a validated config (no env). */
export function parseConfig(toml: string, source = '<string>'): OtConfig {
  let raw: unknown;
  try {
    raw = parseToml(toml);
  } catch (err) {
    throw new ConfigError(`invalid TOML in ${source}: ${(err as Error).message}`);
  }
  return validate(raw, source);
}

function validate(raw: unknown, source: string): OtConfig {
  const r = OtConfig.safeParse(raw);
  if (!r.success) throw new ConfigError(`invalid config (${source}):\n${z.prettifyError(r.error)}`);
  return r.data;
}

/** Load opentruffle.toml (§2.3) with env and explicit overrides applied; missing file → defaults. */
export function loadConfig(o: LoadConfigOptions = {}): OtConfig {
  const env = o.env ?? process.env;
  const explicit = o.path ?? env.OT_CONFIG;
  const path = explicit ?? (existsSync(PATHS.configFile) ? PATHS.configFile : undefined);
  let fileObj: Obj = {};
  if (path) {
    if (!existsSync(path)) throw new ConfigError(`config file not found: ${path}`);
    try {
      fileObj = parseToml(readFileSync(path, 'utf8')) as Obj;
    } catch (err) {
      throw new ConfigError(`invalid TOML in ${path}: ${(err as Error).message}`);
    }
  }
  const merged = deepMerge(deepMerge(fileObj, envOverrides(env)), (o.overrides ?? {}) as Obj);
  return validate(merged, path ?? 'defaults');
}
