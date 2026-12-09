import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ApiKeyScope, PORTS, type RouteResponse } from '@opentruffle/shared';
import { type Args, bool, type Command, list, str } from '../command.js';
import type { Ctx } from '../context.js';
import { readCredentialsLenient, removeCredentials, writeCredentials } from '../credentials.js';
import { ApiCallError, CliError, EXIT, errorMessage, UsageError } from '../exit.js';
import type { ApiClient } from '../http/client.js';

/**
 * Connecting the CLI to a box (§3.2, §3.4). `ot login` signs in with the passphrase once, mints an
 * API key (Settings → API keys lists it as "ot CLI (<host>)"), stores it in
 * ~/.config/opentruffle/cli.json (0600) and signs the temporary session out again: the CLI never
 * keeps the passphrase or a browser session.
 */

export const DEFAULT_LOGIN_SCOPES: ApiKeyScope[] = ['api', 'admin', 'infer', 'mcp'];

/**
 * Turn what the user typed into core's URL: a full URL is kept; `host:port` and bare hosts become
 * the LAN address (`https://host:7443`), except loopback, which is core's plain-HTTP port.
 */
export function normalizeBoxUrl(input: string): string {
  const s = input.trim().replace(/\/+$/, '');
  if (!s) throw new UsageError('empty URL');
  if (/^(https?:\/\/|unix:)/i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s))
    throw new UsageError(`unsupported URL scheme in "${input}" (use http, https or unix:)`);
  const m = /^(\[[^\]]+\]|[^:/]+)(?::(\d+))?$/.exec(s);
  if (!m) throw new UsageError(`not a host or URL: "${input}"`);
  const host = m[1]!;
  const port = m[2] ? Number(m[2]) : undefined;
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(host);
  if (port === PORTS.core || (loopback && port === undefined)) return `http://${host}:${port ?? PORTS.core}`;
  return `https://${host}:${port ?? PORTS.lan}`;
}

/**
 * Hosts the box's local CA can have signed: mDNS `.local` names, loopback and private (RFC 1918,
 * CGNAT/tailnet, link-local, ULA) addresses. Public names (e.g. `*.ts.net`) use public CAs.
 */
export function isLanHost(host: string): boolean {
  const h = host
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost')) return true;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return (
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (h.includes(':')) return h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  return false;
}

/**
 * The LAN CA when the CLI runs on the box itself: next to the configured certificate, else
 * `/etc/opentruffle/tls/ca.crt` (the file core's `lan_ca_sha256` is computed from).
 */
export function boxCaFile(ctx: Ctx): string | undefined {
  const c = ctx.configLenient();
  const candidates = [
    c.lan.cert_file ? join(dirname(c.lan.cert_file), 'ca.crt') : undefined,
    '/etc/opentruffle/tls/ca.crt',
  ]
    .filter((f): f is string => Boolean(f))
    .map((f) => join(ctx.deps.sysRoot, f));
  return candidates.find((f) => existsSync(f));
}

/** SHA-256 of the box's LAN CA read from disk (on the box, no login needed); null elsewhere. */
export function localCaSha256(ctx: Ctx): string | null {
  const file = boxCaFile(ctx);
  if (!file) return null;
  try {
    return caFingerprint(readFileSync(file));
  } catch {
    return null;
  }
}

/** On the box itself, the LAN CA for a LAN https URL (see boxCaFile). */
function localCaFile(ctx: Ctx, url: string): string | undefined {
  if (!url.startsWith('https://')) return undefined;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return undefined;
  }
  if (!isLanHost(host)) return undefined;
  return boxCaFile(ctx);
}

function readCa(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    throw new CliError(`cannot read the CA certificate ${file}: ${errorMessage(err)}`, EXIT.usage);
  }
}

interface Target {
  url: string;
  caFile: string | undefined;
}

function resolveTarget(ctx: Ctx, a: Args, positional?: string): Target {
  const raw = positional ?? ctx.opts.url ?? ctx.env.OT_URL;
  let url: string;
  if (raw) {
    url = normalizeBoxUrl(raw);
  } else {
    try {
      url = ctx.baseUrl();
    } catch {
      // Corrupt cli.json must not prevent `ot login` recovery: fall back to config/loopback.
      const c = ctx.configLenient();
      const host = c.server.host === '0.0.0.0' || c.server.host === '::' ? '127.0.0.1' : c.server.host;
      url = `http://${host.includes(':') ? `[${host}]` : host}:${c.server.port ?? PORTS.core}`;
    }
  }
  const explicitCa = ctx.opts.ca ?? str(a, 'ca') ?? ctx.env.OT_CA_FILE;
  const caFile = explicitCa ? resolve(ctx.deps.cwd, explicitCa) : localCaFile(ctx, url);
  return { url, caFile };
}

function anonClient(ctx: Ctx, t: Target): ApiClient {
  return ctx.client({ auth: false, baseUrl: t.url, ...(t.caFile ? { ca: readCa(t.caFile) } : {}) });
}

/** SHA-256 of a certificate's DER encoding, lowercase hex (RemoteStatus.lan_ca_sha256). */
export function caFingerprint(pem: string | Buffer): string {
  return createHash('sha256').update(new X509Certificate(pem).raw).digest('hex');
}

/** `AB:CD:…`, `ab cd …` or plain hex → lowercase hex. */
export function normalizeFingerprint(s: string): string {
  return s
    .replace(/^sha256[:=]/i, '')
    .replace(/[\s:]/g, '')
    .toLowerCase();
}

/** Lowercase hex → `AB:CD:…`, the way Settings → Remote and `ot status` show it. */
export const prettyFingerprint = (hex: string) => (hex.match(/.{2}/g) ?? []).join(':').toUpperCase();

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;

/**
 * Check what `GET /system/lan/ca.crt` sent before it can be pinned: exactly one PEM block, a
 * certificate, marked as a CA. Anything more is refused: a CA file (and the https agent's `ca`
 * option) trusts every certificate in it, while the fingerprint covers only the first, so a
 * response with the box's CA followed by another would otherwise pin both. Returns the
 * certificate re-encoded from its DER (what gets saved) and its SHA-256.
 */
export function parseFetchedCa(pem: string, from = 'the box'): { cert: string; fp: string } {
  const blocks = [...pem.matchAll(PEM_BLOCK)];
  const rest = pem.replace(PEM_BLOCK, '').trim();
  if (blocks.length === 0) throw new CliError(`${from} did not send a valid CA certificate`, EXIT.auth);
  if (blocks.length > 1 || rest !== '' || pem.split('-----BEGIN ').length - 1 !== 1) {
    throw new CliError(
      `${from} sent more than one certificate (or other data) where one CA certificate was expected: not trusting it`,
      EXIT.auth,
    );
  }
  if (blocks[0]![1] !== 'CERTIFICATE') {
    throw new CliError(`${from} did not send a valid CA certificate`, EXIT.auth);
  }
  let x509: X509Certificate;
  try {
    x509 = new X509Certificate(blocks[0]![0]);
  } catch {
    throw new CliError(`${from} did not send a valid CA certificate`, EXIT.auth);
  }
  if (!x509.ca) throw new CliError(`${from} sent a certificate that is not a certificate authority`, EXIT.auth);
  return { cert: x509.toString(), fp: createHash('sha256').update(x509.raw).digest('hex') };
}

/**
 * Trust on first use for the LAN CA: fetch the box's public `GET /system/lan/ca.crt` over an
 * unverified connection (it is only a certificate), then pin it only when its SHA-256 matches
 * `--ca-fingerprint` (Settings → Remote and `ot status` on the box show it) or, with `--fetch-ca`
 * on a terminal, the person confirms the fingerprint shown. Only that one certificate is kept,
 * next to the credentials file (see parseFetchedCa).
 */
async function bootstrapCa(ctx: Ctx, a: Args, t: Target): Promise<Target> {
  const expected = str(a, 'ca-fingerprint');
  let pem: string;
  try {
    const raw = (await ctx
      .client({ auth: false, baseUrl: t.url, insecure: true })
      .call('GET /system/lan/ca.crt', { timeoutMs: 15_000 })) as unknown as Buffer;
    pem = Buffer.from(raw).toString('utf8');
  } catch (err) {
    throw new CliError(`cannot fetch the box's certificate authority: ${errorMessage(err)}`, EXIT.auth);
  }
  const { cert, fp } = parseFetchedCa(pem, t.url);
  if (expected) {
    if (normalizeFingerprint(expected) !== fp) {
      throw new CliError(
        `the box's certificate authority has fingerprint ${prettyFingerprint(fp)}, not the one given: not trusting it`,
        EXIT.auth,
      );
    }
  } else {
    const answer = await ctx.io.prompt(
      `The box's certificate authority has the SHA-256 fingerprint\n  ${prettyFingerprint(fp)}\n` +
        'Compare it with Settings → Remote → Home network on a device that is already signed in, or with ' +
        '`ot status` run on the box. Trust it? [y/N] ',
    );
    if (answer === null) throw new UsageError('no terminal to confirm the certificate: pass --ca-fingerprint <sha256>');
    if (!/^y(es)?$/i.test(answer.trim())) throw new CliError('certificate not trusted', EXIT.auth);
  }
  const host = new URL(t.url).hostname.replace(/[^\w.-]/g, '_');
  const file = join(dirname(ctx.credentialsFile()), `ca-${host}.crt`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // Only the certificate that was fingerprinted: never anything else the response carried.
  writeFileSync(file, cert, { mode: 0o600 });
  if (!ctx.json) ctx.err(`trusting the box's certificate authority (saved to ${file})`);
  return { url: t.url, caFile: file };
}

async function probe(ctx: Ctx, t: Target, a?: Args): Promise<{ status: AuthStatusOut; target: Target }> {
  const expectedFp = a ? str(a, 'ca-fingerprint') : undefined;
  const fetchCa = a ? bool(a, 'fetch-ca') : false;
  // Whenever --ca-fingerprint is explicitly provided, ALWAYS verify the CA fingerprint BEFORE
  // probing or sending credentials, even if OS/public roots or a local CA would otherwise succeed.
  if (expectedFp) {
    if (!t.url.startsWith('https://')) {
      throw new UsageError('--ca-fingerprint requires an https:// URL');
    }
    const explicitCa = ctx.opts.ca ?? (a ? str(a, 'ca') : undefined) ?? ctx.env.OT_CA_FILE;
    if (explicitCa && t.caFile) {
      const { fp } = parseFetchedCa(readCa(t.caFile), t.caFile);
      if (normalizeFingerprint(expectedFp) !== fp) {
        throw new CliError(
          `the CA certificate in ${t.caFile} has fingerprint ${prettyFingerprint(fp)}, not the one given: not trusting it`,
          EXIT.auth,
        );
      }
      return { status: await anonClient(ctx, t).call('GET /auth/status', { timeoutMs: 15_000 }), target: t };
    }
    const trusted = await bootstrapCa(ctx, a!, { url: t.url, caFile: undefined });
    return {
      status: await anonClient(ctx, trusted).call('GET /auth/status', { timeoutMs: 15_000 }),
      target: trusted,
    };
  }
  if (fetchCa && t.url.startsWith('https://') && !t.caFile) {
    const trusted = await bootstrapCa(ctx, a!, t);
    return {
      status: await anonClient(ctx, trusted).call('GET /auth/status', { timeoutMs: 15_000 }),
      target: trusted,
    };
  }
  try {
    return { status: await anonClient(ctx, t).call('GET /auth/status', { timeoutMs: 15_000 }), target: t };
  } catch (err) {
    if (err instanceof CliError && err.exitCode === EXIT.auth && !t.caFile && t.url.startsWith('https://')) {
      if (a && fetchCa) {
        const trusted = await bootstrapCa(ctx, a, t);
        return {
          status: await anonClient(ctx, trusted).call('GET /auth/status', { timeoutMs: 15_000 }),
          target: trusted,
        };
      }
      throw new CliError(
        `${errorMessage(err)}\nThe box uses its own certificate authority on the LAN. Pass --ca-fingerprint <sha256> ` +
          '(shown in Settings → Remote, and by `ot status` on the box) or --fetch-ca to fetch and confirm it, or copy /etc/opentruffle/tls/ca.crt ' +
          'from the box and pass it with --ca <file>.',
        EXIT.auth,
      );
    }
    throw err;
  }
}

type AuthStatusOut = RouteResponse<'GET /auth/status'>;

async function passphrase(ctx: Ctx, a: Args): Promise<string> {
  if (bool(a, 'passphrase-stdin')) {
    const p = (await ctx.io.readStdin()).replace(/\r?\n$/, '');
    if (!p) throw new UsageError('no passphrase on stdin');
    return p;
  }
  if (ctx.env.OT_PASSPHRASE) return ctx.env.OT_PASSPHRASE;
  const p = await ctx.io.promptSecret('Passphrase: ');
  if (p === null) {
    throw new UsageError(
      'no terminal to ask for the passphrase: use --passphrase-stdin, OT_PASSPHRASE or --api-key-stdin',
    );
  }
  if (!p) throw new UsageError('empty passphrase');
  return p;
}

/**
 * What to tell someone who signs in over plain HTTP to another machine: the passphrase and the API
 * key would cross the network unencrypted. Null for https, a unix socket and loopback.
 */
export function plaintextWarning(url: string): string | null {
  if (!/^http:\/\//i.test(url)) return null;
  let host: string;
  try {
    host = new URL(url).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '');
  } catch {
    return null;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)) {
    return null;
  }
  return (
    `${url} is not encrypted: the passphrase and the API key cross the network in clear text. ` +
    `Use the box's https:// address (port ${PORTS.lan}) unless the path to it is already encrypted (an SSH tunnel, a VPN).`
  );
}

/** Sign in, mint a key and store it. Shared by `ot login` and `ot connect`. */
async function login(ctx: Ctx, a: Args, target: Target): Promise<number> {
  // Before anything is sent or asked for, so the passphrase is not typed into a clear-text sign-in unawares.
  const plain = plaintextWarning(target.url);
  if (plain) ctx.err(`! ${plain}`);
  const probed = await probe(ctx, target, a);
  const status = probed.status;
  const t = probed.target;
  const file = ctx.credentialsFile();
  const scopesRaw = list(a, 'scope');
  const scopes = scopesRaw.length
    ? scopesRaw.map((s) => {
        const p = ApiKeyScope.safeParse(s);
        if (!p.success) throw new UsageError(`unknown scope "${s}" (one of ${ApiKeyScope.options.join(', ')})`);
        return p.data;
      })
    : DEFAULT_LOGIN_SCOPES;

  if (bool(a, 'api-key-stdin')) {
    const key = (await ctx.io.readStdin()).trim();
    if (!key) throw new UsageError('no API key on stdin');
    const client = ctx.client({ baseUrl: t.url, apiKey: key, ...(t.caFile ? { ca: readCa(t.caFile) } : {}) });
    const s = await client.call('GET /auth/status');
    if (!s.authenticated) throw new CliError(`${t.url} did not accept that API key`, EXIT.auth);
    writeCredentials(file, {
      url: t.url,
      api_key: key,
      ...(t.caFile ? { ca_file: t.caFile } : {}),
      created_at: ctx.deps.now(),
    });
    if (ctx.json) ctx.printJson({ ok: true, url: t.url, credentials: file, key_id: null });
    else ctx.out(`logged in to ${t.url} (key stored in ${file})`);
    return EXIT.ok;
  }

  if (!status.setup_complete) {
    throw new CliError(`${t.url} is not set up yet: open it in a browser and finish onboarding first`);
  }
  const secret = await passphrase(ctx, a);
  const client = anonClient(ctx, t);
  const deviceName = str(a, 'device-name') ?? `ot CLI on ${ctx.deps.hostname}`;
  let tempDeviceId: string | undefined;
  try {
    // `return_token`: the session token in the body, so the CLI needs no cookie jar (an older core
    // ignores the flag and only sets the cookie, which is still read).
    const r = await client.call('POST /auth/login', {
      body: { passphrase: secret, device_name: deviceName.slice(0, 100), return_token: true },
    });
    tempDeviceId = r.session?.device_id;
    if (r.token) client.useSessionToken(r.token);
  } catch (err) {
    if (err instanceof ApiCallError && err.status === 401) throw new CliError('wrong passphrase', EXIT.auth);
    throw err;
  }
  if (!client.sessionCookie) throw new CliError(`${t.url} accepted the passphrase but returned no session`);
  let created: Awaited<ReturnType<typeof client.call<'POST /api-keys'>>>;
  try {
    created = await client.call('POST /api-keys', {
      body: { label: `ot CLI (${ctx.deps.hostname})`.slice(0, 100), scopes },
    });
  } finally {
    // Clean up both the temporary device row and session created only to mint the key.
    if (tempDeviceId) {
      await client.call('DELETE /devices/:id', { params: { id: tempDeviceId } }).catch(() => undefined);
    }
    await client.call('POST /auth/logout').catch(() => undefined);
  }
  // Ignore a corrupt cli.json so `ot login` can always recover and save the newly minted key.
  const previous = readCredentialsLenient(file);
  writeCredentials(file, {
    url: t.url,
    api_key: created.key,
    key_id: created.id,
    ...(t.caFile ? { ca_file: t.caFile } : {}),
    created_at: ctx.deps.now(),
  });
  let sameBox = false;
  if (previous?.key_id) {
    try {
      sameBox = normalizeBoxUrl(previous.url).toLowerCase() === t.url.toLowerCase();
    } catch {
      sameBox = previous.url.trim().replace(/\/+$/, '').toLowerCase() === t.url.toLowerCase();
    }
  }
  if (previous?.key_id && sameBox) {
    // Replace the key a previous login minted on the same box.
    await ctx
      .client({ baseUrl: t.url, apiKey: created.key, ...(t.caFile ? { ca: readCa(t.caFile) } : {}) })
      .call('DELETE /api-keys/:id', { params: { id: previous.key_id } })
      .catch(() => undefined);
  }
  if (ctx.json) {
    ctx.printJson({ ok: true, url: t.url, credentials: file, key_id: created.id, scopes: created.scopes });
  } else {
    ctx.out(`logged in to ${t.url}`);
    ctx.out(`API key ${created.prefix}… (${created.scopes.join(', ')}) stored in ${file}`);
  }
  return EXIT.ok;
}

const loginOptions = {
  'ca-fingerprint': {
    type: 'string',
    value: '<sha256>',
    description:
      "trust the box's LAN certificate authority when its SHA-256 matches (Settings → Remote, or `ot status` on the box)",
  },
  'fetch-ca': {
    type: 'boolean',
    description: "fetch the box's LAN certificate authority and confirm its fingerprint on the terminal",
  },
  'api-key-stdin': { type: 'boolean', description: 'read an existing API key from stdin instead of signing in' },
  'passphrase-stdin': { type: 'boolean', description: 'read the passphrase from stdin (or set OT_PASSPHRASE)' },
  'device-name': { type: 'string', value: '<name>', description: 'name for the sign-in in Settings → Devices' },
  scope: {
    type: 'string',
    multiple: true,
    value: '<scope>',
    description: `scopes of the minted key (default ${DEFAULT_LOGIN_SCOPES.join(', ')})`,
  },
} as const;

export const loginCommand: Command = {
  name: 'login',
  summary: 'sign in to a box and store an API key for the CLI',
  usage: '[url]',
  maxPositionals: 1,
  description: `Signs in with the passphrase once, creates an API key and keeps only the key
(in ~/.config/opentruffle/cli.json, mode 0600). Without a URL: --url, $OT_URL, the box you
logged in to before, or core on this machine (http://127.0.0.1:7300).

Examples:
  ot login                                   # on the box
  ot login https://opentruffle.local:7443 --ca ca.crt
  echo "$KEY" | ot login https://box.tail1234.ts.net --api-key-stdin`,
  options: { ...loginOptions },
  async run(ctx, a) {
    return login(ctx, a, resolveTarget(ctx, a, a.positionals[0]));
  },
};

export const connectCommand: Command = {
  name: 'connect',
  summary: 'connect to a box by host name or URL (as found by `ot scan`)',
  usage: '<host|url>',
  maxPositionals: 1,
  description: `A bare host means the LAN address https://<host>:7443, trusted with the box's local CA
(--ca, or found automatically when you run this on the box). Then signs in like \`ot login\`.

Examples:
  ot connect opentruffle.local --ca ~/Downloads/opentruffle-ca.crt
  ot connect box.tail1234.ts.net:443`,
  options: { ...loginOptions },
  async run(ctx, a) {
    const host = a.positionals[0];
    if (!host) throw new UsageError('missing host or URL (find boxes with `ot scan`)');
    return login(ctx, a, resolveTarget(ctx, a, host));
  },
};

export const logoutCommand: Command = {
  name: 'logout',
  summary: 'revoke the CLI key and forget the box',
  maxPositionals: 0,
  options: { 'keep-key': { type: 'boolean', description: 'forget the key locally without revoking it' } },
  async run(ctx, a) {
    const file = ctx.credentialsFile();
    const creds = ctx.credentials();
    if (!creds) {
      if (ctx.json) ctx.printJson({ ok: true, logged_in: false });
      else ctx.out('not logged in');
      return EXIT.ok;
    }
    let revoked = false;
    let warning: string | null = null;
    if (creds.key_id && !bool(a, 'keep-key')) {
      try {
        await ctx
          .client({
            baseUrl: creds.url,
            apiKey: creds.api_key,
            ...(creds.ca_file ? { ca: readCa(creds.ca_file) } : {}),
          })
          .call('DELETE /api-keys/:id', { params: { id: creds.key_id }, timeoutMs: 15_000 });
        revoked = true;
      } catch (err) {
        warning = `could not revoke the key on ${creds.url} (${errorMessage(err)}); revoke it in Settings → API keys`;
      }
    }
    removeCredentials(file);
    if (ctx.json) ctx.printJson({ ok: true, url: creds.url, revoked, warning });
    else {
      if (warning) ctx.err(`! ${warning}`);
      ctx.out(`logged out of ${creds.url}${revoked ? ' (key revoked)' : ''}`);
    }
    return EXIT.ok;
  },
};

export const whoamiCommand: Command = {
  name: 'whoami',
  summary: 'which box the CLI talks to, and whether its key works',
  maxPositionals: 0,
  async run(ctx) {
    const url = ctx.baseUrl();
    const key = ctx.apiKey();
    const creds = ctx.credentials();
    const source = ctx.opts.apiKey
      ? '--api-key'
      : ctx.env.OT_API_KEY
        ? 'OT_API_KEY'
        : key
          ? ctx.credentialsFile()
          : null;
    if (!key) {
      // Nothing to check against the box: say so without needing it to be reachable.
      if (ctx.json)
        ctx.printJson({
          url,
          setup_complete: null,
          authenticated: false,
          key_source: null,
          key_prefix: null,
          key_id: null,
        });
      else ctx.out(`box       ${url}\nkey       none (run \`ot login\`)`);
      return EXIT.auth;
    }
    const status = await ctx.client({ auth: false }).call('GET /auth/status', { timeoutMs: 15_000 });
    const result = {
      url,
      setup_complete: status.setup_complete,
      authenticated: status.authenticated,
      key_source: source,
      key_prefix: `${key.slice(0, 8)}…`,
      key_id: creds?.api_key === key ? (creds.key_id ?? null) : null,
    };
    if (ctx.json) ctx.printJson(result);
    else {
      ctx.out(`box       ${url}${status.setup_complete ? '' : ' (not set up yet)'}`);
      ctx.out(`key       ${result.key_prefix} from ${source}`);
      ctx.out(`signed in ${status.authenticated ? 'yes' : 'no'}`);
    }
    return status.authenticated ? EXIT.ok : EXIT.auth;
  },
};
