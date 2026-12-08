import { createHash, randomBytes } from 'node:crypto';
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
  ) {
    super(message);
  }
}

export interface OAuthHttp {
  fetch: typeof fetch;
  now(): number;
  /** Per-request timeout (default 15 s). */
  timeoutMs?: number;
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

async function request(http: OAuthHttp, url: string, init: RequestInit = {}): Promise<Response> {
  const signal = AbortSignal.timeout(http.timeoutMs ?? 15_000);
  try {
    return await http.fetch(url, { ...init, signal, redirect: init.redirect ?? 'follow' });
  } catch (err) {
    throw new OAuthError(`cannot reach ${new URL(url).origin}: ${(err as Error).message}`);
  }
}

async function getJson<T>(http: OAuthHttp, url: string): Promise<{ status: number; body: T | null }> {
  const res = await request(http, url, { headers: { accept: 'application/json' } });
  if (!res.ok) {
    await res.body?.cancel();
    return { status: res.status, body: null };
  }
  try {
    return { status: res.status, body: (await res.json()) as T };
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
  let hintUrl: string | undefined;
  let challengeScope: string | undefined;
  const probe = await request(http, mcpUrl, {
    method: 'POST',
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
    hintUrl = params.resource_metadata;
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
    return { resource: prm.resource, prm, issuer, ...(challengeScope ? { challengeScope } : {}) };
  }
  // Pre-2025-06 servers: the MCP server's origin is the authorization server.
  return {
    resource: canonical,
    prm: null,
    issuer: new URL(mcpUrl).origin,
    ...(challengeScope ? { challengeScope } : {}),
  };
}

/** Fetch and validate authorization server metadata (issuer must match exactly, RFC 8414 §3.3). */
export async function fetchAuthServerMetadata(issuer: string, http: OAuthHttp): Promise<AuthServerMetadata> {
  for (const url of authServerMetadataUrls(issuer)) {
    const r = await getJson<AuthServerMetadata>(http, url);
    if (!r.body) continue;
    const meta = r.body;
    if (meta.issuer !== issuer && meta.issuer !== trimSlash(issuer)) {
      throw new OAuthError(`authorization server metadata issuer ${meta.issuer} does not match ${issuer}`);
    }
    if (!meta.token_endpoint) throw new OAuthError('authorization server metadata has no token_endpoint');
    return meta;
  }
  throw new OAuthError(`no authorization server metadata found for ${issuer}`);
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
  const res = await request(http, meta.registration_endpoint, {
    method: 'POST',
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
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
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
}): OAuthPlan {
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
  o: { state: string; challenge: string; redirectUri: string },
): string {
  const u = new URL(plan.authorizeUrl);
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

async function tokenRequest(
  plan: Pick<OAuthPlan, 'tokenUrl' | 'client' | 'tokenAuthMethod' | 'issuer'>,
  form: URLSearchParams,
  http: OAuthHttp,
  previous?: OAuthTokens,
): Promise<OAuthTokens> {
  const headers = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
    ...clientAuth(plan, form),
  };
  const res = await request(http, plan.tokenUrl, { method: 'POST', headers, body: form.toString() });
  const text = await res.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Some providers (GitHub) answer form-encoded unless asked otherwise.
    if (text.includes('=')) body = Object.fromEntries(new URLSearchParams(text));
  }
  if (!res.ok || !body || typeof body.access_token !== 'string') {
    const code = typeof body?.error === 'string' ? body.error : undefined;
    const desc = typeof body?.error_description === 'string' ? `: ${body.error_description}` : '';
    throw new OAuthError(`token request failed (${res.status}${code ? ` ${code}` : ''})${desc}`, code, res.status);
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
  const form = new URLSearchParams({ client_id: o.clientId });
  if (o.scopes.length) form.set('scope', o.scopes.join(' '));
  const res = await request(http, o.url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body || typeof body.device_code !== 'string' || typeof body.user_code !== 'string') {
    throw new OAuthError(
      `device authorization failed (${res.status})`,
      typeof body?.error === 'string' ? body.error : undefined,
      res.status,
    );
  }
  const verification = (body.verification_uri ?? body.verification_url) as string | undefined;
  if (!verification) throw new OAuthError('device authorization response has no verification_uri');
  return {
    device_code: body.device_code,
    user_code: body.user_code,
    verification_uri: verification,
    ...(typeof body.verification_uri_complete === 'string'
      ? { verification_uri_complete: body.verification_uri_complete }
      : {}),
    expires_at: http.now() + Number(body.expires_in ?? 900) * 1000,
    interval_ms: Math.max(1, Number(body.interval ?? 5)) * 1000,
  };
}

/**
 * One poll of the token endpoint. Returns tokens, or `{pending:true}` (with a longer interval on
 * `slow_down`); throws on denial or expiry.
 */
export async function pollDeviceToken(
  o: { tokenUrl: string; clientId: string; deviceCode: string },
  http: OAuthHttp,
): Promise<OAuthTokens | { pending: true; slowDown: boolean }> {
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
    if (err instanceof OAuthError && (err.code === 'authorization_pending' || err.code === 'slow_down')) {
      return { pending: true, slowDown: err.code === 'slow_down' };
    }
    throw err;
  }
}
