import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { envOverrides, loadConfig } from '@opentruffle/kernel';
import { type OtConfig, OtConfig as OtConfigSchema, PORTS } from '@opentruffle/shared';
import { credentialsPath, readCredentials, readCredentialsLenient, type StoredCredentials } from './credentials.js';
import { CliError, EXIT } from './exit.js';
import { ApiClient } from './http/client.js';
import type { Transport, TransportOptions } from './http/transport.js';
import { type InterruptHub, type Io, nodeIo } from './io.js';

/** Result of running an external command. */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type CommandRunner = (
  cmd: string,
  args: string[],
  o?: { timeoutMs?: number; input?: string },
) => Promise<CommandResult>;

/** Run a command without a shell, capturing output (never throws for a non-zero exit). */
export const execRunner: CommandRunner = (cmd, args, o = {}) =>
  new Promise((resolve) => {
    const child = execFile(
      cmd,
      args,
      { timeout: o.timeoutMs ?? 120_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
        const code = !e ? 0 : typeof e.code === 'number' ? e.code : e.code === 'ENOENT' ? 127 : 1;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr || (e && !stdout ? e.message : '')) });
      },
    );
    if (o.input !== undefined) child.stdin?.end(o.input);
  });

/** Everything a command touches outside its own logic; tests replace any of it. */
export interface CliDeps {
  io: Io;
  env: Record<string, string | undefined>;
  cwd: string;
  interrupts: InterruptHub;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  run: CommandRunner;
  fetch: typeof fetch;
  hostname: string;
  /** Effective uid (null where unsupported). */
  uid: number | null;
  /** Root for /sys and /run reads (tests point it at a fixture tree). */
  sysRoot: string;
  version: string;
  transport?: (baseUrl: string, o: TransportOptions) => Transport;
  /** Hooks for the commands that compose other packages (tests inject fakes). */
  hooks?: Record<string, unknown>;
}

export interface GlobalOptions {
  url?: string;
  apiKey?: string;
  json?: boolean;
  config?: string;
  ca?: string;
  verbose?: boolean;
}

export const SERVICE_USER = 'opentruffle';

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('aborted', 'AbortError'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new DOMException('aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function defaultDeps(interrupts: InterruptHub, version: string): CliDeps {
  return {
    io: nodeIo(),
    env: process.env,
    cwd: process.cwd(),
    interrupts,
    now: () => Date.now(),
    sleep,
    run: execRunner,
    fetch: globalThis.fetch,
    hostname: hostname(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    sysRoot: '/',
    version,
  };
}

const normalizeUrl = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase();

/** Per-invocation state: resolved options, config, credentials and the API client. */
export class Ctx {
  private cachedConfig: OtConfig | undefined;
  private cachedCreds: StoredCredentials | null | undefined;

  constructor(
    readonly deps: CliDeps,
    readonly opts: GlobalOptions,
  ) {}

  get io(): Io {
    return this.deps.io;
  }
  get env(): Record<string, string | undefined> {
    return this.deps.env;
  }
  get json(): boolean {
    return Boolean(this.opts.json);
  }
  get interactive(): boolean {
    return this.deps.io.stdinIsTTY;
  }

  out(line = ''): void {
    this.deps.io.stdout.write(`${line}\n`);
  }
  err(line = ''): void {
    this.deps.io.stderr.write(`${line}\n`);
  }
  /** Print a JSON document on stdout (the `--json` contract: exactly one document per command). */
  printJson(value: unknown): void {
    this.deps.io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  }
  verbose(line: string): void {
    if (this.opts.verbose) this.err(line);
  }

  /** opentruffle.toml (`--config`, `$OT_CONFIG`, /etc/opentruffle/opentruffle.toml), strictly. */
  config(): OtConfig {
    if (!this.cachedConfig) {
      try {
        this.cachedConfig = loadConfig({
          ...(this.opts.config ? { path: this.opts.config } : {}),
          env: this.env,
        });
      } catch (err) {
        throw new CliError(`cannot load the configuration: ${(err as Error).message}`);
      }
    }
    return this.cachedConfig;
  }

  /** The configuration, or defaults plus environment overrides when the file cannot be read. */
  configLenient(): OtConfig {
    try {
      return this.config();
    } catch {
      return OtConfigSchema.parse(envOverrides(this.env));
    }
  }

  credentialsFile(): string {
    return credentialsPath(this.env);
  }

  credentials(): StoredCredentials | null {
    if (this.cachedCreds === undefined) this.cachedCreds = readCredentials(this.credentialsFile());
    return this.cachedCreds;
  }

  /** Core's URL: --url, $OT_URL, the logged-in box, then opentruffle.toml's [server]. */
  baseUrl(): string {
    const explicit = this.opts.url ?? this.env.OT_URL;
    if (explicit) return explicit;
    const creds = this.credentials();
    if (creds) return creds.url;
    const c = this.configLenient();
    const host = c.server.host === '0.0.0.0' || c.server.host === '::' ? '127.0.0.1' : c.server.host;
    return `http://${host.includes(':') ? `[${host}]` : host}:${c.server.port ?? PORTS.core}`;
  }

  /**
   * The API key: --api-key, $OT_API_KEY, then the stored one, but only for the URL it was minted
   * for (a key is never sent to another host).
   */
  apiKey(): string | undefined {
    const explicit = this.opts.apiKey ?? this.env.OT_API_KEY;
    if (explicit) return explicit;
    const creds = this.credentials();
    if (!creds) return undefined;
    return normalizeUrl(creds.url) === normalizeUrl(this.baseUrl()) ? creds.api_key : undefined;
  }

  private caPem(baseUrl: string): string | undefined {
    const explicit = this.opts.ca ?? this.env.OT_CA_FILE;
    let file = explicit;
    if (!file && baseUrl.startsWith('https://')) {
      const creds = this.cachedCreds !== undefined ? this.cachedCreds : readCredentialsLenient(this.credentialsFile());
      if (creds && normalizeUrl(creds.url) === normalizeUrl(baseUrl)) file = creds.ca_file;
    }
    if (!file) return undefined;
    try {
      return readFileSync(file, 'utf8');
    } catch (err) {
      throw new CliError(`cannot read the CA certificate ${file}: ${(err as Error).message}`, EXIT.usage);
    }
  }

  /** A client for core. With `auth` (the default) a missing API key is exit 3 with a hint. */
  client(o: { auth?: boolean; baseUrl?: string; apiKey?: string; ca?: string; insecure?: boolean } = {}): ApiClient {
    const baseUrl = o.baseUrl ?? this.baseUrl();
    const apiKey = o.apiKey ?? (o.baseUrl ? undefined : this.apiKey());
    if (o.auth !== false && !apiKey) {
      throw new CliError(
        `not logged in to ${baseUrl}: run \`ot login\` (or set OT_API_KEY to an API key from Settings → API keys)`,
        EXIT.auth,
      );
    }
    const ca = o.ca ?? this.caPem(baseUrl);
    // An insecure client never carries credentials (see TransportOptions.insecure).
    if (o.insecure && (apiKey || o.auth !== false)) throw new CliError('an unverified connection cannot authenticate');
    const transportOpts = { ...(ca ? { ca } : {}), ...(o.insecure ? { insecure: true } : {}) };
    return new ApiClient({
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...transportOpts,
      ...(this.deps.transport ? { transport: this.deps.transport(baseUrl, transportOpts) } : {}),
      userAgent: `ot-cli/${this.deps.version}`,
    });
  }

  hook<T>(name: string): T | undefined {
    return this.deps.hooks?.[name] as T | undefined;
  }
}
