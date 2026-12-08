import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------------------------------------------------------------------------
// `ot.kv` (§4.10): a small JSON key-value store private to one tool, kept as a file next to the
// tool (`tools/<name>/kv.json`). Writes are atomic (temp file + rename) and serialised per file.
// ---------------------------------------------------------------------------

export const KV_LIMITS = {
  maxKeyLength: 256,
  /** Whole store, serialised. */
  maxBytes: 1024 * 1024,
  maxKeys: 10_000,
} as const;

export class KvError extends Error {
  override name = 'KvError';
}

export interface KvStore {
  get(key: string): { found: boolean; value?: unknown };
  set(key: string, value: unknown): void;
  delete(key: string): boolean;
  keys(): string[];
}

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key.length === 0) throw new KvError('key must be a non-empty string');
  if (key.length > KV_LIMITS.maxKeyLength) throw new KvError(`key longer than ${KV_LIMITS.maxKeyLength} characters`);
}

export function createFileKv(path: string): KvStore {
  const load = (): Record<string, unknown> => {
    if (!existsSync(path)) return {};
    try {
      const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const save = (data: Record<string, unknown>) => {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > KV_LIMITS.maxBytes) {
      throw new KvError(`the tool's key-value store would exceed ${KV_LIMITS.maxBytes} bytes`);
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  };
  return {
    get(key) {
      checkKey(key);
      const data = load();
      return Object.hasOwn(data, key) ? { found: true, value: data[key] } : { found: false };
    },
    set(key, value) {
      checkKey(key);
      if (value === undefined) throw new KvError('value must be JSON (got undefined)');
      let json: string;
      try {
        json = JSON.stringify(value);
      } catch (err) {
        throw new KvError(`value is not JSON-serialisable: ${(err as Error).message}`);
      }
      const data = load();
      if (!Object.hasOwn(data, key) && Object.keys(data).length >= KV_LIMITS.maxKeys) {
        throw new KvError(`too many keys (limit ${KV_LIMITS.maxKeys})`);
      }
      data[key] = JSON.parse(json) as unknown;
      save(data);
    },
    delete(key) {
      checkKey(key);
      const data = load();
      if (!Object.hasOwn(data, key)) return false;
      delete data[key];
      save(data);
      return true;
    },
    keys: () => Object.keys(load()).sort(),
  };
}
