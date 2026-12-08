import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { findAgentAssets, readSkillBundles, SKILL_STAMP, selectAgents } from '../src/commands/load.js';
import { EXIT } from '../src/exit.js';
import { ot, type TestEnv, testEnv } from './helpers.js';

// `ot load all|skills|examples` (§1.6 D9/D10, `truffile load`): agent skills for Claude Code and
// Codex, and example apps, from the docs and templates of the release or checkout.

const REPO = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const DOCS = join(REPO, 'docs');
const SKILLS = readdirSync(join(DOCS, 'agent-skills'), { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

let t: TestEnv | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

type SkillsDoc = { ok: boolean; skills: { agent: string; skill: string; action: string; path: string }[] };

describe('ot load skills', () => {
  it('installs every skill into Claude Code, self-contained, and is idempotent', async () => {
    t = testEnv();
    const r = await ot(t, 'load', 'skills', '--agent', 'claude', '--json');
    expect(r.code).toBe(EXIT.ok);
    const doc = r.json<SkillsDoc>();
    expect(doc.ok).toBe(true);
    expect(doc.skills.map((s) => [s.agent, s.skill, s.action])).toEqual(SKILLS.map((s) => ['claude', s, 'installed']));
    const root = join(t.dir, '.claude', 'skills');
    expect(readdirSync(root).sort()).toEqual(SKILLS);

    // References to the docs tree point at copies inside the skill.
    const convo = readFileSync(join(root, 'opentruffle-convo', 'SKILL.md'), 'utf8');
    expect(convo).toMatch(/^---\nname: opentruffle-convo\n/);
    expect(convo).not.toContain('docs/agent-skills/README.md');
    expect(convo).toContain('references/connecting.md');
    const apps = readFileSync(join(root, 'opentruffle-apps', 'SKILL.md'), 'utf8');
    expect(apps).toContain('`references/app-sdk.md`');
    expect(readFileSync(join(root, 'opentruffle-apps', 'references', 'app-sdk.md'), 'utf8')).toBe(
      readFileSync(join(DOCS, 'app-sdk.md'), 'utf8'),
    );
    const connecting = readFileSync(join(root, 'opentruffle-ops', 'references', 'connecting.md'), 'utf8');
    expect(connecting).toContain('](../../opentruffle-convo/SKILL.md)');
    expect(existsSync(join(root, 'opentruffle-ops', 'references', 'llms.txt'))).toBe(true);
    const stamp = JSON.parse(readFileSync(join(root, 'opentruffle-api', SKILL_STAMP), 'utf8')) as {
      version: string;
      files: Record<string, string>;
    };
    expect(stamp.version).toBe('1.2.3-test');
    expect(Object.keys(stamp.files)).toContain('SKILL.md');

    const again = await ot(t, 'load', 'skills', '--agent', 'claude', '--json');
    expect(again.json<SkillsDoc>().skills.every((s) => s.action === 'unchanged')).toBe(true);
  });

  it('keeps a skill you edited unless --force, and updates pristine ones', async () => {
    t = testEnv();
    expect((await ot(t, 'load', 'skills', '--agent', 'claude')).code).toBe(EXIT.ok);
    const root = join(t.dir, '.claude', 'skills');
    writeFileSync(join(root, 'opentruffle-ops', 'SKILL.md'), 'my own notes\n');

    // A newer release ships a changed convo skill.
    const docs = join(t.dir, 'docs-next');
    cpSync(DOCS, docs, {
      recursive: true,
      filter: (p) => !p.includes(`${DOCS}/research`) && !p.includes(`${DOCS}/superpowers`),
    });
    const convoMd = join(docs, 'agent-skills', 'opentruffle-convo', 'SKILL.md');
    writeFileSync(convoMd, `${readFileSync(convoMd, 'utf8')}\nA new section.\n`);

    let r = await ot(t, 'load', 'skills', '--agent', 'claude', '--docs', docs, '--json');
    expect(r.code).toBe(EXIT.error);
    const actions = Object.fromEntries(r.json<SkillsDoc>().skills.map((s) => [s.skill, s.action]));
    expect(actions).toMatchObject({ 'opentruffle-convo': 'updated', 'opentruffle-ops': 'skipped' });
    expect(readFileSync(join(root, 'opentruffle-ops', 'SKILL.md'), 'utf8')).toBe('my own notes\n');
    expect(readFileSync(join(root, 'opentruffle-convo', 'SKILL.md'), 'utf8')).toContain('A new section.');

    r = await ot(t, 'load', 'skills', '--agent', 'claude', '--docs', docs, '--force');
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toMatch(/opentruffle-ops\s+replaced/);
    expect(readFileSync(join(root, 'opentruffle-ops', 'SKILL.md'), 'utf8')).toMatch(/^---\nname: opentruffle-ops/);
    // No temp folders are left behind.
    expect(readdirSync(root).filter((n) => n.startsWith('.'))).toEqual([]);
  });

  it('does not overwrite a same-named skill it did not install', async () => {
    t = testEnv();
    mkdirSync(join(t.dir, '.claude', 'skills', 'opentruffle-api'), { recursive: true });
    writeFileSync(join(t.dir, '.claude', 'skills', 'opentruffle-api', 'SKILL.md'), 'someone else\n');
    const r = await ot(t, 'load', 'skills', '--skill', 'opentruffle-api', '--json');
    expect(r.code).toBe(EXIT.error);
    expect(r.json<SkillsDoc>().skills).toEqual([
      expect.objectContaining({
        skill: 'opentruffle-api',
        action: 'skipped',
        reason: expect.stringMatching(/--force/),
      }),
    ]);
  });

  it('picks the agents that are set up, --project, --dir and Codex', async () => {
    t = testEnv();
    mkdirSync(join(t.dir, '.codex'));
    let r = await ot(t, 'load', 'skills', '--json');
    expect(new Set(r.json<SkillsDoc>().skills.map((s) => s.agent))).toEqual(new Set(['codex']));
    expect(existsSync(join(t.dir, '.codex', 'skills', 'opentruffle-convo', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(t.dir, '.claude'))).toBe(false);

    const project = join(t.dir, 'proj');
    mkdirSync(project);
    t.deps.cwd = project;
    r = await ot(t, 'load', 'skills', '--project', '--agent', 'all', '--skill', 'opentruffle-apps');
    expect(r.code).toBe(EXIT.ok);
    expect(existsSync(join(project, '.claude', 'skills', 'opentruffle-apps', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(project, '.codex', 'skills', 'opentruffle-apps', 'SKILL.md'))).toBe(true);
    expect(r.out).toMatch(/Claude Code \(~\/proj\/\.claude\/skills\):/);

    r = await ot(t, 'load', 'skills', '--dir', 'agent-skills', '--json');
    expect(r.json<SkillsDoc>().skills.every((s) => s.agent === 'custom')).toBe(true);
    expect(readdirSync(join(project, 'agent-skills')).sort()).toEqual(SKILLS);

    expect((await ot(t, 'load', 'skills', '--dir', 'x', '--agent', 'claude')).code).toBe(EXIT.usage);
    expect((await ot(t, 'load', 'skills', '--agent', 'cursor')).code).toBe(EXIT.usage);
    expect((await ot(t, 'load', 'skills', '--skill', 'nope')).code).toBe(EXIT.usage);
  });

  it('--dry-run writes nothing', async () => {
    t = testEnv();
    const r = await ot(t, 'load', 'all', '--dry-run');
    expect(r.code).toBe(EXIT.ok);
    expect(r.out).toMatch(/opentruffle-convo\s+would be installed/);
    expect(r.out).toMatch(/app-python\s+would be copied/);
    expect(existsSync(join(t.dir, '.claude'))).toBe(false);
    expect(existsSync(join(t.dir, 'opentruffle-examples'))).toBe(false);
  });

  it('`ot load` alone shows its subcommands', async () => {
    t = testEnv();
    const r = await ot(t, 'load');
    expect(r.code).toBe(EXIT.usage);
    expect(r.err).toMatch(/all\s+install the skills and copy the examples/);
  });
});

describe('ot load examples', () => {
  it('copies the example apps with a README and the SDK docs, then leaves your edits alone', async () => {
    t = testEnv();
    let r = await ot(t, 'load', 'examples', '--json');
    expect(r.code).toBe(EXIT.ok);
    const dest = join(t.dir, 'opentruffle-examples');
    expect(r.json()).toEqual({
      ok: true,
      dry_run: false,
      examples: [{ name: 'app-python', path: join(dest, 'app-python'), action: 'copied' }],
      example_files: [
        { name: 'README.md', path: join(dest, 'README.md'), action: 'copied' },
        { name: 'docs/app-sdk.md', path: join(dest, 'docs', 'app-sdk.md'), action: 'copied' },
        { name: 'docs/llms.txt', path: join(dest, 'docs', 'llms.txt'), action: 'copied' },
      ],
      examples_dir: dest,
    });
    expect(existsSync(join(dest, 'app-python', 'opentruffle.app.yaml'))).toBe(true);
    expect(readFileSync(join(dest, 'README.md'), 'utf8')).toContain('ot apps deploy app-python --update');
    expect(existsSync(join(dest, 'docs', 'app-sdk.md'))).toBe(true);
    expect(existsSync(join(dest, 'docs', 'llms.txt'))).toBe(true);

    r = await ot(t, 'load', 'examples', '--json');
    expect(r.json<{ examples: { action: string }[] }>().examples[0]!.action).toBe('unchanged');

    writeFileSync(join(dest, 'app-python', 'README.md'), 'mine\n');
    r = await ot(t, 'load', 'examples');
    expect(r.code).toBe(EXIT.error);
    expect(r.out).toMatch(/app-python\s+skipped: already there and changed/);
    expect(readFileSync(join(dest, 'app-python', 'README.md'), 'utf8')).toBe('mine\n');
    r = await ot(t, 'load', 'examples', '--force', '--dest', dest);
    expect(r.code).toBe(EXIT.ok);
    expect(readFileSync(join(dest, 'app-python', 'README.md'), 'utf8')).not.toBe('mine\n');
  });

  it('ignores what running an example leaves behind, and keeps it on --force', async () => {
    t = testEnv();
    expect((await ot(t, 'load', 'examples')).code).toBe(EXIT.ok);
    const app = join(t.dir, 'opentruffle-examples', 'app-python');
    // `uv run pytest` and the app itself leave these behind.
    mkdirSync(join(app, '.venv', 'bin'), { recursive: true });
    writeFileSync(join(app, '.venv', 'bin', 'python'), 'venv');
    mkdirSync(join(app, '__pycache__'), { recursive: true });
    writeFileSync(join(app, '__pycache__', 'app.cpython-314.pyc'), 'pyc');
    mkdirSync(join(app, 'data'), { recursive: true });
    writeFileSync(join(app, 'data', 'state.json'), '{}');
    let r = await ot(t, 'load', 'examples', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json<{ examples: { action: string }[] }>().examples[0]!.action).toBe('unchanged');

    writeFileSync(join(app, 'README.md'), 'mine\n');
    r = await ot(t, 'load', 'examples', '--force', '--json');
    expect(r.code).toBe(EXIT.ok);
    expect(r.json<{ examples: { action: string }[] }>().examples[0]!.action).toBe('replaced');
    expect(readFileSync(join(app, 'README.md'), 'utf8')).not.toBe('mine\n');
    expect(readFileSync(join(app, '.venv', 'bin', 'python'), 'utf8')).toBe('venv');
    expect(readFileSync(join(app, 'data', 'state.json'), 'utf8')).toBe('{}');
  });

  it('updates untouched copies after an upgrade, and keeps edited ones and an edited README', async () => {
    t = testEnv();
    // A release of our own, whose template and docs change between two runs.
    const release = join(t.dir, 'release');
    cpSync(DOCS, join(release, 'docs'), { recursive: true });
    cpSync(join(REPO, 'templates'), join(release, 'templates'), {
      recursive: true,
      filter: (p) => !/(^|\/)(\.venv|__pycache__|data|\.pytest_cache)$/.test(p),
    });
    const load = (...args: string[]) => ot(t!, 'load', 'examples', '--docs', join(release, 'docs'), ...args);
    expect((await load()).code).toBe(EXIT.ok);
    const dest = join(t.dir, 'opentruffle-examples');

    writeFileSync(join(release, 'templates', 'app-python', 'NEW.md'), 'new in this release\n');
    writeFileSync(join(release, 'docs', 'llms.txt'), 'new llms\n');
    let r = await load('--json');
    expect(r.code).toBe(EXIT.ok);
    const doc = r.json<{ examples: { action: string }[]; example_files: { name: string; action: string }[] }>();
    expect(doc.examples[0]!.action).toBe('updated');
    expect(doc.example_files.find((f) => f.name === 'docs/llms.txt')!.action).toBe('updated');
    expect(readFileSync(join(dest, 'app-python', 'NEW.md'), 'utf8')).toBe('new in this release\n');
    expect(readFileSync(join(dest, 'docs', 'llms.txt'), 'utf8')).toBe('new llms\n');

    // Edits are kept: the example's and the README's.
    writeFileSync(join(dest, 'app-python', 'NEW.md'), 'my notes\n');
    writeFileSync(join(dest, 'README.md'), 'my readme\n');
    writeFileSync(join(release, 'templates', 'app-python', 'NEW.md'), 'newer\n');
    r = await load();
    expect(r.code).toBe(EXIT.error);
    expect(r.out).toMatch(/app-python\s+skipped: already there and changed/);
    expect(r.out).toMatch(/README\.md\s+skipped: changed since ot wrote it/);
    expect(readFileSync(join(dest, 'app-python', 'NEW.md'), 'utf8')).toBe('my notes\n');
    expect(readFileSync(join(dest, 'README.md'), 'utf8')).toBe('my readme\n');
    // …and still recognised as edits on the next run.
    r = await load();
    expect(r.code).toBe(EXIT.error);
    r = await load('--force');
    expect(r.code).toBe(EXIT.ok);
    expect(readFileSync(join(dest, 'app-python', 'NEW.md'), 'utf8')).toBe('newer\n');
    expect(readFileSync(join(dest, 'README.md'), 'utf8')).toContain('# opentruffle examples');
  });

  it('load all does both', async () => {
    t = testEnv();
    const r = await ot(t, 'load', 'all', '--agent', 'claude', '--dest', 'ex');
    expect(r.code).toBe(EXIT.ok);
    expect(existsSync(join(t.dir, '.claude', 'skills', 'opentruffle-apps', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(t.dir, 'ex', 'app-python', 'opentruffle.app.yaml'))).toBe(true);
    expect(r.out).toMatch(/claude mcp add --transport http opentruffle/);
  });
});

describe('finding the skills', () => {
  it('finds the docs and templates of the checkout, or $OT_DOCS_DIR', () => {
    expect(findAgentAssets({})).toEqual({ docsDir: DOCS, templatesDir: join(REPO, 'templates') });
    expect(() => findAgentAssets({}, '/nonexistent')).not.toThrow();
    expect(readSkillBundles(DOCS).map((b) => b.name)).toEqual(SKILLS);
    expect(readSkillBundles(DOCS).every((b) => b.description.length > 20)).toBe(true);
  });

  it('defaults to Claude Code when no agent is set up', () => {
    expect(selectAgents([], { env: {}, home: '/nonexistent' })).toEqual(['claude']);
    expect(selectAgents(['claude,codex'], { env: {}, home: '/x' })).toEqual(['claude', 'codex']);
  });
});
