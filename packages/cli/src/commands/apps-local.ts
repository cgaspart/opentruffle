import { cpSync, existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppManifestParsed, InstallRequest, InstallStepParsed } from '@opentruffle/shared';
import { CliError, EXIT, errorMessage } from '../exit.js';

/**
 * Local app development helpers for `ot apps create|validate|deploy --dry-run` (§1.6 D9, the
 * `truffile apps create/validate/deploy` equivalents). The manifest rules come from the apps
 * runtime itself (`@opentruffle/apps` parseManifest), so what passes here installs there.
 */

export interface AppCheck {
  dir: string;
  manifestFile: string | null;
  manifest: AppManifestParsed | null;
  /** `foreground.command` (opentruffle extension for process-run apps). */
  foregroundCommand?: string[];
  problems: string[];
  warnings: string[];
}

export async function checkAppDir(dir: string): Promise<AppCheck> {
  const apps = await import('@opentruffle/apps');
  const out: AppCheck = { dir, manifestFile: null, manifest: null, problems: [], warnings: [] };
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    out.problems.push(`${dir} is not a directory`);
    return out;
  }
  const name = apps.MANIFEST_FILENAMES.find((n) => existsSync(join(dir, n)));
  if (!name) {
    out.problems.push(`no ${apps.MANIFEST_FILENAMES[0]} in ${dir} (create one with \`ot apps create\`)`);
    return out;
  }
  out.manifestFile = join(dir, name);
  try {
    const loaded = apps.parseManifest(readFileSync(out.manifestFile, 'utf8'));
    out.manifest = loaded.manifest;
    if (loaded.ext.foregroundCommand) out.foregroundCommand = loaded.ext.foregroundCommand;
  } catch (err) {
    const issues = (err as { issues?: string[] }).issues;
    if (issues?.length) out.problems.push(...issues);
    else out.problems.push(errorMessage(err));
    return out;
  }
  const m = out.manifest;
  if (m.build) {
    if (!apps.resolveInside(dir, m.build.containerfile)) {
      out.problems.push(`build.containerfile: ${m.build.containerfile} does not exist in the app directory`);
    }
    if (m.build.context && !apps.resolveInside(dir, m.build.context)) {
      out.problems.push(`build.context: ${m.build.context} does not exist in the app directory`);
    }
  }
  for (const s of m.skills ?? []) {
    const p = apps.resolveInside(dir, s);
    if (!p) out.problems.push(`skills: ${s} does not exist in the app directory`);
    else if (!existsSync(join(p, 'SKILL.md'))) out.problems.push(`skills: ${s} has no SKILL.md`);
  }
  if (m.icon && !/^https?:\/\//.test(m.icon) && !apps.resolveInside(dir, m.icon)) {
    out.warnings.push(`icon: ${m.icon} does not exist in the app directory`);
  }
  const containerised = Boolean(m.image || m.build);
  if (m.foreground && !containerised && !out.foregroundCommand) {
    out.problems.push('foreground: needs image, build or foreground.command to start the MCP server');
  }
  if ((m.foreground || m.background) && !containerised) {
    out.warnings.push('no image or build: the app can only run as a plain process (dev mode, or a box without Podman)');
  }
  if (m.requires_internet && !m.network?.egress?.length && (m.foreground || m.background)) {
    out.warnings.push('requires_internet is true but network.egress lists no hosts');
  }
  return out;
}

export type StepReadiness = 'provided' | 'ask' | 'missing' | 'sign-in' | 'runs' | 'shown' | 'optional';

export interface PlannedStep {
  id: string;
  type: InstallStepParsed['type'];
  scope: InstallStepParsed['scope'];
  label: string;
  readiness: StepReadiness;
  problem?: string;
}

/** What each install step will need when deployed with these answers. */
export function planSteps(
  steps: readonly InstallStepParsed[],
  answers: Record<string, string>,
  files: Record<string, string[]>,
  o: { interactive: boolean; cwd: string },
): PlannedStep[] {
  return steps.map((s) => {
    const base = { id: s.id, type: s.type, scope: s.scope };
    switch (s.type) {
      case 'text':
      case 'secret': {
        const v = answers[s.id];
        const optional = s.type === 'text' && s.optional === true;
        if (v === undefined) {
          return {
            ...base,
            label: s.label,
            readiness: optional ? 'optional' : o.interactive ? 'ask' : 'missing',
            ...(optional || o.interactive ? {} : { problem: `needs --answer ${s.id}=…` }),
          };
        }
        if (s.type === 'text' && s.validator) {
          let ok = true;
          try {
            ok = new RegExp(s.validator).test(v);
          } catch {
            ok = true;
          }
          if (!ok)
            return { ...base, label: s.label, readiness: 'provided', problem: `answer does not match ${s.validator}` };
        }
        return { ...base, label: s.label, readiness: 'provided' };
      }
      case 'files': {
        const list = files[s.id] ?? [];
        if (!list.length) {
          return { ...base, label: s.label, readiness: 'missing', problem: `needs --file ${s.id}=<path>` };
        }
        const unreadable = list.find((f) => !existsSync(resolve(o.cwd, f)));
        if (unreadable)
          return { ...base, label: s.label, readiness: 'provided', problem: `${unreadable} does not exist` };
        if (!s.multiple && list.length > 1) {
          return { ...base, label: s.label, readiness: 'provided', problem: 'only one file is allowed' };
        }
        return { ...base, label: s.label, readiness: 'provided' };
      }
      case 'oauth':
        return {
          ...base,
          label: `OAuth sign-in${s.provider.authorize_url ? ` (${hostOf(s.provider.authorize_url)})` : ''}`,
          readiness: 'sign-in',
        };
      case 'device_code':
        return {
          ...base,
          label: `device sign-in (${hostOf(s.provider.device_authorization_url)})`,
          readiness: 'sign-in',
        };
      case 'browser_login':
        return { ...base, label: `browser sign-in at ${hostOf(s.url)}`, readiness: 'sign-in' };
      case 'bash':
        return { ...base, label: `runs: ${s.run.split('\n')[0]}`, readiness: 'runs' };
      case 'welcome':
        return { ...base, label: 'welcome message', readiness: 'shown' };
      default: {
        const unknown: never = s;
        return { ...base, label: String((unknown as { type: string }).type), readiness: 'runs' };
      }
    }
  });
}

const hostOf = (u: string) => {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
};

/** InstallRequest for a deploy source; a local directory is sent as an absolute path. */
export async function installRequestFor(
  source: string,
  o: { cwd: string; kind?: string; label?: string },
): Promise<{ request: InstallRequest; localDir: string | null }> {
  const kinds = ['catalog', 'git', 'oci', 'remote_mcp', 'local'] as const;
  if (o.kind && !(kinds as readonly string[]).includes(o.kind)) {
    throw new CliError(`--kind must be one of ${kinds.join(', ')}`, EXIT.usage);
  }
  const path = resolve(o.cwd, source.replace(/^file:\/\//, ''));
  const isDir = (!o.kind || o.kind === 'local') && existsSync(path) && statSync(path).isDirectory();
  if (isDir) {
    return {
      request: { source: path, kind: 'local', ...(o.label ? { label: o.label } : {}) },
      localDir: path,
    };
  }
  if (o.kind === 'local') throw new CliError(`${source} is not a directory`, EXIT.usage);
  const { detectSourceKind } = await import('@opentruffle/apps');
  const detected = (o.kind as InstallRequest['kind']) ?? detectSourceKind(source, new Set());
  const kind = detected === 'builtin' ? 'catalog' : detected;
  if (kind === 'local') throw new CliError(`${source} does not exist`, EXIT.usage);
  return { request: { source, kind, ...(o.label ? { label: o.label } : {}) }, localDir: null };
}

// ---------------------------------------------------------------------------
// `ot apps create`: scaffold from templates/app-python
// ---------------------------------------------------------------------------

const TEMPLATE_REL = join('templates', 'app-python');
const SKIP = new Set(['__pycache__', '.venv', 'data', '.pytest_cache', '.ruff_cache']);

/** templates/app-python next to the release (current/cli → current/templates) or in the repo. */
export function findTemplate(env: Record<string, string | undefined>, explicit?: string): string {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (env.OT_TEMPLATES_DIR) candidates.push(join(env.OT_TEMPLATES_DIR, 'app-python'));
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    candidates.push(join(dir, TEMPLATE_REL));
    dir = dirname(dir);
  }
  candidates.push(join('/opt/opentruffle/current', TEMPLATE_REL));
  const hit = candidates.find((c) => existsSync(join(c, 'opentruffle.app.yaml')));
  if (!hit) {
    throw new CliError(
      'cannot find the app template (templates/app-python); pass --template <dir> or set OT_TEMPLATES_DIR',
    );
  }
  return hit;
}

export function slugFor(s: string): string {
  return (
    s
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'app'
  );
}

const titleCase = (slug: string) =>
  slug
    .split('-')
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');

export interface ScaffoldResult {
  dir: string;
  bundleId: string;
  name: string;
  module: string;
  files: string[];
}

/** Copy the template into `target` and rename the example app (bundle id, name, Python package). */
export function scaffoldApp(o: {
  target: string;
  template: string;
  name?: string;
  bundleId?: string;
  description?: string;
}): ScaffoldResult {
  if (existsSync(o.target) && readdirSync(o.target).length > 0) {
    throw new CliError(`${o.target} already exists and is not empty`, EXIT.usage);
  }
  const slug = slugFor(o.name ?? basename(o.target));
  const name = o.name ?? titleCase(slug);
  const bundleId = o.bundleId ?? `dev.local.${slug}`;
  if (!/^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(bundleId)) {
    throw new CliError(`--bundle-id "${bundleId}" is not a reverse-DNS id like dev.example.${slug}`, EXIT.usage);
  }
  const module = `${slug.replace(/-/g, '_')}_app`.replace(/^(\d)/, '_$1');
  cpSync(o.template, o.target, {
    recursive: true,
    filter: (src) => !SKIP.has(basename(src)) && !src.endsWith('.pyc'),
  });
  if (existsSync(join(o.target, 'hello_app'))) renameSync(join(o.target, 'hello_app'), join(o.target, module));
  const yamlQuote = (s: string) => JSON.stringify(s);
  const edit = (rel: string, fn: (s: string) => string) => {
    const p = join(o.target, rel);
    if (existsSync(p)) writeFileSync(p, fn(readFileSync(p, 'utf8')));
  };
  const renameModule = (s: string) => s.replaceAll('hello_app', module).replaceAll('hello-app', `${slug}-app`);
  edit('opentruffle.app.yaml', (s) =>
    renameModule(s)
      .replace(/^bundle_id: .*$/m, () => `bundle_id: ${bundleId}`)
      .replace(/^name: .*$/m, () => `name: ${yamlQuote(name)}`)
      .replace(/^version: .*$/m, () => 'version: 0.1.0')
      .replace(/^description: .*$/m, () => `description: ${yamlQuote(o.description ?? `${name}: an opentruffle app.`)}`)
      .replace(/What should Hello call you\?/g, () => `What should ${name} call you?`)
      .replace(/\*\*Hello is connected\.\*\*/g, () => `**${name} is connected.**`),
  );
  edit('Containerfile', renameModule);
  edit('pyproject.toml', (s) =>
    renameModule(s).replace(
      /^description = .*$/m,
      () => `description = ${JSON.stringify(`${name} (opentruffle app)`)}`,
    ),
  );
  edit('README.md', (s) => renameModule(s).replace(/^# .*$/m, () => `# ${name}`));
  edit(join(module, 'app.py'), (s) => s.replace(/(App\(\s*)"hello"/, (_, p: string) => `${p}"${slug}"`));
  edit(join(module, '__init__.py'), (s) =>
    s.replace(
      /^"""Hello: .*"""$/m,
      () => `"""${name.replace(/\\/g, '\\\\').replace(/"""/g, '\\"\\"\\"')}: an opentruffle app."""`,
    ),
  );
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(relative(o.target, p));
    }
  };
  walk(o.target);
  return { dir: o.target, bundleId, name, module, files: files.sort() };
}
