import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Args, bool, type Command, list, str } from '../command.js';
import type { Ctx } from '../context.js';
import { CliError, EXIT, errorMessage, UsageError } from '../exit.js';
import { findTemplate } from './apps-local.js';

/**
 * `ot load all|skills|examples` (§1.6 D9/D10, the `truffile load` equivalent): install the agent
 * skills in docs/agent-skills into Claude Code's and Codex's skills folders, and copy the example
 * apps (templates/) into a working directory, so a coding agent can drive the box and build apps
 * for it. The files come from the release (`/opt/opentruffle/current/docs`, `…/templates`) or from
 * a checkout; nothing is downloaded.
 */

/** Written into every installed skill folder; lets a reinstall tell our files from local edits. */
export const SKILL_STAMP = '.opentruffle-skill.json';
const REFERENCES = 'references';
/** The overview every skill shares (connecting, environment, exit codes, safety rules). */
const CONNECTING = 'connecting.md';

export type AgentKind = 'claude' | 'codex';
export const AGENTS: readonly AgentKind[] = ['claude', 'codex'];

export interface AgentAssets {
  /** docs/ (agent-skills/, llms.txt, app-sdk.md). */
  docsDir: string;
  /** templates/ (one example app per folder), when found. */
  templatesDir: string | null;
}

const hasSkills = (docs: string) => existsSync(join(docs, 'agent-skills', 'README.md'));

/** docs/ next to the release (current/cli/dist → current/docs) or in the repo; `$OT_DOCS_DIR` wins. */
export function findAgentAssets(env: Record<string, string | undefined>, explicitDocs?: string): AgentAssets {
  const candidates: string[] = [];
  if (explicitDocs) candidates.push(explicitDocs);
  if (env.OT_DOCS_DIR) candidates.push(env.OT_DOCS_DIR);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    candidates.push(join(dir, 'docs'));
    dir = dirname(dir);
  }
  candidates.push('/opt/opentruffle/current/docs');
  const docsDir = candidates.find(hasSkills);
  if (!docsDir) {
    throw new CliError(
      'cannot find the agent skills (docs/agent-skills); set OT_DOCS_DIR to the docs folder of an opentruffle release or checkout',
    );
  }
  let templatesDir: string | null = null;
  const sibling = join(dirname(docsDir), 'templates');
  if (existsSync(join(sibling, 'app-python', 'opentruffle.app.yaml'))) templatesDir = sibling;
  else {
    try {
      templatesDir = dirname(findTemplate(env));
    } catch {
      templatesDir = null;
    }
  }
  return { docsDir, templatesDir };
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

/** One skill as it will be written: relative path → contents. */
export interface SkillBundle {
  name: string;
  description: string;
  files: Map<string, Buffer>;
}

const frontMatter = (text: string): Record<string, string> => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: Record<string, string> = {};
  if (!m) return out;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.replace(/^["']|["']$/g, '').trim();
  }
  return out;
};

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function assertValidSkillName(name: string): void {
  if (!SKILL_NAME_RE.test(name)) {
    throw new CliError(`invalid skill name "${name}" (must match ${SKILL_NAME_RE.source})`);
  }
}

/** Check whether a directory contains any symbolic links (optionally skipping dirs like `.venv`). */
function containsSymlink(root: string, skipNames?: ReadonlySet<string>, rel = ''): boolean {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (skipNames?.has(e.name)) continue;
    if (e.isSymbolicLink()) return true;
    if (e.isDirectory()) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (containsSymlink(root, skipNames, p)) return true;
    }
  }
  return false;
}

/** Write a file atomically via temp+rename, refusing to overwrite a symlink target (N-HI-1). */
function writeFileAtomic(path: string, data: string | Buffer): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new CliError(`refusing to overwrite symbolic link: ${path}`);
  } catch (err) {
    if (err instanceof CliError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true });
  const tmp = join(parent, `.${basename(path)}.tmp-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmp, data, { flag: 'wx' });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Verify an existing path is a real non-symlink directory (or does not exist yet). */
function assertRealDirOrAbsent(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new CliError(`${path} exists and is not a real directory`);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function walkFiles(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) out.push(...walkFiles(root, p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

/**
 * The skills under docs/agent-skills, made self-contained: references to other docs
 * (`docs/agent-skills/README.md`, `docs/app-sdk.md`, …) point at copies in the skill's
 * `references/` folder, since the docs tree is not next to an installed skill.
 */
export function readSkillBundles(docsDir: string): SkillBundle[] {
  const root = join(docsDir, 'agent-skills');
  const overview = readFileSync(join(root, 'README.md'), 'utf8')
    .replace(/\]\((opentruffle-[a-z0-9-]+)\/SKILL\.md\)/g, '](../../$1/SKILL.md)')
    .replace(/\]\(\.\.\/llms\.txt\)/g, '](llms.txt)');
  const llms = existsSync(join(docsDir, 'llms.txt')) ? readFileSync(join(docsDir, 'llms.txt')) : null;
  const bundles: SkillBundle[] = [];
  for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() || !existsSync(join(root, e.name, 'SKILL.md'))) continue;
    const dir = join(root, e.name);
    const files = new Map<string, Buffer>();
    for (const rel of walkFiles(dir)) files.set(rel, readFileSync(join(dir, rel)));
    let md = files.get('SKILL.md')!.toString('utf8');
    md = md.replaceAll('docs/agent-skills/README.md', `${REFERENCES}/${CONNECTING}`);
    md = md.replace(/`?docs\/([a-z0-9][a-z0-9-]*\.md)`?/g, (whole, file: string) => {
      const src = join(docsDir, file);
      if (!existsSync(src)) return whole;
      files.set(`${REFERENCES}/${file}`, readFileSync(src));
      return whole.replace(`docs/${file}`, `${REFERENCES}/${file}`);
    });
    if (!md.includes(`${REFERENCES}/${CONNECTING}`)) {
      md = `${md.trimEnd()}\n\nConnecting to the box, environment variables, the JSON output and exit-code rules: \`${REFERENCES}/${CONNECTING}\`.\n`;
    }
    files.set('SKILL.md', Buffer.from(md));
    files.set(`${REFERENCES}/${CONNECTING}`, Buffer.from(overview));
    if (llms) files.set(`${REFERENCES}/llms.txt`, llms);
    const fm = frontMatter(md);
    const skillName = fm.name || e.name;
    assertValidSkillName(skillName);
    bundles.push({ name: skillName, description: fm.description ?? '', files });
  }
  if (!bundles.length) throw new CliError(`no skills in ${root}`);
  return bundles;
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface SkillStamp {
  name: string;
  version: string;
  installed_at: string;
  files: Record<string, string>;
}

function readStamp(dir: string): SkillStamp | null {
  try {
    const s = JSON.parse(readFileSync(join(dir, SKILL_STAMP), 'utf8')) as SkillStamp;
    return s && typeof s.files === 'object' ? s : null;
  } catch {
    return null;
  }
}

/** The folder's files (without our stamp) → sha256. */
function currentHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of walkFiles(dir)) if (rel !== SKILL_STAMP) out[rel] = sha256(readFileSync(join(dir, rel)));
  return out;
}

const sameHashes = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && a[k] === b[k]);
};

export type SkillAction = 'installed' | 'updated' | 'unchanged' | 'replaced' | 'skipped';

export interface SkillResult {
  agent: AgentKind | 'custom';
  skill: string;
  path: string;
  action: SkillAction;
  reason?: string;
}

/** Write `files` into `dest` through a sibling temp folder, so a reader never sees half a skill. */
function writeFolder(dest: string, files: Map<string, Buffer>, stamp: SkillStamp): void {
  const parent = dirname(dest);
  mkdirSync(parent, { recursive: true });
  const tmp = join(parent, `.${basename(dest)}.tmp-${randomBytes(4).toString('hex')}`);
  const old = join(parent, `.${basename(dest)}.old-${randomBytes(4).toString('hex')}`);
  try {
    for (const [rel, data] of files) {
      const p = join(tmp, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, data);
    }
    writeFileSync(join(tmp, SKILL_STAMP), `${JSON.stringify(stamp, null, 2)}\n`);
    if (existsSync(dest)) renameSync(dest, old);
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
  }
}

/** Install one skill into a skills folder (`<skillsDir>/<name>/SKILL.md`). */
export function installSkill(
  bundle: SkillBundle,
  skillsDir: string,
  o: { agent: SkillResult['agent']; force: boolean; dryRun: boolean; version: string; now: number },
): SkillResult {
  assertValidSkillName(bundle.name);
  const rootDir = resolve(skillsDir);
  assertRealDirOrAbsent(rootDir);
  const dest = resolve(rootDir, bundle.name);
  if (dirname(dest) !== rootDir || basename(dest) !== bundle.name) {
    throw new CliError(`refusing skill path outside ${rootDir}: ${bundle.name}`);
  }
  const want: Record<string, string> = {};
  for (const [rel, data] of bundle.files) want[rel] = sha256(data);
  const base = { agent: o.agent, skill: bundle.name, path: dest };
  let action: SkillAction = 'installed';
  let destStat: ReturnType<typeof lstatSync> | null = null;
  try {
    destStat = lstatSync(dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (destStat) {
    if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
      if (!o.force) return { ...base, action: 'skipped', reason: `${dest} exists and is not a folder` };
      action = 'replaced';
    } else if (containsSymlink(dest)) {
      if (!o.force) {
        return {
          ...base,
          action: 'skipped',
          reason: 'contains a symbolic link (pass --force to replace it)',
        };
      }
      action = 'replaced';
    } else {
      const have = currentHashes(dest);
      const stamp = readStamp(dest);
      if (sameHashes(have, want)) {
        // Same content: atomically update the stamp so later updates know these files are ours.
        if (!o.dryRun && (!stamp || stamp.version !== o.version || !sameHashes(stamp.files, want))) {
          writeFileAtomic(
            join(dest, SKILL_STAMP),
            `${JSON.stringify({ name: bundle.name, version: o.version, installed_at: new Date(o.now).toISOString(), files: want }, null, 2)}\n`,
          );
        }
        return { ...base, action: 'unchanged' };
      }
      const pristine = stamp !== null && sameHashes(stamp.files, have);
      if (pristine) action = 'updated';
      else if (o.force) action = 'replaced';
      else {
        return {
          ...base,
          action: 'skipped',
          reason: stamp
            ? 'changed since it was installed (pass --force to overwrite your edits)'
            : 'a skill with this name that ot did not install is already there (pass --force to replace it)',
        };
      }
    }
  }
  if (!o.dryRun) {
    writeFolder(dest, bundle.files, {
      name: bundle.name,
      version: o.version,
      installed_at: new Date(o.now).toISOString(),
      files: want,
    });
  }
  return { ...base, action };
}

/** Where each agent reads skills from, for the user (`~`) or a project (the current directory). */
export function agentSkillsDir(
  agent: AgentKind,
  o: { env: Record<string, string | undefined>; home: string; project: string | null },
): string {
  if (o.project) return join(o.project, agent === 'claude' ? '.claude' : '.codex', 'skills');
  if (agent === 'claude') return join(o.env.CLAUDE_CONFIG_DIR || join(o.home, '.claude'), 'skills');
  return join(o.env.CODEX_HOME || join(o.home, '.codex'), 'skills');
}

/** `--agent` values (claude, codex, all), else the agents whose config folder exists (Claude Code if none). */
export function selectAgents(
  requested: string[],
  o: { env: Record<string, string | undefined>; home: string },
): AgentKind[] {
  const flat = requested.flatMap((r) => r.split(',')).map((r) => r.trim().toLowerCase());
  if (flat.length) {
    const out = new Set<AgentKind>();
    for (const r of flat) {
      if (r === 'all') for (const a of AGENTS) out.add(a);
      else if (r === 'claude' || r === 'claude-code') out.add('claude');
      else if (r === 'codex') out.add('codex');
      else throw new UsageError(`--agent must be claude, codex or all (got "${r}")`);
    }
    return [...out];
  }
  const found = AGENTS.filter((a) =>
    existsSync(
      a === 'claude' ? o.env.CLAUDE_CONFIG_DIR || join(o.home, '.claude') : o.env.CODEX_HOME || join(o.home, '.codex'),
    ),
  );
  return found.length ? found : ['claude'];
}

// ---------------------------------------------------------------------------
// Examples
// ---------------------------------------------------------------------------

export interface ExampleResult {
  name: string;
  path: string;
  action: 'copied' | 'updated' | 'replaced' | 'unchanged' | 'skipped';
  reason?: string;
}

/** Written into the examples folder: what `ot load examples` wrote (path → sha256), to tell its files from edits. */
export const EXAMPLES_STAMP = '.opentruffle-examples.json';

/** Folders a copy keeps (and never compares): virtualenvs, caches, the app's local data. */
const EXAMPLE_SKIP = new Set(['__pycache__', '.venv', 'data', '.pytest_cache', '.ruff_cache', 'node_modules']);
const copyFilter = (src: string) => !EXAMPLE_SKIP.has(basename(src)) && !src.endsWith('.pyc');
const exampleFile = (rel: string) => rel.split('/').every((s) => !EXAMPLE_SKIP.has(s)) && !rel.endsWith('.pyc');

/** An example's own files (relative path → sha256), without what running it leaves behind. */
function exampleHashes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of walkFiles(dir).filter(exampleFile)) out[rel] = sha256(readFileSync(join(dir, rel)));
  return out;
}

interface ExamplesStamp {
  version: string;
  installed_at: string;
  /** Path under the examples folder → sha256 of what ot wrote there. */
  files: Record<string, string>;
}

function readExamplesStamp(dest: string): ExamplesStamp {
  try {
    const s = JSON.parse(readFileSync(join(dest, EXAMPLES_STAMP), 'utf8')) as ExamplesStamp;
    if (s && typeof s.files === 'object' && s.files) return s;
  } catch {
    // none yet, or unreadable: nothing is known to be ours
  }
  return { version: '', installed_at: '', files: {} };
}

/** The stamp's entries under `prefix/`, relative to it. */
const stampedUnder = (files: Record<string, string>, prefix: string) => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) if (k.startsWith(`${prefix}/`)) out[k.slice(prefix.length + 1)] = v;
  return out;
};

/**
 * Remove an example's own files (not the folders in EXAMPLE_SKIP), then prune the folders that
 * are left empty, so a fresh copy can go in while the virtualenv and data stay.
 */
function clearExample(path: string): void {
  if (!lstatSync(path).isDirectory()) {
    rmSync(path, { force: true });
    return;
  }
  const prune = (dir: string): boolean => {
    let empty = true;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory() && !e.isSymbolicLink()) {
        if (EXAMPLE_SKIP.has(e.name) || !prune(p)) empty = false;
        else rmSync(p, { recursive: true, force: true });
      } else if (e.name.endsWith('.pyc')) empty = false;
      else rmSync(p, { force: true });
    }
    return empty;
  };
  prune(path);
}

function examplesReadme(names: string[], version: string): string {
  return `# opentruffle examples

Copied by \`ot load examples\` (ot ${version}). Each folder is a complete app you can deploy to a box:

${names.map((n) => `- \`${n}/\`: see \`${n}/README.md\``).join('\n')}

Start a new app from one of them with \`ot apps create <dir>\`, or work on a copy directly:

\`\`\`sh
ot apps validate ${names[0] ?? 'app-python'} --json             # manifest and files
ot apps deploy ${names[0] ?? 'app-python'} --dry-run --json     # the install plan, nothing changes
ot apps deploy ${names[0] ?? 'app-python'}                      # install it
ot apps deploy ${names[0] ?? 'app-python'} --update             # push a new version of the installed app
\`\`\`

\`docs/app-sdk.md\` is the manifest and SDK reference; \`docs/llms.txt\` summarises the CLI and APIs.
`;
}

/**
 * Copy the example apps (and a README plus the SDK docs) into `dest`. A copy ot wrote and
 * nobody changed since is updated to the current templates; one with edits is left alone
 * unless `force`. Virtualenvs, caches and data/ folders inside a copy are always kept.
 */
export function copyExamples(
  assets: AgentAssets,
  dest: string,
  o: { force: boolean; dryRun: boolean; version: string; now?: number },
): { examples: ExampleResult[]; files: ExampleResult[] } {
  if (!assets.templatesDir) {
    throw new CliError('cannot find the example apps (templates/); set OT_TEMPLATES_DIR to the templates folder');
  }
  const names = readdirSync(assets.templatesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(assets.templatesDir!, e.name, 'opentruffle.app.yaml')))
    .map((e) => e.name)
    .sort();
  if (!names.length) throw new CliError(`no example apps in ${assets.templatesDir}`);
  assertRealDirOrAbsent(dest);
  assertRealDirOrAbsent(join(dest, 'docs'));
  const stamp = readExamplesStamp(dest);
  const written: Record<string, string> = {};
  const record = (prefix: string, hashes: Record<string, string>) => {
    for (const [k, v] of Object.entries(hashes)) written[`${prefix}/${k}`] = v;
  };

  const examples: ExampleResult[] = [];
  for (const name of names) {
    const src = join(assets.templatesDir, name);
    const path = join(dest, name);
    const want = exampleHashes(src);
    let action: ExampleResult['action'] = 'copied';
    let pathStat: ReturnType<typeof lstatSync> | null = null;
    try {
      pathStat = lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (pathStat) {
      const hasLinks = !pathStat.isSymbolicLink() && pathStat.isDirectory() && containsSymlink(path, EXAMPLE_SKIP);
      const have = !pathStat.isSymbolicLink() && pathStat.isDirectory() && !hasLinks ? exampleHashes(path) : null;
      const ours = stampedUnder(stamp.files, name);
      if (have && sameHashes(have, want)) {
        record(name, want);
        examples.push({ name, path, action: 'unchanged' });
        continue;
      }
      if (have && Object.keys(ours).length && sameHashes(have, ours)) action = 'updated';
      else if (o.force) action = 'replaced';
      else {
        // Keep what is known about it, so a later run can still tell the user's edits apart.
        record(name, ours);
        examples.push({
          name,
          path,
          action: 'skipped',
          reason: hasLinks
            ? 'contains a symbolic link (pass --force to replace it)'
            : 'already there and changed (pass --force to replace it)',
        });
        continue;
      }
    }
    if (!o.dryRun) {
      if (pathStat) clearExample(path);
      mkdirSync(dest, { recursive: true });
      cpSync(src, path, { recursive: true, filter: copyFilter });
    }
    record(name, want);
    examples.push({ name, path, action });
  }

  // The README and docs next to the examples follow the same rule as the examples themselves.
  const extra = new Map<string, Buffer>([['README.md', Buffer.from(examplesReadme(names, o.version))]]);
  for (const doc of ['app-sdk.md', 'llms.txt']) {
    const src = join(assets.docsDir, doc);
    if (existsSync(src)) extra.set(`docs/${doc}`, readFileSync(src));
  }
  const files: ExampleResult[] = [];
  for (const [rel, data] of extra) {
    const path = join(dest, rel);
    const want = sha256(data);
    let action: ExampleResult['action'] = 'copied';
    let fileStat: ReturnType<typeof lstatSync> | null = null;
    try {
      fileStat = lstatSync(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (fileStat) {
      const have = !fileStat.isSymbolicLink() && fileStat.isFile() ? sha256(readFileSync(path)) : null;
      if (have === want) {
        written[rel] = want;
        files.push({ name: rel, path, action: 'unchanged' });
        continue;
      }
      if (have !== null && stamp.files[rel] === have) action = 'updated';
      else if (o.force) action = 'replaced';
      else {
        if (stamp.files[rel]) written[rel] = stamp.files[rel];
        files.push({
          name: rel,
          path,
          action: 'skipped',
          reason: fileStat.isSymbolicLink()
            ? 'is a symbolic link (pass --force to replace it)'
            : 'changed since ot wrote it (pass --force to replace it)',
        });
        continue;
      }
    }
    if (!o.dryRun) {
      assertRealDirOrAbsent(dirname(path));
      if (fileStat) rmSync(path, { recursive: true, force: true });
      writeFileAtomic(path, data);
    }
    written[rel] = want;
    files.push({ name: rel, path, action });
  }

  const anyNotSkipped = [...examples, ...files].some((r) => r.action !== 'skipped');
  if (!o.dryRun && (anyNotSkipped || existsSync(join(dest, EXAMPLES_STAMP)))) {
    const next: ExamplesStamp = {
      version: o.version,
      installed_at: new Date(o.now ?? Date.now()).toISOString(),
      files: written,
    };
    writeFileAtomic(join(dest, EXAMPLES_STAMP), `${JSON.stringify(next, null, 2)}\n`);
  }
  return { examples, files };
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

const homeOf = (ctx: Ctx) => ctx.env.HOME || homedir();
const tilde = (ctx: Ctx, p: string) => {
  const home = homeOf(ctx);
  return p === home || p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
};

interface LoadPlan {
  skills: boolean;
  examples: boolean;
}

function runSkills(ctx: Ctx, a: Args, assets: AgentAssets): SkillResult[] {
  const bundles = readSkillBundles(assets.docsDir);
  const only = list(a, 'skill');
  const chosen = only.length ? bundles.filter((b) => only.includes(b.name)) : bundles;
  const unknown = only.filter((n) => !bundles.some((b) => b.name === n));
  if (unknown.length) {
    throw new UsageError(`unknown skill ${unknown.join(', ')} (available: ${bundles.map((b) => b.name).join(', ')})`);
  }
  const custom = str(a, 'dir');
  if (custom && (list(a, 'agent').length || bool(a, 'project'))) {
    throw new UsageError('--dir replaces --agent and --project');
  }
  const home = homeOf(ctx);
  const targets: { agent: SkillResult['agent']; dir: string }[] = custom
    ? [{ agent: 'custom', dir: resolve(ctx.deps.cwd, custom) }]
    : selectAgents(list(a, 'agent'), { env: ctx.env, home }).map((agent) => ({
        agent,
        dir: agentSkillsDir(agent, { env: ctx.env, home, project: bool(a, 'project') ? ctx.deps.cwd : null }),
      }));
  const results: SkillResult[] = [];
  for (const t of targets) {
    for (const b of chosen) {
      try {
        results.push(
          installSkill(b, t.dir, {
            agent: t.agent,
            force: bool(a, 'force'),
            dryRun: bool(a, 'dry-run'),
            version: ctx.deps.version,
            now: ctx.deps.now(),
          }),
        );
      } catch (err) {
        results.push({
          agent: t.agent,
          skill: b.name,
          path: join(t.dir, b.name),
          action: 'skipped',
          reason: errorMessage(err),
        });
      }
    }
  }
  return results;
}

function report(
  ctx: Ctx,
  a: Args,
  plan: LoadPlan,
  skills: SkillResult[],
  ex: { examples: ExampleResult[]; files: ExampleResult[] },
  dest: string,
) {
  const dryRun = bool(a, 'dry-run');
  const { examples, files } = ex;
  const skipped = [...skills, ...examples, ...files].filter((r) => r.action === 'skipped');
  const ok = skipped.length === 0;
  if (ctx.json) {
    ctx.printJson({
      ok,
      dry_run: dryRun,
      ...(plan.skills ? { skills } : {}),
      ...(plan.examples ? { examples, example_files: files, examples_dir: dest } : {}),
    });
    return ok ? EXIT.ok : EXIT.error;
  }
  const verb = (s: string) => (dryRun ? `would be ${s}` : s);
  if (plan.skills) {
    const byAgent = new Map<string, SkillResult[]>();
    for (const r of skills) byAgent.set(r.agent, [...(byAgent.get(r.agent) ?? []), r]);
    for (const [agent, rs] of byAgent) {
      const where = tilde(ctx, dirname(rs[0]!.path));
      ctx.out(`${agent === 'claude' ? 'Claude Code' : agent === 'codex' ? 'Codex' : 'Skills'} (${where}):`);
      for (const r of rs) ctx.out(`  ${r.skill.padEnd(20)} ${verb(r.action)}${r.reason ? `: ${r.reason}` : ''}`);
    }
  }
  if (plan.examples) {
    ctx.out(`Examples (${tilde(ctx, dest)}):`);
    for (const r of examples) ctx.out(`  ${r.name.padEnd(20)} ${verb(r.action)}${r.reason ? `: ${r.reason}` : ''}`);
    for (const r of files.filter((f) => f.action !== 'unchanged')) {
      ctx.out(`  ${r.name.padEnd(20)} ${verb(r.action)}${r.reason ? `: ${r.reason}` : ''}`);
    }
  }
  if (!dryRun && plan.skills && skills.some((r) => r.action !== 'skipped')) {
    ctx.out('');
    ctx.out('Start a new agent session to pick up the skills. Then connect it to the box, for example:');
    ctx.out('  ot whoami                      # the agent runs ot as you; log in first with `ot login`');
    ctx.out('  claude mcp add --transport http opentruffle "$OT_URL/mcp" --header "Authorization: Bearer $OT_API_KEY"');
  }
  if (!ok) ctx.err(`${skipped.length} item(s) skipped; see above`);
  return ok ? EXIT.ok : EXIT.error;
}

const SKILL_OPTIONS = {
  agent: {
    type: 'string',
    multiple: true,
    value: '<claude|codex|all>',
    description: 'which coding agent (default: the ones set up on this machine, else Claude Code)',
  },
  project: {
    type: 'boolean',
    description: "install into this directory's .claude/skills or .codex/skills instead of your home",
  },
  dir: { type: 'string', value: '<dir>', description: 'install into this skills folder instead' },
  skill: { type: 'string', multiple: true, value: '<name>', description: 'only this skill' },
} as const satisfies Command['options'];

const EXAMPLE_OPTIONS = {
  dest: {
    type: 'string',
    value: '<dir>',
    description: 'where to put the example apps (default ./opentruffle-examples)',
  },
} as const satisfies Command['options'];

const COMMON_OPTIONS = {
  force: { type: 'boolean', short: 'f', description: 'overwrite skills or examples you changed' },
  'dry-run': { type: 'boolean', short: 'n', description: 'show what would be written; change nothing' },
  docs: { type: 'string', value: '<dir>', description: 'docs folder to read the skills from (default: found)' },
} as const satisfies Command['options'];

function loadRunner(plan: LoadPlan): Command['run'] {
  return async (ctx, a) => {
    const assets = findAgentAssets(ctx.env, str(a, 'docs') ? resolve(ctx.deps.cwd, str(a, 'docs')!) : undefined);
    const dest = resolve(ctx.deps.cwd, str(a, 'dest') ?? 'opentruffle-examples');
    const skills = plan.skills ? runSkills(ctx, a, assets) : [];
    const examples = plan.examples
      ? copyExamples(assets, dest, {
          force: bool(a, 'force'),
          dryRun: bool(a, 'dry-run'),
          version: ctx.deps.version,
          now: ctx.deps.now(),
        })
      : { examples: [], files: [] };
    return report(ctx, a, plan, skills, examples, dest);
  };
}

export const loadCommand: Command = {
  name: 'load',
  summary: 'install the agent skills and example apps for coding agents (Claude Code, Codex)',
  description: `Skills are SKILL.md folders (opentruffle-convo, -apps, -ops, -api) that teach a coding agent
to drive the box with \`ot\`; they go to ~/.claude/skills (Claude Code) and ~/.codex/skills
(Codex). Running it again updates them; a skill you edited is kept unless you pass --force.
Examples are complete apps to start from, copied into ./opentruffle-examples; running it again
updates the copies you did not change (their .venv, caches and data/ are always kept).

Examples:
  ot load all
  ot load skills --agent codex
  ot load skills --project --json
  ot load examples --dest ~/src/ot-examples`,
  subcommands: [
    {
      name: 'all',
      summary: 'install the skills and copy the examples',
      maxPositionals: 0,
      options: { ...SKILL_OPTIONS, ...EXAMPLE_OPTIONS, ...COMMON_OPTIONS },
      run: loadRunner({ skills: true, examples: true }),
    },
    {
      name: 'skills',
      summary: "install the agent skills into Claude Code's and Codex's skills folders",
      maxPositionals: 0,
      options: { ...SKILL_OPTIONS, ...COMMON_OPTIONS },
      run: loadRunner({ skills: true, examples: false }),
    },
    {
      name: 'examples',
      summary: 'copy the example apps into a folder',
      maxPositionals: 0,
      options: { ...EXAMPLE_OPTIONS, ...COMMON_OPTIONS },
      run: loadRunner({ skills: false, examples: true }),
    },
  ],
};
