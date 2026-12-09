import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------------------------------------------------------------------------
// `ot.kv` (§4.10): a small JSON key-value store private to one tool, kept outside the container's
// `/tool` mount (`<toolsDir>/.kv/<name>.json`). Writes are atomic (temp file + rename) and check
// size before deserialising and refuse to resurrect a deleted tool.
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

export interface FileKvOptions {
  /** Optional liveness predicate: refuses writes when the owning tool was deleted (MD-12). */
  exists?: () => boolean;
  /** Optional legacy `<toolsDir>/<name>/kv.json` path migrated once on first access. */
  legacyPath?: string;
}

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || key.length === 0) throw new KvError('key must be a non-empty string');
  if (key.length > KV_LIMITS.maxKeyLength) throw new KvError(`key longer than ${KV_LIMITS.maxKeyLength} characters`);
}

function toNullProtoMap(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function createFileKv(path: string, o: FileKvOptions = {}): KvStore {
  let migrated = false;
  const maybeMigrateLegacy = () => {
    if (migrated || !o.legacyPath || o.legacyPath === path || existsSync(path)) {
      migrated = true;
      return;
    }
    migrated = true;
    try {
      const st = lstatSync(o.legacyPath);
      if (!st.isFile() || st.size > KV_LIMITS.maxBytes * 2) return;
      const raw = readFileSync(o.legacyPath, 'utf8');
      const data = toNullProtoMap(JSON.parse(raw));
      const text = JSON.stringify(data);
      if (Buffer.byteLength(text) > KV_LIMITS.maxBytes) return;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, path);
      rmSync(o.legacyPath, { force: true });
    } catch {
      // Ignore missing or unreadable legacy kv.json
    }
  };

  const load = (): Record<string, unknown> => {
    maybeMigrateLegacy();
    if (!existsSync(path)) return Object.create(null) as Record<string, unknown>;
    try {
      const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      return toNullProtoMap(v);
    } catch {
      return Object.create(null) as Record<string, unknown>;
    }
  };
  const save = (data: Record<string, unknown>) => {
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text) > KV_LIMITS.maxBytes) {
      throw new KvError(`the tool's key-value store would exceed ${KV_LIMITS.maxBytes} bytes`);
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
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
      if (o.exists && !o.exists()) {
        throw new KvError('cannot write key-value store: tool has been deleted');
      }
      if (value === undefined) throw new KvError('value must be JSON (got undefined)');
      let json: string;
      try {
        json = JSON.stringify(value);
      } catch (err) {
        throw new KvError(`value is not JSON-serialisable: ${(err as Error).message}`);
      }
      if (Buffer.byteLength(json) > KV_LIMITS.maxBytes) {
        throw new KvError(`the tool's key-value store would exceed ${KV_LIMITS.maxBytes} bytes`);
      }
      const data = load();
      if (!Object.hasOwn(data, key) && Object.keys(data).length >= KV_LIMITS.maxKeys) {
        throw new KvError(`too many keys (limit ${KV_LIMITS.maxKeys})`);
      }
      Object.defineProperty(data, key, {
        value: JSON.parse(json) as unknown,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      save(data);
    },
    delete(key) {
      checkKey(key);
      if (o.exists && !o.exists()) {
        throw new KvError('cannot modify key-value store: tool has been deleted');
      }
      const data = load();
      if (!Object.hasOwn(data, key)) return false;
      delete data[key];
      save(data);
      return true;
    },
    keys: () => Object.keys(load()).sort(),
  };
}
