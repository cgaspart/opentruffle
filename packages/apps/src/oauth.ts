import { createHash, randomBytes } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import type { OAuthTokens } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// OAuth 2.1 client for app connections (§4.9 "Remote MCP connectors", A6).
//
// - Authorization code + PKCE (S256 only) for manifest providers and remote MCP servers.
// - MCP 2026-07-28 authorization discovery: protected-resource metadata (RFC 9728, from the
//   401 `WWW-Authenticate: resource_metadata=` hint or the well-known URL), then authorization
//   server metadata (RFC 8414 / OIDC discovery) with issuer validation, resource indicators
//   (RFC 8707) and authorization response issuer validation (RFC 9207).
// - Client identity: a user/manifest-supplied client id, else a client ID metadata document when
//   the AS supports it and can reach us, else dynamic client registration (RFC 7591).
// - Device authorization grant (RFC 8628) for the `device_code` install step.
// ---------------------------------------------------------------------------

export class OAuthError extends Error {
  override name = 'OAuthError';
  constructor(
    message: string,
    /** OAuth error code from the server (`invalid_grant`, `authorization_pending`, …). */
    readonly code?: string,
    readonly status?: number,
    /** Server-supplied retry interval in seconds (e.g. GitHub `slow_down` returns `interval`). */
    readonly intervalSec?: number,
  ) {
    super(message);
  }
}

export interface OAuthHttp {
  fetch: typeof fetch;
  now(): number;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
  /** Allow `http://` loopback URLs (dev mode and local mock servers only). */
  dev?: boolean;
}

export const MAX_OAUTH_RESPONSE_BYTES = 2 * 1024 * 1024;

function isPrivateIpv4(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // Multicast + reserved + broadcast
  return false;
}

function expandIpv6(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  // Convert embedded IPv4 suffix (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups.
  const lastColon = addr.lastIndexOf(':');
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = addr.slice(lastColon + 1);
    if (!isIPv4(v4)) return null;
    const oct = v4.split('.').map(Number);
    const hi = ((oct[0]! << 8) | oct[1]!).toString(16);
    const lo = ((oct[2]! << 8) | oct[3]!).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const parts = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (parts.length !== 8) return null;
  const groups: number[] = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
    groups.push(Number.parseInt(p, 16));
  }
  return groups;
}

function isPrivateIpv6(host: string): boolean {
  const g = expandIpv6(host);
  if (!g) return true;
  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (allZeroPrefix && g[5] === 0xffff) {
    return isPrivateIpv4(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }
  // 64:ff9b::/96 (NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
  }
  // fc00::/7 (ULA)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0 || (g[0]! & 0xff00) === 0xff00) return true;
  // 100::/64 (discard)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  return false;
}

function normalizeHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isLoopbackHost(hostname: string): boolean {
  const h = normalizeHost(hostname);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function isMetadataHost(hostname: string): boolean {
  const h = normalizeHost(hostname);
  if (h === 'metadata.google.internal' || h === 'metadata') return true;
  if (isIPv4(h)) {
    const oct = h.split('.').map(Number);
    return oct[0] === 169 && oct[1] === 254;
  }
  if (isIPv6(h)) {
    const g = expandIpv6(h);
    if (g && g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return g[6]! >> 8 === 169 && (g[6]! & 0xff) === 254;
    }
  }
  return false;
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const h = normalizeHost(hostname);
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata'
  ) {
    return true;
  }
  if (isIPv4(h)) {
    const oct = h.split('.').map(Number);
    return isPrivateIpv4(oct[0]!, oct[1]!, oct[2]!, oct[3]!);
  }
  if (isIPv6(h)) return isPrivateIpv6(h);
  return false;
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

/**
 * Validate an OAuth, device-code, remote MCP, or browser-login URL against XSS (`javascript:`,
 * `data:`, `file:`, `chrome:`), embedded credentials, and SSRF into host/private networks.
 * Requires `https:`, allowing loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]`
 * ONLY when `dev` is true.
 */
export function validateExternalUrl(raw: string, o: { dev?: boolean; label?: string } = {}): URL {
  const label = o.label ?? 'URL';
  if (typeof raw !== 'string' || !raw.trim() || hasControlChar(raw)) {
    throw new OAuthError(`${label} is not a valid URL`);
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new OAuthError(`${label} is not a valid URL`);
  }
  if (u.username || u.password) {
    throw new OAuthError(`${label} must not contain embedded credentials`);
  }
  const dev = o.dev === true;
  if (u.protocol === 'https:') {
    if (isMetadataHost(u.hostname)) {
      throw new OAuthError(`${label} points to a blocked metadata address`);
    }
    if (!dev && isPrivateOrLocalHost(u.hostname)) {
      throw new OAuthError(`${label} cannot target a private or loopback host (${u.hostname})`);
    }
    return u;
  }
  if (u.protocol === 'http:' && dev && isLoopbackHost(u.hostname)) {
    return u;
  }
  throw new OAuthError(`${label} must use https:// (got ${u.protocol})`);
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
  [k: string]: unknown;
}

export interface AuthServerMetadata {
  issuer: string;
  authorization_endpoint?: string;
  token_endpoint: string;
  registration_endpoint?: string;
  device_authorization_endpoint?: string;
  code_challenge_methods_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  scopes_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
  client_id_metadata_document_supported?: boolean;
  [k: string]: unknown;
}

export interface ClientCredentials {
  client_id: string;
  client_secret?: string;
  /** Raw DCR response, kept for the record. */
  registration?: unknown;
}

/**
 * Everything needed to start, finish and later refresh an authorization; persisted (minus the
 * verifier) in the connection's vault record under `client.registration`.
 */
export interface OAuthPlan {
  authorizeUrl: string;
  tokenUrl: string;
  issuer?: string;
  /** RFC 9207: the AS promises an `iss` parameter on the redirect. */
  issParameterSupported: boolean;
  client: ClientCredentials;
  scopes: string[];
  /** RFC 8707 resource indicator (the MCP server's canonical URL). */
  resource?: string;
  extraParams?: Record<string, string>;
  tokenAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post';
}

// --- PKCE ------------------------------------------------------------------------------

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallenge(verifier) };
}

export const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');

export const randomState = () => randomBytes(24).toString('base64url');

// --- HTTP helpers ------------------------------------------------------------------------

export async function readBoundedText(res: Response, maxBytes = MAX_OAUTH_RESPONSE_BYTES): Promise<string> {
  const cl = res.headers.get('content-length');
  if (cl !== null) {
    const n = Number(cl);
    if (Number.isFinite(n) && n > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new OAuthError(`response body exceeds ${maxBytes} bytes`);
    }
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new OAuthError(`response body exceeds ${maxBytes} bytes`);
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new OAuthError(`response body exceeds ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

const MAX_REDIRECTS = 3;

async function request(http: OAuthHttp, url: string, init: RequestInit = {}): Promise<Response> {
  const initial = validateExternalUrl(url, { dev: http.dev });
  const mode = init.redirect ?? 'follow';
  const method = (init.method ?? 'GET').toUpperCase();
  const forbidRedirect = mode === 'error' || (method !== 'GET' && method !== 'HEAD');
  let current = initial;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const signal = AbortSignal.timeout(http.timeoutMs ?? 15_000);
    let res: Response;
    try {
      res = await http.fetch(current.href, {
        ...init,
        signal,
        redirect: forbidRedirect ? 'error' : 'manual',
      });
    } catch (err) {
      throw new OAuthError(`cannot reach ${current.origin}: ${(err as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (forbidRedirect) {
        throw new OAuthError(`redirects are not allowed for ${method} ${current.origin}`);
      }
      if (!loc || hop === MAX_REDIRECTS) {
        throw new OAuthError(`too many or invalid redirects from ${current.origin}`);
      }
      let next: URL;
      try {
        next = new URL(loc, current);
      } catch {
        throw new OAuthError(`invalid redirect URL from ${current.origin}`);
      }
      validateExternalUrl(next.href, { dev: http.dev, label: 'redirect URL' });
      if (current.protocol === 'https:' && next.protocol !== 'https:') {
        throw new OAuthError('refusing https to http redirect downgrade');
      }
      current = next;
      continue;
    }
    return res;
  }
  throw new OAuthError(`too many redirects from ${initial.origin}`);
}

async function getJson<T>(http: OAuthHttp, url: string): Promise<{ status: number; body: T | null }> {
  const res = await request(http, url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    await res.body?.cancel();
    return { status: res.status, body: null };
  }
  const text = await readBoundedText(res);
  try {
    return { status: res.status, body: JSON.parse(text) as T };
  } catch {
    throw new OAuthError(`${url} did not return JSON`);
  }
}

/** Parse `WWW-Authenticate: Bearer resource_metadata="…", scope="…", error="…"`. */
export function parseWwwAuthenticate(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const re = /([a-zA-Z_][\w-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  for (let m = re.exec(header); m; m = re.exec(header)) {
    out[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
  }
  return out;
}

const trimSlash = (p: string) => (p === '/' ? '' : p.replace(/\/+$/, ''));

// --- discovery -----------------------------------------------------------------------

/** RFC 9728 well-known URLs for a resource: path-inserted first, then the origin root. */
export function protectedResourceMetadataUrls(resourceUrl: string): string[] {
  const u = new URL(resourceUrl);
  const path = trimSlash(u.pathname);
  const urls = [`${u.origin}/.well-known/oauth-protected-resource${path}`];
  if (path) urls.push(`${u.origin}/.well-known/oauth-protected-resource`);
  return urls;
}

/** RFC 8414 + OIDC discovery URLs for an issuer, in the order the MCP spec prescribes. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = trimSlash(u.pathname);
  if (!path) {
    return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  }
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
  ];
}

/**
 * The canonical resource URI for an MCP server (RFC 8707, MCP authorization §"Canonical Server
 * URI"): no fragment, lower-case scheme and host, and no trailing slash.
 */
export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = '';
  return u.href.replace(/\/+$/, '');
}

/** Whether `resource` (from PRM) covers `serverUrl` (same origin, path prefix). */
export function resourceCovers(resource: string, serverUrl: string): boolean {
  const r = new URL(resource);
  const s = new URL(serverUrl);
  if (r.origin !== s.origin) return false;
  const rp = trimSlash(r.pathname);
  const sp = trimSlash(s.pathname);
  return sp === rp || sp.startsWith(`${rp}/`) || rp === '';
}

export interface ResourceDiscovery {
  /** The resource indicator to request tokens for. */
  resource: string;
  prm: ProtectedResourceMetadata | null;
  /** Authorization server issuer. */
  issuer: string;
  /** Scope hinted by the 401 challenge (preferred over scopes_supported). */
  challengeScope?: string;
}

/**
 * Discover how to authorize against an MCP server: probe it unauthenticated, read the
 * protected-resource metadata, pick its authorization server.
 */
export async function discoverResource(mcpUrl: string, http: OAuthHttp): Promise<ResourceDiscovery> {
  const mcpParsed = validateExternalUrl(mcpUrl, { dev: http.dev, label: 'MCP URL' });
  let hintUrl: string | undefined;
  let challengeScope: string | undefined;
  const probe = await request(http, mcpParsed.href, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'opentruffle', version: '1' },
      },
    }),
  });
  await probe.body?.cancel();
  if (probe.status === 401 || probe.status === 403) {
    const params = parseWwwAuthenticate(probe.headers.get('www-authenticate'));
    if (params.resource_metadata) {
      const hintParsed = validateExternalUrl(params.resource_metadata, {
        dev: http.dev,
        label: 'resource_metadata',
      });
      if (mcpParsed.protocol === 'https:' && hintParsed.protocol !== 'https:') {
        throw new OAuthError('resource_metadata must use https:// for an https:// MCP server');
      }
      hintUrl = hintParsed.href;
    }
    challengeScope = params.scope;
  }
  const candidates = hintUrl ? [hintUrl] : protectedResourceMetadataUrls(mcpUrl);
  let prm: ProtectedResourceMetadata | null = null;
  for (const url of candidates) {
    const r = await getJson<ProtectedResourceMetadata>(http, url);
    if (r.body) {
      prm = r.body;
      break;
    }
  }
  const canonical = canonicalResource(mcpUrl);
  if (prm) {
    if (typeof prm.resource !== 'string' || !resourceCovers(prm.resource, mcpUrl)) {
      throw new OAuthError(`protected resource metadata names a different resource (${String(prm.resource)})`);
    }
    const issuer = prm.authorization_servers?.[0];
    if (!issuer) throw new OAuthError('protected resource metadata lists no authorization server');
    validateExternalUrl(issuer, { dev: http.dev, label: 'authorization_servers[0]' });
    return { resource: prm.resource, prm, issuer, ...(challengeScope ? { challengeScope } : {}) };
  }
  // Pre-2025-06 servers: the MCP server's origin is the authorization server.
  return {
    resource: canonical,
    prm: null,
    issuer: mcpParsed.origin,
    ...(challengeScope ? { challengeScope } : {}),
  };
}

/** Fetch and validate authorization server metadata (issuer must match exactly, RFC 8414 §3.3). */
export async function fetchAuthServerMetadata(issuer: string, http: OAuthHttp): Promise<AuthServerMetadata> {
  validateExternalUrl(issuer, { dev: http.dev, label: 'issuer' });
  for (const url of authServerMetadataUrls(issuer)) {
    const r = await getJson<AuthServerMetadata>(http, url);
    if (!r.body) continue;
    const meta = r.body;
    if (meta.issuer !== issuer && meta.issuer !== trimSlash(issuer)) {
      throw new OAuthError(`authorization server metadata issuer ${meta.issuer} does not match ${issuer}`);
    }
    if (!meta.token_endpoint) throw new OAuthError('authorization server metadata has no token_endpoint');
    validateExternalUrl(meta.token_endpoint, { dev: http.dev, label: 'token_endpoint' });
    if (meta.authorization_endpoint) {
      validateExternalUrl(meta.authorization_endpoint, { dev: http.dev, label: 'authorization_endpoint' });
    }
    if (meta.registration_endpoint) {
      validateExternalUrl(meta.registration_endpoint, { dev: http.dev, label: 'registration_endpoint' });
    }
    if (meta.device_authorization_endpoint) {
      validateExternalUrl(meta.device_authorization_endpoint, {
        dev: http.dev,
        label: 'device_authorization_endpoint',
      });
    }
    return meta;
  }
  throw new OAuthError(`no authorization server metadata found for ${issuer}`);
}

/** Path of the client ID metadata document under the box's public base URL. */
export const CLIENT_METADATA_PATH = '/api/oauth/client-metadata.json';

/**
 * Host suffixes an authorization server on the internet cannot reach: LAN names, and tailnet
 * names (`tailscale serve`, which remote access uses, is private to the tailnet; Funnel users opt
 * in with OT_OAUTH_CLIENT_METADATA_URL=on, set by `install.sh --oauth-client-metadata on`).
 */
const UNREACHABLE_SUFFIXES = ['.lan', '.home', '.home.arpa', '.intranet', '.corp', '.private', '.ts.net', '.onion'];

/**
 * The client ID metadata document URL to advertise (A6, MCP 2026-07-28 "client ID metadata
 * document where the authorization server can reach us"): `<public_url>/api/oauth/client-metadata.json`
 * when the box has an https public URL on a host the internet can resolve, else null (DCR or a
 * user-supplied client id are used instead).
 */
export function clientMetadataUrlFor(
  publicUrl: string | undefined | null,
  o: { reachable?: boolean } = {},
): string | null {
  if (!publicUrl?.trim()) return null;
  let u: URL;
  try {
    u = new URL(publicUrl.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return null;
  const host = normalizeHost(u.hostname);
  if (!host.includes('.') && !isIPv6(host)) return null;
  if (isLoopbackHost(host) || isMetadataHost(host) || isPrivateOrLocalHost(host)) return null;
  // `reachable`: the owner says the internet reaches this name (Tailscale Funnel on `.ts.net`).
  if (!o.reachable && UNREACHABLE_SUFFIXES.some((s) => host.endsWith(s))) return null;
  const base = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  return `${base}${CLIENT_METADATA_PATH}`;
}

/** Whether a redirect URI is safe to publish in a public OAuth client metadata document. */
export function isPublicRedirectUri(uri: string | undefined | null): boolean {
  if (!uri?.trim()) return false;
  let u: URL;
  try {
    u = new URL(uri.trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return false;
  const host = normalizeHost(u.hostname);
  if (!host.includes('.') && !isIPv6(host)) return false;
  if (isLoopbackHost(host) || isMetadataHost(host) || isPrivateOrLocalHost(host)) return false;
  // Never advertise LAN-only suffixes (`.ts.net` is permitted when Funnel metadata is enabled).
  const LAN_ONLY = ['.lan', '.home', '.home.arpa', '.intranet', '.corp', '.private', '.onion'];
  if (LAN_ONLY.some((s) => host.endsWith(s))) return false;
  return true;
}

/**
 * The client ID metadata URL core uses, from `OT_OAUTH_CLIENT_METADATA_URL` (written to
 * /etc/opentruffle/core.env by `install.sh --oauth-client-metadata`), else `configured` (the
 * `server.oauth_client_metadata` config key):
 *   unset or `auto`  derived from `server.public_url` when it looks internet-reachable
 *   `on`             derived from `server.public_url` even on a tailnet name (Tailscale Funnel)
 *   `off`            no document (dynamic client registration or a user-supplied client id)
 *   an https URL     published at that address (must have a non-root path, no query/fragment;
 *                    an invalid explicit override fails closed to null, never falling back).
 */
export function resolveClientMetadataUrl(
  publicUrl: string | undefined | null,
  env: Record<string, string | undefined> = {},
  configured?: string | null,
): string | null {
  const raw = env.OT_OAUTH_CLIENT_METADATA_URL?.trim() || configured?.trim();
  if (raw) {
    if (/^(off|false|0|no|none)$/i.test(raw)) return null;
    if (/^(on|true|1|yes)$/i.test(raw)) return clientMetadataUrlFor(publicUrl, { reachable: true });
    if (/^auto$/i.test(raw)) return clientMetadataUrlFor(publicUrl);
    try {
      const u = validateExternalUrl(raw, { label: 'OT_OAUTH_CLIENT_METADATA_URL' });
      // RFC OAuth Client ID Metadata Document: https URL with a non-root path and no query/fragment.
      if (u.protocol !== 'https:' || u.pathname === '/' || u.search || u.hash) return null;
      return u.href;
    } catch {
      // Fail closed on an invalid explicit override.
      return null;
    }
  }
  return clientMetadataUrlFor(publicUrl);
}

export interface ClientIdentityOptions {
  redirectUri: string;
  clientName: string;
  /** Manifest- or user-supplied credentials win. */
  supplied?: ClientCredentials;
  /** Our client ID metadata document URL, when the AS can reach it (publicly served over https). */
  clientMetadataUrl?: string;
  scopes?: string[];
}

/** Pick (or register) the client identity for an authorization server. */
export async function resolveClient(
  meta: AuthServerMetadata,
  o: ClientIdentityOptions,
  http: OAuthHttp,
): Promise<ClientCredentials> {
  if (o.supplied?.client_id) return o.supplied;
  if (o.clientMetadataUrl && meta.client_id_metadata_document_supported) return { client_id: o.clientMetadataUrl };
  if (!meta.registration_endpoint) {
    throw new OAuthError(
      'this authorization server needs a client id (no dynamic registration offered)',
      'client_id_required',
    );
  }
  validateExternalUrl(meta.registration_endpoint, { dev: http.dev, label: 'registration_endpoint' });
  const res = await request(http, meta.registration_endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: o.clientName,
      redirect_uris: [o.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(o.scopes?.length ? { scope: o.scopes.join(' ') } : {}),
    }),
  });
  const text = await readBoundedText(res);
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = null;
  }
  if (!res.ok || !body || typeof body.client_id !== 'string') {
    throw new OAuthError(
      `client registration failed (${res.status})${body?.error ? `: ${String(body.error)}` : ''}`,
      typeof body?.error === 'string' ? body.error : 'registration_failed',
      res.status,
    );
  }
  return {
    client_id: body.client_id,
    ...(typeof body.client_secret === 'string' ? { client_secret: body.client_secret } : {}),
    registration: body,
  };
}

export function tokenAuthMethod(
  meta: Pick<AuthServerMetadata, 'token_endpoint_auth_methods_supported'> | null,
  client: ClientCredentials,
): OAuthPlan['tokenAuthMethod'] {
  if (!client.client_secret) return 'none';
  const supported = meta?.token_endpoint_auth_methods_supported;
  if (supported && !supported.includes('client_secret_basic') && supported.includes('client_secret_post')) {
    return 'client_secret_post';
  }
  return 'client_secret_basic';
}

/** Plan for a remote MCP server (full discovery). */
export async function planForMcpServer(
  mcpUrl: string,
  o: Omit<ClientIdentityOptions, 'scopes'> & { scopes?: string[] },
  http: OAuthHttp,
): Promise<OAuthPlan> {
  const d = await discoverResource(mcpUrl, http);
  const meta = await fetchAuthServerMetadata(d.issuer, http);
  return planFromMetadata(
    meta,
    { ...o, resource: d.resource, scopes: o.scopes?.length ? o.scopes : scopesFrom(d) },
    http,
  );
}

function scopesFrom(d: ResourceDiscovery): string[] {
  if (d.challengeScope) return d.challengeScope.split(/\s+/).filter(Boolean);
  return d.prm?.scopes_supported ?? [];
}

/** Plan from discovered (or issuer-configured) authorization server metadata. */
export async function planFromMetadata(
  meta: AuthServerMetadata,
  o: ClientIdentityOptions & { resource?: string; extraParams?: Record<string, string> },
  http: OAuthHttp,
): Promise<OAuthPlan> {
  if (!meta.authorization_endpoint) throw new OAuthError('authorization server has no authorization_endpoint');
  validateExternalUrl(meta.authorization_endpoint, { dev: http.dev, label: 'authorization_endpoint' });
  validateExternalUrl(meta.token_endpoint, { dev: http.dev, label: 'token_endpoint' });
  const methods = meta.code_challenge_methods_supported;
  // MCP authorization: refuse servers that do not advertise S256 PKCE support.
  if (!methods?.includes('S256')) throw new OAuthError('authorization server does not support PKCE S256');
  const client = await resolveClient(meta, o, http);
  return {
    authorizeUrl: meta.authorization_endpoint,
    tokenUrl: meta.token_endpoint,
    issuer: meta.issuer,
    issParameterSupported: meta.authorization_response_iss_parameter_supported === true,
    client,
    scopes: o.scopes ?? [],
    ...(o.resource ? { resource: o.resource } : {}),
    ...(o.extraParams ? { extraParams: o.extraParams } : {}),
    tokenAuthMethod: tokenAuthMethod(meta, client),
  };
}

/** Plan for a manifest provider with explicit endpoints (no discovery). */
export function planFromEndpoints(o: {
  authorizeUrl: string;
  tokenUrl: string;
  client: ClientCredentials;
  scopes: string[];
  extraParams?: Record<string, string>;
  issuer?: string;
  dev?: boolean;
}): OAuthPlan {
  validateExternalUrl(o.authorizeUrl, { dev: o.dev, label: 'authorizeUrl' });
  validateExternalUrl(o.tokenUrl, { dev: o.dev, label: 'tokenUrl' });
  return {
    authorizeUrl: o.authorizeUrl,
    tokenUrl: o.tokenUrl,
    ...(o.issuer ? { issuer: o.issuer } : {}),
    issParameterSupported: false,
    client: o.client,
    scopes: o.scopes,
    ...(o.extraParams ? { extraParams: o.extraParams } : {}),
    tokenAuthMethod: tokenAuthMethod(null, o.client),
  };
}

// --- authorization request / response --------------------------------------------------

export function buildAuthorizeUrl(
  plan: OAuthPlan,
  o: { state: string; challenge: string; redirectUri: string; dev?: boolean },
): string {
  const u = validateExternalUrl(plan.authorizeUrl, { dev: o.dev, label: 'authorizeUrl' });
  const p = u.searchParams;
  for (const [k, v] of Object.entries(plan.extraParams ?? {})) p.set(k, v);
  p.set('response_type', 'code');
  p.set('client_id', plan.client.client_id);
  p.set('redirect_uri', o.redirectUri);
  if (plan.scopes.length) p.set('scope', plan.scopes.join(' '));
  p.set('state', o.state);
  p.set('code_challenge', o.challenge);
  p.set('code_challenge_method', 'S256');
  if (plan.resource) p.set('resource', plan.resource);
  return u.toString();
}

/** RFC 9207 authorization response issuer identification. */
export function validateResponseIssuer(
  plan: Pick<OAuthPlan, 'issuer' | 'issParameterSupported'>,
  iss: string | undefined,
): void {
  if (iss === undefined) {
    if (plan.issParameterSupported)
      throw new OAuthError('authorization response is missing the iss parameter', 'invalid_issuer');
    return;
  }
  if (plan.issuer && iss !== plan.issuer) {
    throw new OAuthError(`authorization response came from ${iss}, expected ${plan.issuer}`, 'invalid_issuer');
  }
}

// --- token endpoint ------------------------------------------------------------------------

function clientAuth(
  plan: Pick<OAuthPlan, 'client' | 'tokenAuthMethod'>,
  form: URLSearchParams,
): Record<string, string> {
  const { client_id, client_secret } = plan.client;
  if (plan.tokenAuthMethod === 'client_secret_basic' && client_secret) {
    const enc = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');
    return { authorization: `Basic ${Buffer.from(`${enc(client_id)}:${enc(client_secret)}`).toString('base64')}` };
  }
  form.set('client_id', client_id);
  if (plan.tokenAuthMethod === 'client_secret_post' && client_secret) form.set('client_secret', client_secret);
  return {};
}

function parseOAuthResponseBody(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Some providers (GitHub) answer form-encoded unless asked otherwise.
    if (text.includes('=')) return Object.fromEntries(new URLSearchParams(text));
  }
  return null;
}

async function tokenRequest(
  plan: Pick<OAuthPlan, 'tokenUrl' | 'client' | 'tokenAuthMethod' | 'issuer'>,
  form: URLSearchParams,
  http: OAuthHttp,
  previous?: OAuthTokens,
): Promise<OAuthTokens> {
  validateExternalUrl(plan.tokenUrl, { dev: http.dev, label: 'tokenUrl' });
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
    ...clientAuth(plan, form),
  };
  const res = await request(http, plan.tokenUrl, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: form.toString(),
  });
  const text = await readBoundedText(res);
  const body = parseOAuthResponseBody(text);
  if (!res.ok || !body || typeof body.access_token !== 'string') {
    const code = typeof body?.error === 'string' ? body.error : undefined;
    const desc = typeof body?.error_description === 'string' ? `: ${body.error_description}` : '';
    const rawInterval =
      typeof body?.interval === 'number' || typeof body?.interval === 'string' ? Number(body.interval) : Number.NaN;
    const intervalSec = Number.isFinite(rawInterval) && rawInterval > 0 ? rawInterval : undefined;
    throw new OAuthError(
      `token request failed (${res.status}${code ? ` ${code}` : ''})${desc}`,
      code,
      res.status,
      intervalSec,
    );
  }
  const expiresIn = Number(body.expires_in);
  const tokens: OAuthTokens = {
    access_token: body.access_token,
    token_type: typeof body.token_type === 'string' ? body.token_type : 'Bearer',
    ...(typeof body.refresh_token === 'string'
      ? { refresh_token: body.refresh_token }
      : previous?.refresh_token
        ? { refresh_token: previous.refresh_token }
        : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expires_at: http.now() + Math.floor(expiresIn * 1000) } : {}),
    ...(typeof body.scope === 'string' ? { scope: body.scope } : previous?.scope ? { scope: previous.scope } : {}),
    ...(plan.issuer ? { issuer: plan.issuer } : {}),
  };
  return tokens;
}

export function exchangeCode(
  plan: OAuthPlan,
  o: { code: string; verifier: string; redirectUri: string },
  http: OAuthHttp,
): Promise<OAuthTokens> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: o.code,
    redirect_uri: o.redirectUri,
    code_verifier: o.verifier,
  });
  if (plan.resource) form.set('resource', plan.resource);
  return tokenRequest(plan, form, http);
}

export function refreshTokens(
  plan: Pick<OAuthPlan, 'tokenUrl' | 'client' | 'tokenAuthMethod' | 'issuer' | 'resource'>,
  tokens: OAuthTokens,
  http: OAuthHttp,
): Promise<OAuthTokens> {
  if (!tokens.refresh_token) throw new OAuthError('no refresh token', 'invalid_grant');
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
  if (plan.resource) form.set('resource', plan.resource);
  return tokenRequest(plan, form, http, tokens);
}

/** True when the access token is missing or expires within `skewMs`. */
export const tokenExpired = (t: OAuthTokens | undefined, now: number, skewMs = 60_000) =>
  !t?.access_token || (t.expires_at !== undefined && t.expires_at - skewMs <= now);

// --- device authorization grant (RFC 8628) -----------------------------------------

export interface DeviceAuthorization {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_at: number;
  interval_ms: number;
}

export async function startDeviceAuthorization(
  o: { url: string; clientId: string; scopes: string[] },
  http: OAuthHttp,
): Promise<DeviceAuthorization> {
  validateExternalUrl(o.url, { dev: http.dev, label: 'device_authorization_url' });
  const form = new URLSearchParams({ client_id: o.clientId });
  if (o.scopes.length) form.set('scope', o.scopes.join(' '));
  const res = await request(http, o.url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const text = await readBoundedText(res);
  const body = parseOAuthResponseBody(text);
  if (!res.ok || !body || typeof body.device_code !== 'string' || typeof body.user_code !== 'string') {
    const code = typeof body?.error === 'string' ? body.error : undefined;
    const desc = typeof body?.error_description === 'string' ? `: ${body.error_description}` : '';
    throw new OAuthError(
      `device authorization failed (${res.status}${code ? ` ${code}` : ''})${desc}`,
      code,
      res.status,
    );
  }
  const verification = (body.verification_uri ?? body.verification_url) as string | undefined;
  if (!verification) throw new OAuthError('device authorization response has no verification_uri');
  validateExternalUrl(verification, { dev: http.dev, label: 'verification_uri' });
  if (typeof body.verification_uri_complete === 'string') {
    validateExternalUrl(body.verification_uri_complete, { dev: http.dev, label: 'verification_uri_complete' });
  }
  return {
    device_code: body.device_code,
    user_code: body.user_code,
    verification_uri: verification,
    ...(typeof body.verification_uri_complete === 'string'
      ? { verification_uri_complete: body.verification_uri_complete }
      : {}),
    // RFC 8628 defaults, and bounds on what the server sends: a missing, non-numeric or huge value
    // must not turn into a poll timer that fires at once or a code that never expires.
    expires_at: http.now() + boundedSeconds(body.expires_in, 900, 1, 86_400) * 1000,
    interval_ms: boundedSeconds(body.interval, 5, 1, 600) * 1000,
  };
}

/** A positive number of seconds from a server response, kept inside [min, max]; otherwise `fallback`. */
function boundedSeconds(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(max, Math.max(min, n)) : fallback;
}

export type DevicePollResult =
  | OAuthTokens
  | { pending: true; slowDown: boolean; intervalSec?: number }
  | { expired: true };

/**
 * One poll of the token endpoint. Returns tokens, `{pending:true}` (with a longer interval on
 * `slow_down`, carrying any server-supplied `intervalSec`), or `{expired:true}` on `expired_token`;
 * throws on denial or other errors.
 */
export async function pollDeviceToken(
  o: { tokenUrl: string; clientId: string; deviceCode: string },
  http: OAuthHttp,
): Promise<DevicePollResult> {
  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: o.deviceCode,
  });
  try {
    return await tokenRequest(
      { tokenUrl: o.tokenUrl, client: { client_id: o.clientId }, tokenAuthMethod: 'none' },
      form,
      http,
    );
  } catch (err) {
    if (err instanceof OAuthError) {
      if (err.code === 'authorization_pending' || err.code === 'slow_down') {
        return {
          pending: true,
          slowDown: err.code === 'slow_down',
          ...(err.code === 'slow_down' && err.intervalSec !== undefined ? { intervalSec: err.intervalSec } : {}),
        };
      }
      if (err.code === 'expired_token') {
        return { expired: true };
      }
    }
    throw err;
  }
}
