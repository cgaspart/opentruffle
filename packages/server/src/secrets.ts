import type { Vault } from '@opentruffle/shared';

/**
 * Secrets that Settings stores in the vault on behalf of other packages. Each key names one field
 * of one vault record (`ref`), matching where the consumer reads it:
 *   - frontier (inference/frontier.ts) asks for `frontier.<provider>.api_key`;
 *   - web search (connectors/web) asks for `brave_api_key` / `exa_api_key`;
 *   - notify reads `notify.telegram` {bot_token} and `notify.ntfy` {token | username, password};
 *   - ambient reads `ambient.homeassistant` {url, token}.
 * Connection and browser-profile records are owned by apps/browser and are not reachable here.
 */
export const SECRET_KEYS = {
  'frontier.anthropic.api_key': { ref: 'frontier.anthropic', field: 'api_key' },
  'frontier.openai.api_key': { ref: 'frontier.openai', field: 'api_key' },
  brave_api_key: { ref: 'web_search', field: 'brave_api_key' },
  exa_api_key: { ref: 'web_search', field: 'exa_api_key' },
  'notify.telegram.bot_token': { ref: 'notify.telegram', field: 'bot_token' },
  'notify.ntfy.token': { ref: 'notify.ntfy', field: 'token' },
  'notify.ntfy.username': { ref: 'notify.ntfy', field: 'username' },
  'notify.ntfy.password': { ref: 'notify.ntfy', field: 'password' },
  'ambient.homeassistant.url': { ref: 'ambient.homeassistant', field: 'url' },
  'ambient.homeassistant.token': { ref: 'ambient.homeassistant', field: 'token' },
} as const satisfies Record<string, { ref: string; field: string }>;

export type SecretKey = keyof typeof SECRET_KEYS;
export const isSecretKey = (k: string): k is SecretKey => Object.hasOwn(SECRET_KEYS, k);

/** Vault-backed secret access shared by frontier, web search and the Settings routes. */
export interface Secrets {
  get(key: string): Promise<string | undefined>;
  set(key: SecretKey, value: string): Promise<void>;
  delete(key: SecretKey): Promise<void>;
  /** Which known secrets hold a value (never the values themselves). */
  status(): Promise<{ key: SecretKey; set: boolean }[]>;
}

function locate(key: string): { ref: string; field: string } | null {
  if (isSecretKey(key)) return SECRET_KEYS[key];
  const dot = key.lastIndexOf('.');
  return dot > 0 ? { ref: key.slice(0, dot), field: key.slice(dot + 1) } : null;
}

export function createSecrets(vault: () => Vault | undefined): Secrets {
  // Writes to one record are serialised so two fields set together never lose each other.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };
  const need = () => {
    const v = vault();
    if (!v) throw new Error('the vault is not available');
    return v;
  };
  const read = async (key: string): Promise<string | undefined> => {
    const v = vault();
    const loc = locate(key);
    if (!v || !loc) return undefined;
    try {
      const rec = await v.get(loc.ref);
      const value = rec?.[loc.field];
      if (typeof value === 'string' && value) return value;
      // A record stored as {value} under the full key also counts.
      const flat = await v.get(key);
      return typeof flat?.value === 'string' && flat.value ? flat.value : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    get: read,
    set: (key, value) =>
      serial(async () => {
        const v = need();
        const { ref, field } = SECRET_KEYS[key];
        const rec = (await v.get(ref)) ?? {};
        await v.put(ref, { ...rec, [field]: value });
      }),
    delete: (key) =>
      serial(async () => {
        const v = need();
        const { ref, field } = SECRET_KEYS[key];
        const rec = await v.get(ref);
        if (!rec || !(field in rec)) return;
        const { [field]: _gone, ...rest } = rec;
        if (Object.keys(rest).length === 0) await v.delete(ref);
        else await v.put(ref, rest);
      }),
    async status() {
      const keys = Object.keys(SECRET_KEYS) as SecretKey[];
      return Promise.all(keys.map(async (key) => ({ key, set: (await read(key)) !== undefined })));
    },
  };
}
