import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { AppManifest, type AppManifestParsed, type InstallStepParsed, type StepScope } from '@opentruffle/shared';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// App manifest (`opentruffle.app.yaml`, §4.9)
// ---------------------------------------------------------------------------

export const MANIFEST_FILENAMES = ['opentruffle.app.yaml', 'opentruffle.app.yml'] as const;

/**
 * Keys the apps runtime reads from the raw manifest beyond the shared `AppManifest` schema
 * (contract gap: the schema has no way to say how to start the foreground server outside a
 * container image).
 */
export interface ManifestExtensions {
  /**
   * `foreground.command`: argv that starts the MCP server. Required for apps run by the
   * ProcessRunner (local/git sources without Podman); overrides the image CMD in a container.
   */
  foregroundCommand?: string[];
  /** Whether the YAML set `permissions_default` explicitly (otherwise connections follow the global setting). */
  explicitPermission: boolean;
}

export interface LoadedManifest {
  manifest: AppManifestParsed;
  ext: ManifestExtensions;
}

export class ManifestError extends Error {
  override name = 'ManifestError';
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length ? `${message}: ${issues.join('; ')}` : message);
  }
}

const RawExtensions = z.looseObject({
  foreground: z
    .looseObject({ command: z.array(z.string().min(1)).min(1).optional() })
    .nullable()
    .optional(),
  permissions_default: z.unknown().optional(),
});

/** Parse and validate a manifest from YAML text or an already-decoded object. */
export function parseManifest(input: string | unknown): LoadedManifest {
  let raw: unknown;
  if (typeof input === 'string') {
    try {
      raw = parseYaml(input);
    } catch (err) {
      throw new ManifestError(`manifest is not valid YAML: ${(err as Error).message}`);
    }
  } else {
    raw = input;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ManifestError('manifest must be a YAML mapping');
  const parsed = AppManifest.safeParse(raw);
  if (!parsed.success) {
    throw new ManifestError(
      'invalid app manifest',
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  const ext = RawExtensions.safeParse(raw);
  if (!ext.success) {
    throw new ManifestError(
      'invalid app manifest',
      ext.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    );
  }
  const loaded: LoadedManifest = {
    manifest: parsed.data,
    ext: {
      ...(ext.data.foreground?.command ? { foregroundCommand: ext.data.foreground.command } : {}),
      explicitPermission: ext.data.permissions_default !== undefined,
    },
  };
  validateSemantics(loaded);
  return loaded;
}

/** Valid SHA-256 content digest (`sha256:<64 lowercase hex>`). */
export const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

/** Valid OCI image reference: must start with `[a-z0-9]` (never a leading `-`). */
export const OCI_REF_RE =
  /^[a-z0-9][a-z0-9._-]*(?::\d+)?(?:\/[a-z0-9][a-z0-9._-]*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

/** Valid browser_login profile identifier. */
export const BROWSER_PROFILE_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function isValidOciRef(ref: string): boolean {
  return ref.length > 0 && ref.length <= 512 && OCI_REF_RE.test(ref);
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

/** Checks the schema cannot express. */
function validateSemantics({ manifest: m }: LoadedManifest): void {
  const issues: string[] = [];
  if (!m.foreground && !m.background && !m.remote_mcp) {
    issues.push('an app needs at least one of foreground, background or remote_mcp');
  }
  if (m.remote_mcp && (m.foreground || m.background)) {
    issues.push('remote_mcp apps cannot also declare foreground or background (nothing runs locally)');
  }
  if (m.foreground) {
    const { port, path } = m.foreground.mcp;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      issues.push('foreground.mcp.port must be an integer between 1 and 65535');
    }
    if (!path.startsWith('/') || /\s/.test(path) || hasControlChar(path)) {
      issues.push('foreground.mcp.path must start with "/" and contain no whitespace');
    }
  }
  if (m.image && m.build) issues.push('declare either image or build, not both');
  if (m.build) {
    // The checkout is untrusted: a context of `../..` would bake core's data dir into the image.
    for (const [key, value] of [
      ['build.containerfile', m.build.containerfile],
      ['build.context', m.build.context ?? '.'],
    ] as const) {
      if (!isContainedRelativePath(value)) issues.push(`${key} must be a relative path inside the app directory`);
    }
  }
  for (const [i, s] of (m.skills ?? []).entries()) {
    if (!isContainedRelativePath(s) || s === '.' || s === './') {
      issues.push(`skills[${i}]: must be a relative path to a folder inside the app`);
    }
  }
  if (m.image) {
    if (!isValidOciRef(m.image)) {
      issues.push(`image: "${m.image}" is not an OCI reference`);
    }
  }
  const ids = new Set<string>();
  for (const [i, s] of m.install_steps.entries()) {
    if (ids.has(s.id)) issues.push(`install_steps[${i}]: duplicate step id "${s.id}"`);
    ids.add(s.id);
    if (s.type === 'text' && s.validator !== undefined) {
      try {
        new RegExp(s.validator);
      } catch {
        issues.push(`install_steps[${i}]: validator is not a valid regular expression`);
      }
    }
    if (s.type === 'oauth' && !s.provider.discover && (!s.provider.authorize_url || !s.provider.token_url)) {
      if (!m.remote_mcp) issues.push(`install_steps[${i}]: oauth needs authorize_url and token_url, or discover: true`);
    }
    if (s.type === 'files' && !isContainedRelativePath(s.dest)) {
      issues.push(`install_steps[${i}]: files dest must be a relative path inside /data`);
    }
    if (s.type === 'oauth' && !s.pkce) issues.push(`install_steps[${i}]: PKCE cannot be disabled (OAuth 2.1)`);
    if (s.type === 'browser_login' && !BROWSER_PROFILE_RE.test(s.profile)) {
      issues.push(`install_steps[${i}]: browser_login profile must match ${BROWSER_PROFILE_RE}`);
    }
  }
  if (issues.length) throw new ManifestError('invalid app manifest', issues);
}

/** A relative path that cannot leave its base directory lexically (no absolute path, no `..`). */
export function isContainedRelativePath(p: string): boolean {
  if (!p || p.includes('\0') || p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p)) return false;
  return !p.split(/[\\/]+/).includes('..');
}

/**
 * Resolve `rel` inside `base` and make sure the real path (symlinks followed) stays inside the
 * real `base`. Returns the real path, or null when it escapes or does not exist.
 */
export function resolveInside(base: string, rel: string): string | null {
  if (!isContainedRelativePath(rel)) return null;
  let root: string;
  let target: string;
  try {
    root = realpathSync(base);
    target = realpathSync(resolve(root, rel));
  } catch {
    return null;
  }
  return target === root || target.startsWith(root + sep) ? target : null;
}

/** Reject untrusted regex patterns prone to catastrophic backtracking (ReDoS). */
export function isSafeValidatorRegex(pattern: string): boolean {
  if (pattern.length > 256) return false;
  // Disallow backreferences (NP-complete matching) and consecutive quantifiers like `a++`, `a+*`, `a{1,5}+`.
  if (/\\[1-9]/.test(pattern)) return false;
  if (/[+*?}]\s*[+*{]/.test(pattern)) return false;
  // Detect any group containing a quantifier or alternation that is itself quantified.
  let depth = 0;
  const hasQuantOrAlt: boolean[] = [];
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      continue;
    }
    if (c === '(') {
      depth++;
      hasQuantOrAlt.push(false);
      continue;
    }
    if (c === ')') {
      const inner = hasQuantOrAlt.pop() ?? false;
      depth = Math.max(0, depth - 1);
      const next = pattern[i + 1];
      if (inner && (next === '+' || next === '*' || next === '{')) return false;
      if (inner && hasQuantOrAlt.length > 0) hasQuantOrAlt[hasQuantOrAlt.length - 1] = true;
      continue;
    }
    if (depth > 0 && (c === '+' || c === '*' || c === '{' || c === '|')) {
      hasQuantOrAlt[hasQuantOrAlt.length - 1] = true;
    }
  }
  return true;
}

const MAX_MANIFEST_BYTES = 256 * 1024;

/** Read `opentruffle.app.yaml` from an app directory (refusing symlinks and oversized files). */
export function readManifestDir(dir: string): LoadedManifest {
  for (const name of MANIFEST_FILENAMES) {
    const file = join(dir, name);
    if (!existsSync(file)) continue;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(file);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new ManifestError(`${name} must be a regular file inside the app directory (symlinks are not allowed)`);
    }
    const real = resolveInside(dir, name);
    if (!real) {
      throw new ManifestError(`${name} escapes the app directory`);
    }
    if (st.size > MAX_MANIFEST_BYTES) {
      throw new ManifestError(`${name} exceeds ${MAX_MANIFEST_BYTES} bytes`);
    }
    return parseManifest(readFileSync(real, 'utf8'));
  }
  throw new ManifestError(`no ${MANIFEST_FILENAMES[0]} in ${dir}`);
}

/** Steps for a session: install-scope steps run once per app, connection-scope steps per connection. */
export function stepsFor(
  steps: readonly InstallStepParsed[],
  o: { install: boolean; connection: boolean; only?: readonly InstallStepParsed['type'][] },
): InstallStepParsed[] {
  return steps.filter((s) => {
    const scope: StepScope = s.scope;
    if (scope === 'install' && !o.install) return false;
    if (scope === 'connection' && !o.connection) return false;
    return !o.only || o.only.includes(s.type);
  });
}

// ---------------------------------------------------------------------------
// Naming (`<app>.<connection-label>.<tool>`, §4.9)
// ---------------------------------------------------------------------------

/** URL/identifier-safe slug: lowercase, `[a-z0-9-]`, no leading/trailing dashes. */
export function slugify(s: string, fallback = 'default'): string {
  const out = s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return out || fallback;
}

/** The app part of a qualified tool name: the last bundle id segment (`dev.example.whoop` → `whoop`). */
export function appSlug(bundleId: string): string {
  const last = bundleId.split('.').filter(Boolean).at(-1) ?? bundleId;
  return slugify(last, 'app');
}

/**
 * The connection part of qualified tool names. Labels that have no `[a-z0-9]` characters at all
 * (CJK, emoji) get a stable id-derived slug so two such connections never share tool names.
 */
export function connectionSlug(c: { id: string; label: string }): string {
  return slugify(c.label, '') || `conn-${createHash('sha256').update(c.id).digest('hex').slice(0, 8)}`;
}

/** Key two labels collide on: their slug, or the trimmed lowercase label when it has no slug. */
export function labelKey(label: string): string {
  return slugify(label, '') || `raw:${label.trim().toLowerCase()}`;
}

export function qualifiedToolName(app: string, connection: { id: string; label: string }, tool: string): string {
  return `${app}.${connectionSlug(connection)}.${tool}`;
}

/** `ghcr.io/x/app:1.2@sha256:…` → `ghcr.io/x/app`. */
export function imageRepository(ref: string): string {
  const noDigest = ref.split('@')[0]!;
  const colon = noDigest.lastIndexOf(':');
  return colon > noDigest.lastIndexOf('/') ? noDigest.slice(0, colon) : noDigest;
}

/** Human-readable manifest summary for tool results and logs. */
export function describeManifest(m: AppManifestParsed): string {
  const kinds = [m.foreground ? 'tools' : null, m.background ? 'background' : null, m.remote_mcp ? 'remote MCP' : null]
    .filter(Boolean)
    .join(', ');
  return `${m.name} (${m.bundle_id} ${m.version})${kinds ? ` — ${kinds}` : ''}${m.description ? `: ${m.description}` : ''}`;
}
