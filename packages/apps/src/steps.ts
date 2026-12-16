import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, join, sep } from 'node:path';
import type {
  AppManifestParsed,
  AppSource,
  InstallPrompt,
  InstallRequest,
  InstallStepParsed,
  InstallStepType,
  OAuthCallbackQuery,
  OAuthTokens,
} from '@opentruffle/shared';
import { type AppsRuntime, appDataDir, type RunnerKind, type StoredOAuthPlan } from './connections.js';
import { BROWSER_PROFILE_RE, isContainedRelativePath, isSafeValidatorRegex } from './manifest.js';
import {
  buildAuthorizeUrl,
  type ClientCredentials,
  type DevicePollResult,
  exchangeCode,
  fetchAuthServerMetadata,
  OAuthError,
  type OAuthPlan,
  pkcePair,
  planForMcpServer,
  planFromEndpoints,
  planFromMetadata,
  pollDeviceToken,
  randomState,
  startDeviceAuthorization,
  validateExternalUrl,
  validateResponseIssuer,
} from './oauth.js';

// ---------------------------------------------------------------------------
// Install step handlers (A7): text/secret forms, oauth (PKCE), device_code, files,
// browser_login (noVNC), bash and welcome. The installer (installer.ts) drives them.
// ---------------------------------------------------------------------------

/** A unit the user sees as one screen: consecutive text/secret steps form one form. */
export interface StepUnit {
  type: InstallStepType | 'form';
  steps: InstallStepParsed[];
}

export interface SessionState {
  kind: 'install' | 'connection' | 'reconnect';
  request: InstallRequest;
  source: AppSource;
  runner: RunnerKind;
  sourceRef: string;
  imageRef?: string;
  imageDigest?: string | null;
  sourceDir?: string;
  /** What finalize stores as `app_runtime.install_config` (AppRuntimeRow['install_config']). */
  ext: {
    foreground_command?: string[];
    explicit_permission?: boolean;
    update_strategy?: 'catalog' | 'oci' | 'none';
    /** The catalog entry's `unofficial` flag (catalog installs only). */
    unofficial?: boolean;
  };
  label: string;
  units: StepUnit[];
  welcome: string[];
  /** Non-secret answers (text steps). */
  answers: Record<string, string>;
  /** Secret answers (secret steps), stored in the vault on success. */
  secrets: Record<string, string>;
  oauth?: OAuthTokens;
  client?: { client_id: string; client_secret?: string; registration?: StoredOAuthPlan };
  device?: {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_at: number;
    interval_ms: number;
    token_url: string;
    client_id: string;
    expired?: boolean;
    consecutiveErrors?: number;
  };
  /** Public OAuth App Client ID supplied by the user for a device_code step without a built-in client_id. */
  deviceClientId?: string;
  /** OAuth needs a client id the server will not issue us: ask the user for one. */
  needClient?: boolean;
  /** The authorization in flight: PKCE verifier and the client secret of its plan. */
  oauthPending?: { state: string; verifier: string; client_secret?: string };
  /** Git checkout waiting in `<apps>/.checkout/` until the install finishes. */
  staging?: string;
  log: string[];
  appExisted: boolean;
}

/** The parts of a session's state that are credentials: kept in the vault, never in SQLite. */
export const SESSION_SECRET_FIELDS = ['secrets', 'oauth', 'client', 'device', 'oauthPending'] as const;
export type SessionSecrets = Pick<SessionState, (typeof SESSION_SECRET_FIELDS)[number]>;

/** Split a session state into what may be stored in the DB and what belongs in the vault. */
export function splitState(st: SessionState): { public: SessionState; secret: Partial<SessionSecrets> } {
  const pub = { ...st, secrets: {} } as SessionState;
  const secret: Record<string, unknown> = {};
  for (const k of SESSION_SECRET_FIELDS) {
    if (k === 'secrets') {
      if (Object.keys(st.secrets ?? {}).length) secret.secrets = st.secrets;
      continue;
    }
    if (st[k] !== undefined) secret[k] = st[k];
    delete (pub as unknown as Record<string, unknown>)[k];
  }
  return { public: pub, secret: secret as Partial<SessionSecrets> };
}

export const hasSecrets = (s: Partial<SessionSecrets>) => Object.keys(s).length > 0;

export interface StepEnv {
  rt: AppsRuntime;
  sessionId: string;
  appId: string;
  connectionId: string | null;
  manifest: AppManifestParsed;
  state: SessionState;
  progress(line: string): void;
  /** Ask the installer to call `answer(env, unit, input)` later (device-code polling). */
  wakeLater(ms: number, input: Record<string, unknown>): void;
}

export type StepOutcome = { kind: 'prompt'; prompt: InstallPrompt; error?: string } | { kind: 'done' };

/** A problem the user can fix by answering again (shown as the session error, status stays awaiting_user). */
export class StepInputError extends Error {
  override name = 'StepInputError';
  constructor(
    message: string,
    readonly prompt?: InstallPrompt,
  ) {
    super(message);
  }
}

export interface StepHandler {
  enter(env: StepEnv, unit: StepUnit): Promise<StepOutcome>;
  answer(env: StepEnv, unit: StepUnit, input: Record<string, unknown>): Promise<StepOutcome>;
}

/** Group a step list into units; welcome steps are collected for the final screen. */
export function planUnits(steps: InstallStepParsed[]): { units: StepUnit[]; welcome: string[] } {
  const units: StepUnit[] = [];
  const welcome: string[] = [];
  for (const s of steps) {
    if (s.type === 'welcome') {
      welcome.push(s.markdown);
      continue;
    }
    const isField = s.type === 'text' || s.type === 'secret';
    const last = units.at(-1);
    if (isField && last?.type === 'form') last.steps.push(s);
    else units.push({ type: isField ? 'form' : s.type, steps: [s] });
  }
  return { units, welcome };
}

const prompt = (p: InstallPrompt): StepOutcome => ({ kind: 'prompt', prompt: p });
const done: StepOutcome = { kind: 'done' };
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

// --- form (text + secret) ----------------------------------------------------------------

function formPrompt(unit: StepUnit, keepSecretsOptional = false): InstallPrompt {
  return {
    type: 'form',
    fields: unit.steps.map((s) => {
      if (s.type === 'text') {
        return {
          id: s.id,
          label: s.label,
          secret: false,
          ...(s.placeholder ? { placeholder: s.placeholder } : {}),
          ...(s.help ? { help: s.help } : {}),
          ...(s.optional ? { optional: true } : {}),
        };
      }
      const sec = s as Extract<InstallStepParsed, { type: 'secret' }>;
      return {
        id: sec.id,
        label: sec.label,
        secret: true,
        ...(sec.help ? { help: sec.help } : {}),
        ...(keepSecretsOptional ? { optional: true } : {}),
      };
    }),
  };
}

const formHandler: StepHandler = {
  async enter(env, unit) {
    // On reconnect, text answers are kept; secrets may be left blank to keep the stored value.
    return prompt(formPrompt(unit, env.state.kind === 'reconnect'));
  },
  async answer(env, unit, input) {
    const errors: string[] = [];
    const answers: Record<string, string> = {};
    const secrets: Record<string, string> = {};
    for (const s of unit.steps) {
      const value = str(input[s.id]).trim();
      if (s.type === 'text') {
        if (!value) {
          if (!s.optional) errors.push(`${s.label} is required`);
          continue;
        }
        if (s.validator) {
          if (!isSafeValidatorRegex(s.validator) || value.length > 4096 || !new RegExp(s.validator).test(value)) {
            errors.push(`${s.label} is not valid`);
            continue;
          }
        }
        answers[s.id] = value;
      } else if (s.type === 'secret') {
        if (!value) {
          if (env.state.kind !== 'reconnect') errors.push(`${s.label} is required`);
          continue;
        }
        secrets[s.id] = value;
      }
    }
    if (errors.length) throw new StepInputError(errors.join('; '));
    Object.assign(env.state.answers, answers);
    Object.assign(env.state.secrets, secrets);
    return done;
  },
};

// --- oauth -------------------------------------------------------------------------------

type OAuthStep = Extract<InstallStepParsed, { type: 'oauth' }>;

const CLIENT_FORM: InstallPrompt = {
  type: 'form',
  fields: [
    {
      id: 'client_id',
      label: 'OAuth client ID',
      secret: false,
      help: 'This service does not let apps register themselves. Create an OAuth client in its developer console with the redirect URI shown in Settings, then paste its ID here.',
    },
    { id: 'client_secret', label: 'OAuth client secret', secret: true, optional: true },
  ],
};

async function oauthPlan(env: StepEnv, step: OAuthStep): Promise<OAuthPlan> {
  const { rt, state, manifest } = env;
  const p = step.provider;
  const clientId = p.client_id ?? state.secrets.client_id ?? state.answers.client_id ?? state.client?.client_id;
  const clientSecret =
    state.secrets.client_secret ??
    (clientId && clientId === state.client?.client_id ? state.client.client_secret : undefined);
  const supplied: ClientCredentials | undefined = clientId
    ? {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      }
    : undefined;
  const identity = {
    redirectUri: rt.redirectUri,
    clientName: `opentruffle (${manifest.name})`,
    ...(supplied ? { supplied } : {}),
    ...(rt.clientMetadataUrl ? { clientMetadataUrl: rt.clientMetadataUrl } : {}),
  };
  const discover = p.discover || (!p.authorize_url && !p.token_url);
  if (discover) {
    if (manifest.remote_mcp) {
      return planForMcpServer(manifest.remote_mcp.url, { ...identity, scopes: p.scopes }, rt.http);
    }
    if (!p.authorize_url) throw new OAuthError('oauth step has nothing to discover from');
  }
  if (p.authorize_url && p.token_url) {
    if (!supplied) throw new OAuthError('a client id is required', 'client_id_required');
    return planFromEndpoints({
      authorizeUrl: p.authorize_url,
      tokenUrl: p.token_url,
      client: supplied,
      scopes: p.scopes,
      ...(p.extra_params ? { extraParams: p.extra_params } : {}),
      dev: rt.deps.config.dev,
    });
  }
  // Issuer-only configuration: preserve path-based issuers (Keycloak/Okta/Entra).
  const issuer = p.authorize_url!.replace(/\/+$/, '');
  const meta = await fetchAuthServerMetadata(issuer, rt.http);
  return planFromMetadata(
    meta,
    { ...identity, scopes: p.scopes, ...(p.extra_params ? { extraParams: p.extra_params } : {}) },
    rt.http,
  );
}

const OAUTH_PENDING_TTL_MS = 30 * 60_000;

async function startOAuth(env: StepEnv, step: OAuthStep): Promise<StepOutcome> {
  if (env.rt.deps.settings.get('airgap')) {
    throw new OAuthError('OAuth sign-in is disabled in air-gap mode');
  }
  let plan: OAuthPlan;
  try {
    plan = await oauthPlan(env, step);
  } catch (err) {
    if (err instanceof OAuthError && err.code === 'client_id_required') {
      env.state.needClient = true;
      return { kind: 'prompt', prompt: CLIENT_FORM };
    }
    throw err;
  }
  validateExternalUrl(plan.authorizeUrl, { dev: env.rt.deps.config.dev, label: 'authorizeUrl' });
  env.state.needClient = false;
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const now = env.rt.deps.clock.now();
  const db = env.rt.db;
  db.prepare('DELETE FROM app_oauth_pending WHERE session_id = ? OR expires_at < ?').run(env.sessionId, now);
  // The pending row only keys the callback to the session; the verifier and any client secret
  // stay with the session's credentials (vault).
  const { client_secret, ...publicClient } = plan.client;
  db.prepare(
    'INSERT INTO app_oauth_pending(state, session_id, data, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(
    state,
    env.sessionId,
    JSON.stringify({ plan: { ...plan, client: publicClient }, redirectUri: env.rt.redirectUri }),
    now,
    now + OAUTH_PENDING_TTL_MS,
  );
  env.state.oauthPending = { state, verifier, ...(client_secret ? { client_secret } : {}) };
  env.progress(`Waiting for authorization at ${new URL(plan.authorizeUrl).host}`);
  return prompt({
    type: 'oauth',
    authorize_url: buildAuthorizeUrl(plan, {
      state,
      challenge,
      redirectUri: env.rt.redirectUri,
      dev: env.rt.deps.config.dev,
    }),
  });
}

/** Finish an authorization: validate state + issuer, exchange the code with the PKCE verifier. */
export async function completeOAuth(env: StepEnv, q: OAuthCallbackQuery): Promise<StepOutcome> {
  if (env.rt.deps.settings.get('airgap')) {
    throw new OAuthError('OAuth sign-in is disabled in air-gap mode');
  }
  const db = env.rt.db;
  const row = db
    .prepare<{ data: string; expires_at: number; session_id: string }>(
      'SELECT data, expires_at, session_id FROM app_oauth_pending WHERE state = ?',
    )
    .get(q.state);
  if (!row || row.session_id !== env.sessionId)
    throw new StepInputError('this sign-in link is not valid any more; start it again');
  db.prepare('DELETE FROM app_oauth_pending WHERE state = ?').run(q.state);
  if (row.expires_at < env.rt.deps.clock.now()) throw new StepInputError('the sign-in took too long; start it again');
  if (q.error) {
    throw new StepInputError(
      `authorization was not granted (${q.error}${q.error_description ? `: ${q.error_description}` : ''})`,
    );
  }
  if (!q.code) throw new StepInputError('the authorization server sent no code');
  const { plan, redirectUri } = JSON.parse(row.data) as { plan: OAuthPlan; redirectUri: string };
  const pending = env.state.oauthPending;
  if (!pending || pending.state !== q.state)
    throw new StepInputError('this sign-in link is not valid any more; start it again');
  env.state.oauthPending = undefined;
  const verifier = pending.verifier;
  if (pending.client_secret) plan.client = { ...plan.client, client_secret: pending.client_secret };
  validateResponseIssuer(plan, q.iss);
  const tokens = await exchangeCode(plan, { code: q.code, verifier, redirectUri }, env.rt.http);
  env.state.oauth = tokens;
  env.state.client = {
    client_id: plan.client.client_id,
    ...(plan.client.client_secret ? { client_secret: plan.client.client_secret } : {}),
    registration: {
      tokenUrl: plan.tokenUrl,
      tokenAuthMethod: plan.tokenAuthMethod,
      scopes: plan.scopes,
      ...(plan.issuer ? { issuer: plan.issuer } : {}),
      ...(plan.resource ? { resource: plan.resource } : {}),
    },
  };
  env.progress('Authorized');
  return done;
}

const oauthHandler: StepHandler = {
  enter: (env, unit) => startOAuth(env, unit.steps[0] as OAuthStep),
  async answer(env, unit, input) {
    if (env.state.needClient) {
      const clientId = str(input.client_id).trim();
      if (!clientId) throw new StepInputError('OAuth client ID is required', CLIENT_FORM);
      env.state.answers.client_id = clientId;
      const secret = str(input.client_secret).trim();
      if (secret) env.state.secrets.client_secret = secret;
      return startOAuth(env, unit.steps[0] as OAuthStep);
    }
    if (input.restart === true) return startOAuth(env, unit.steps[0] as OAuthStep);
    // Manual completion (CLI or a callback relayed by hand): {code, state, iss?}.
    if (typeof input.state === 'string') {
      return completeOAuth(env, {
        state: input.state,
        ...(typeof input.code === 'string' ? { code: input.code } : {}),
        ...(typeof input.iss === 'string' ? { iss: input.iss } : {}),
        ...(typeof input.error === 'string' ? { error: input.error } : {}),
      });
    }
    throw new StepInputError('finish signing in in the browser window, or start again');
  },
};

// --- device code (RFC 8628) -----------------------------------------------------------

type DeviceStep = Extract<InstallStepParsed, { type: 'device_code' }>;

export const DEVICE_EXPIRED_ERROR = 'This code has expired. Request a new code to continue.';
export const MAX_DEVICE_POLL_ERRORS = 5;

const DEVICE_CLIENT_FORM: InstallPrompt = {
  type: 'form',
  fields: [
    {
      id: 'client_id',
      label: 'OAuth App Client ID',
      secret: false,
      help: 'Create an OAuth App with Device Flow enabled in the provider’s developer settings (no client secret or redirect URI needed), then paste its public Client ID here.',
    },
  ],
};

const devicePrompt = (d: NonNullable<SessionState['device']>): InstallPrompt => ({
  type: 'device_code',
  verification_uri: d.verification_uri,
  user_code: d.user_code,
  expires_at: d.expires_at,
});

function isTransientPollError(err: unknown): boolean {
  if (err instanceof OAuthError) {
    if (err.status !== undefined) return err.status >= 500 || err.status === 429;
    return !err.code && err.message.startsWith('cannot reach ');
  }
  return err instanceof TypeError || (err instanceof Error && err.name === 'AbortError');
}

const deviceHandler: StepHandler = {
  async enter(env, unit) {
    if (env.rt.deps.settings.get('airgap')) {
      throw new OAuthError('device authorization is disabled in air-gap mode');
    }
    const step = unit.steps[0] as DeviceStep;
    validateExternalUrl(step.provider.token_url, { dev: env.rt.deps.config.dev, label: 'token_url' });
    const clientId = step.provider.client_id?.trim() || env.state.deviceClientId?.trim();
    if (!clientId) {
      return prompt(DEVICE_CLIENT_FORM);
    }
    const d = await startDeviceAuthorization(
      { url: step.provider.device_authorization_url, clientId, scopes: step.provider.scopes },
      env.rt.http,
    );
    env.state.device = {
      ...d,
      token_url: step.provider.token_url,
      client_id: clientId,
      expired: false,
      consecutiveErrors: 0,
    };
    env.wakeLater(d.interval_ms, { poll: true });
    return prompt(devicePrompt(env.state.device));
  },
  async answer(env, unit, input) {
    if (env.rt.deps.settings.get('airgap')) {
      throw new OAuthError('device authorization is disabled in air-gap mode');
    }
    const step = unit.steps[0] as DeviceStep;
    if (input.restart === true) {
      env.state.device = undefined;
      return this.enter(env, unit);
    }
    const d = env.state.device;
    if (!d) {
      const configured = step.provider.client_id?.trim() || env.state.deviceClientId?.trim();
      if (!configured) {
        const submitted = str(input.client_id).trim();
        if (!submitted) throw new StepInputError('OAuth App Client ID is required', DEVICE_CLIENT_FORM);
        env.state.deviceClientId = submitted;
      }
      return this.enter(env, unit);
    }
    if (d.expired || env.rt.deps.clock.now() > d.expires_at) {
      d.expired = true;
      d.consecutiveErrors = 0;
      return { kind: 'prompt', prompt: devicePrompt(d), error: DEVICE_EXPIRED_ERROR };
    }
    let r: DevicePollResult;
    try {
      r = await pollDeviceToken(
        { tokenUrl: d.token_url, clientId: d.client_id, deviceCode: d.device_code },
        env.rt.http,
      );
    } catch (err) {
      if (isTransientPollError(err)) {
        const errors = (d.consecutiveErrors ?? 0) + 1;
        d.consecutiveErrors = errors;
        if (errors <= MAX_DEVICE_POLL_ERRORS) {
          env.wakeLater(d.interval_ms, { poll: true });
          return prompt(devicePrompt(d));
        }
      }
      throw err;
    }
    if ('expired' in r) {
      d.expired = true;
      d.consecutiveErrors = 0;
      return { kind: 'prompt', prompt: devicePrompt(d), error: DEVICE_EXPIRED_ERROR };
    }
    if ('pending' in r) {
      d.consecutiveErrors = 0;
      if (r.slowDown) {
        const next =
          r.intervalSec !== undefined
            ? Math.max(d.interval_ms + 5000, Math.min(60_000, r.intervalSec * 1000))
            : d.interval_ms + 5000;
        d.interval_ms = Math.min(Math.max(d.interval_ms, 60_000), next);
      }
      env.wakeLater(d.interval_ms, { poll: true });
      return prompt(devicePrompt(d));
    }
    env.state.oauth = r;
    env.state.client = {
      client_id: d.client_id,
      registration: {
        tokenUrl: d.token_url,
        tokenAuthMethod: 'none',
        scopes: step.provider.scopes,
      },
    };
    env.state.device = undefined;
    return done;
  },
};

// --- files -------------------------------------------------------------------------------

type FilesStep = Extract<InstallStepParsed, { type: 'files' }>;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4;
const MAX_UPLOAD_FILES = 32;

const isContained = (target: string, root: string) => target === root || target.startsWith(root + sep);

/**
 * Walk each segment of `relDest` incrementally under `root`, verifying via `lstatSync` that no
 * existing component is a symlink or non-directory BEFORE creating any subdirectory.
 */
function ensureSafeDestDir(root: string, relDest: string): string {
  if (!isContainedRelativePath(relDest)) throw new StepInputError('invalid destination');
  const segments = relDest.split(/[\\/]+/).filter((seg) => seg && seg !== '.');
  let cur = root;
  for (const seg of segments) {
    if (seg === '..' || seg.includes('\0')) throw new StepInputError('invalid destination');
    cur = join(cur, seg);
    let exists = false;
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new StepInputError('invalid destination');
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (!exists) {
      try {
        mkdirSync(cur, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new StepInputError('invalid destination');
    }
  }
  const dest = realpathSync(cur);
  if (!isContained(dest, root)) throw new StepInputError('invalid destination');
  return dest;
}

/**
 * Write `dir/name` without following symlinks: the bytes go to a fresh temp file opened with
 * O_EXCL|O_NOFOLLOW, which is then renamed over the target (rename replaces a symlink itself).
 */
function writeFileNoFollow(root: string, dir: string, name: string, data: Buffer): void {
  if (!isContained(realpathSync(dir), root)) throw new StepInputError('invalid destination');
  const tmp = join(dir, `.ot-upload-${randomBytes(8).toString('hex')}`);
  const fd = openSync(
    tmp,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw err;
  }
  closeSync(fd);
  try {
    if (!isContained(realpathSync(dir), root)) throw new StepInputError('invalid destination');
    renameSync(tmp, join(dir, name));
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

const filesHandler: StepHandler = {
  async enter(_env, unit) {
    const s = unit.steps[0] as FilesStep;
    return prompt({ type: 'files', id: s.id, label: s.label, ...(s.accept ? { accept: s.accept } : {}) });
  },
  async answer(env, unit, input) {
    const s = unit.steps[0] as FilesStep;
    const raw = input[s.id] ?? input.files;
    const files = (Array.isArray(raw) ? raw : []) as { name?: unknown; data?: unknown }[];
    if (!files.length) throw new StepInputError(`${s.label}: choose at least one file`);
    if (!s.multiple && files.length > 1) throw new StepInputError(`${s.label}: only one file is allowed`);
    if (files.length > MAX_UPLOAD_FILES) {
      throw new StepInputError(`${s.label}: at most ${MAX_UPLOAD_FILES} files may be uploaded at once`);
    }
    // Validate base64 lengths and file names BEFORE touching the filesystem or allocating Buffers.
    const parsedFiles: { name: string; encoded: string }[] = [];
    for (const f of files) {
      const name = basename(str(f.name));
      if (!name || name.startsWith('.') || name.includes('\0') || name.includes('/') || name.includes('\\')) {
        throw new StepInputError('invalid file name');
      }
      if (
        s.accept?.length &&
        !s.accept.some((a) => (a.startsWith('.') ? name.toLowerCase().endsWith(a.toLowerCase()) : true))
      ) {
        throw new StepInputError(`${name}: not an accepted file type`);
      }
      const encoded = str(f.data);
      if (encoded.length > MAX_BASE64_CHARS) throw new StepInputError(`${name} is larger than 50 MB`);
      parsedFiles.push({ name, encoded });
    }
    // The data volume is writable by the app itself, so it may have planted symlinks: verify
    // every path segment with lstat before creating subdirectories, then check realpath containment.
    const baseDir = appDataDir(env.rt, env.appId);
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    if (lstatSync(baseDir).isSymbolicLink()) throw new StepInputError('invalid destination');
    const root = realpathSync(baseDir);
    const dest = ensureSafeDestDir(root, s.dest);
    for (const { name, encoded } of parsedFiles) {
      const data = Buffer.from(encoded, 'base64');
      if (data.length > MAX_FILE_BYTES) throw new StepInputError(`${name} is larger than 50 MB`);
      writeFileNoFollow(root, dest, name, data);
      env.progress(`Saved ${name}`);
    }
    return done;
  },
};

// --- browser_login --------------------------------------------------------------------------

type BrowserStep = Extract<InstallStepParsed, { type: 'browser_login' }>;

const browserHandler: StepHandler = {
  async enter(env, unit) {
    const s = unit.steps[0] as BrowserStep;
    if (!BROWSER_PROFILE_RE.test(s.profile)) {
      throw new Error(`invalid browser_login profile "${s.profile}"`);
    }
    const url = validateExternalUrl(s.url, { dev: env.rt.deps.config.dev, label: 'browser_login.url' });
    const q = new URLSearchParams({ profile: s.profile, url: url.href });
    env.progress(`Sign in at ${url.host} in the browser window`);
    return prompt({ type: 'browser_login', vnc_url: `/api/browser/vnc?${q.toString()}`, profile: s.profile });
  },
  async answer(env, unit, input) {
    if (input.done !== true) throw new StepInputError('finish signing in, then press Done');
    const profile = (unit.steps[0] as BrowserStep).profile;
    if (!BROWSER_PROFILE_RE.test(profile)) {
      throw new Error(`invalid browser_login profile "${profile}"`);
    }
    env.state.answers[`browser_profile_${unit.steps[0]!.id}`] = profile;
    return done;
  },
};

// --- bash ---------------------------------------------------------------------------------

type BashStep = Extract<InstallStepParsed, { type: 'bash' }>;

const bashHandler: StepHandler = {
  async enter(env, unit) {
    const s = unit.steps[0] as BashStep;
    const { rt, state } = env;
    const runner =
      state.runner === 'podman' ? rt.runners.podman : state.runner === 'process' ? rt.runners.process : undefined;
    if (!runner) throw new Error('bash steps need a container image or a local app directory');
    // The manifest's timeout, kept between 1 s and 1 h: 0 would mean "no timeout" to the runners,
    // and a delay past 2^31 ms makes a timer fire at once.
    const timeoutS = Math.min(3600, Math.max(1, s.timeout_s ?? 600));
    env.progress(`$ ${s.run}`);
    const outcome = await runner.run(
      {
        appId: env.appId,
        connectionId: s.scope === 'connection' ? env.connectionId : null,
        ...(state.imageRef ? { image: state.imageRef } : {}),
        ...(state.sourceDir ? { sourceDir: state.sourceDir } : {}),
        command: ['sh', '-c', s.run],
        env: {
          OT_APP_ID: env.appId,
          ...Object.fromEntries(
            Object.entries(state.answers).map(([k, v]) => [
              `OT_CONFIG_${k.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
              v,
            ]),
          ),
          ...Object.fromEntries(
            Object.entries(state.secrets).map(([k, v]) => [
              `OT_SECRET_${k.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
              v,
            ]),
          ),
        },
        dataDir: appDataDir(rt, env.appId),
        ...(rt.deps.settings.get('airgap') || (!env.manifest.requires_internet && !env.manifest.network?.egress.length)
          ? { egress: 'none' as const }
          : {}),
      },
      {
        onStdoutLine: (l) => env.progress(l),
        onStderrLine: (l) => env.progress(l),
        timeoutMs: timeoutS * 1000,
      },
    );
    if (outcome.killed === 'timeout') throw new Error(`setup step timed out after ${timeoutS} s`);
    if (outcome.code !== 0) throw new Error(`setup step failed (exit ${outcome.code})`);
    return done;
  },
  async answer(env, unit) {
    return this.enter(env, unit);
  },
};

export const STEP_HANDLERS: Record<StepUnit['type'], StepHandler> = {
  form: formHandler,
  text: formHandler,
  secret: formHandler,
  oauth: oauthHandler,
  device_code: deviceHandler,
  files: filesHandler,
  browser_login: browserHandler,
  bash: bashHandler,
  welcome: {
    enter: async () => done,
    answer: async () => done,
  },
};
