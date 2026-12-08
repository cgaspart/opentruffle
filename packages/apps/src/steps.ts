import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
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
import {
  buildAuthorizeUrl,
  type ClientCredentials,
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
  ext: { foreground_command?: string[]; explicit_permission?: boolean };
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
  };
  /** OAuth needs a client id the server will not issue us: ask the user for one. */
  needClient?: boolean;
  log: string[];
  appExisted: boolean;
}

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
        if (s.validator && !new RegExp(s.validator).test(value)) {
          errors.push(`${s.label} is not valid`);
          continue;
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
  const supplied: ClientCredentials | undefined =
    (p.client_id ?? state.secrets.client_id ?? state.answers.client_id)
      ? {
          client_id: (p.client_id ?? state.secrets.client_id ?? state.answers.client_id)!,
          ...(state.secrets.client_secret ? { client_secret: state.secrets.client_secret } : {}),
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
    });
  }
  // Issuer-only configuration: discover the authorization server from authorize_url's origin.
  const meta = await fetchAuthServerMetadata(new URL(p.authorize_url!).origin, rt.http);
  return planFromMetadata(
    meta,
    { ...identity, scopes: p.scopes, ...(p.extra_params ? { extraParams: p.extra_params } : {}) },
    rt.http,
  );
}

const OAUTH_PENDING_TTL_MS = 30 * 60_000;

async function startOAuth(env: StepEnv, step: OAuthStep): Promise<StepOutcome> {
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
  env.state.needClient = false;
  const { verifier, challenge } = pkcePair();
  const state = randomState();
  const now = env.rt.deps.clock.now();
  const db = env.rt.db;
  db.prepare('DELETE FROM app_oauth_pending WHERE session_id = ? OR expires_at < ?').run(env.sessionId, now);
  db.prepare(
    'INSERT INTO app_oauth_pending(state, session_id, data, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).run(
    state,
    env.sessionId,
    JSON.stringify({ plan, verifier, redirectUri: env.rt.redirectUri }),
    now,
    now + OAUTH_PENDING_TTL_MS,
  );
  env.progress(`Waiting for authorization at ${new URL(plan.authorizeUrl).host}`);
  return prompt({
    type: 'oauth',
    authorize_url: buildAuthorizeUrl(plan, { state, challenge, redirectUri: env.rt.redirectUri }),
  });
}

/** Finish an authorization: validate state + issuer, exchange the code with the PKCE verifier. */
export async function completeOAuth(env: StepEnv, q: OAuthCallbackQuery): Promise<StepOutcome> {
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
  const { plan, verifier, redirectUri } = JSON.parse(row.data) as {
    plan: OAuthPlan;
    verifier: string;
    redirectUri: string;
  };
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

const devicePrompt = (d: NonNullable<SessionState['device']>): InstallPrompt => ({
  type: 'device_code',
  verification_uri: d.verification_uri,
  user_code: d.user_code,
  expires_at: d.expires_at,
});

const deviceHandler: StepHandler = {
  async enter(env, unit) {
    const step = unit.steps[0] as DeviceStep;
    const d = await startDeviceAuthorization(
      { url: step.provider.device_authorization_url, clientId: step.provider.client_id, scopes: step.provider.scopes },
      env.rt.http,
    );
    env.state.device = { ...d, token_url: step.provider.token_url, client_id: step.provider.client_id };
    env.wakeLater(d.interval_ms, { poll: true });
    return prompt(devicePrompt(env.state.device));
  },
  async answer(env, unit) {
    const d = env.state.device;
    if (!d) return this.enter(env, unit);
    if (env.rt.deps.clock.now() > d.expires_at) {
      env.state.device = undefined;
      throw new StepInputError('the code expired; a new one was requested');
    }
    const r = await pollDeviceToken(
      { tokenUrl: d.token_url, clientId: d.client_id, deviceCode: d.device_code },
      env.rt.http,
    );
    if ('pending' in r) {
      if (r.slowDown) d.interval_ms += 5000;
      env.wakeLater(d.interval_ms, { poll: true });
      return prompt(devicePrompt(d));
    }
    env.state.oauth = r;
    env.state.client = {
      client_id: d.client_id,
      registration: {
        tokenUrl: d.token_url,
        tokenAuthMethod: 'none',
        scopes: (unit.steps[0] as DeviceStep).provider.scopes,
      },
    };
    env.state.device = undefined;
    return done;
  },
};

// --- files -------------------------------------------------------------------------------

type FilesStep = Extract<InstallStepParsed, { type: 'files' }>;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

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
    const root = resolve(appDataDir(env.rt, env.appId));
    const dest = resolve(root, s.dest);
    if (dest !== root && !dest.startsWith(root + sep)) throw new StepInputError('invalid destination');
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const f of files) {
      const name = basename(str(f.name));
      if (!name || name.startsWith('.')) throw new StepInputError('invalid file name');
      if (
        s.accept?.length &&
        !s.accept.some((a) => (a.startsWith('.') ? name.toLowerCase().endsWith(a.toLowerCase()) : true))
      ) {
        throw new StepInputError(`${name}: not an accepted file type`);
      }
      const data = Buffer.from(str(f.data), 'base64');
      if (data.length > MAX_FILE_BYTES) throw new StepInputError(`${name} is larger than 50 MB`);
      writeFileSync(join(dest, name), data, { mode: 0o600 });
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
    const q = new URLSearchParams({ profile: s.profile, url: s.url });
    env.progress(`Sign in at ${new URL(s.url).host} in the browser window`);
    return prompt({ type: 'browser_login', vnc_url: `/api/browser/vnc?${q.toString()}`, profile: s.profile });
  },
  async answer(env, unit, input) {
    if (input.done !== true) throw new StepInputError('finish signing in, then press Done');
    env.state.answers[`browser_profile_${unit.steps[0]!.id}`] = (unit.steps[0] as BrowserStep).profile;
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
      },
      {
        onStdoutLine: (l) => env.progress(l),
        onStderrLine: (l) => env.progress(l),
        timeoutMs: (s.timeout_s ?? 600) * 1000,
      },
    );
    if (outcome.killed === 'timeout') throw new Error(`setup step timed out after ${s.timeout_s ?? 600} s`);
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
