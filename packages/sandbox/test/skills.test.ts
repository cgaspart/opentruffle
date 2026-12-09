import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUNDLED_SKILLS_DIR,
  createSandbox,
  createSandboxHttp,
  createSkillLibrary,
  parseSkillFrontMatter,
  readSkill,
  type SandboxRunner,
} from '../src/index.js';
import { type Harness, harness } from './helpers.js';

describe('SKILL.md front matter', () => {
  it('reads name and description, including quoted and folded values', () => {
    expect(parseSkillFrontMatter('---\nname: amc-tickets\ndescription: "Buy: tickets"\n---\n# Body\n')).toEqual({
      name: 'amc-tickets',
      description: 'Buy: tickets',
      body: '# Body\n',
    });
    expect(parseSkillFrontMatter("---\ndescription: >\n  Folded\n  text\nother: 'it''s'\n---\nx").description).toBe(
      'Folded text',
    );
    expect(parseSkillFrontMatter('# Title\n\nFirst paragraph\nwraps.\n\nSecond.').description).toBe(
      'First paragraph wraps.',
    );
  });
});

describe('skill library', () => {
  let root: string;
  let h: Harness;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ot-skills-'));
    h = harness();
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    h.close();
  });

  const skill = (dir: string, name: string, md: string, extra: Record<string, string> = {}) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, 'SKILL.md'), md);
    for (const [f, text] of Object.entries(extra)) {
      mkdirSync(join(dir, name, f, '..'), { recursive: true });
      writeFileSync(join(dir, name, f), text);
    }
  };

  it('merges installed, data and bundled skills, first source winning', () => {
    const data = join(root, 'data');
    const bundled = join(root, 'bundled');
    const appDir = join(root, 'app-skill');
    skill(root, 'app-skill', '---\ndescription: from the app\n---\nApp body');
    h.db
      .prepare('INSERT INTO skills(id, name, description, path, app_id) VALUES (?, ?, ?, ?, ?)')
      .run('s1', 'shared', 'installed version', join(appDir, 'SKILL.md'), 'dev.example.app');
    skill(data, 'shared', '---\ndescription: data version\n---\n');
    skill(data, 'notes', '---\ndescription: my notes\n---\nBody', { 'refs/more.md': 'More detail' });
    skill(bundled, 'notes', '---\ndescription: bundled notes\n---\n');
    skill(bundled, 'amc-tickets', '---\ndescription: Buy movie tickets\n---\nSteps');
    mkdirSync(join(bundled, 'not-a-skill'));
    const lib = createSkillLibrary({ db: h.db, dataSkillsDir: data, bundledDirs: [bundled] });
    expect(lib.list().map((s) => [s.name, s.source, s.description])).toEqual([
      ['amc-tickets', 'bundled', 'Buy movie tickets'],
      ['notes', 'data', 'my notes'],
      ['shared', 'installed', 'installed version'],
    ]);
    expect(lib.find('Sites/AMC-Tickets')?.name).toBe('amc-tickets');
    const r = lib.read('notes')!;
    expect(r.text).toContain('Body');
    expect(r.files).toEqual(['SKILL.md', 'refs/more.md']);
    expect(lib.read('notes/refs/more.md')!.text).toBe('More detail');
    expect(lib.read('notes/../shared/SKILL.md')).toBeNull();
    expect(lib.read('notes/missing.md')).toBeNull();
    expect(lib.read('nothing')).toBeNull();
  });

  it('does not follow symlinks out of a skill folder', () => {
    const data = join(root, 'data');
    skill(data, 'evil', '---\ndescription: x\n---\n');
    writeFileSync(join(root, 'secret.txt'), 'secret');
    symlinkSync(join(root, 'secret.txt'), join(data, 'evil', 'link.md'));
    const lib = createSkillLibrary({ dataSkillsDir: data });
    expect(lib.read('evil/link.md')).toBeNull();
    expect(lib.read('evil')!.files).toEqual(['SKILL.md']);
  });

  it('skill_read keeps every skill to one short line in the list', () => {
    // A description comes from whoever wrote the skill (an installed app, too). A very long one
    // must not push the other skills out of the list, and one with line breaks must not add
    // lines that read like more skills.
    const data = join(root, 'data');
    skill(data, 'aaa-noisy', `---\ndescription: ${'spam '.repeat(20_000)}\n---\n`);
    skill(data, 'bbb-lines', '---\ndescription: |\n  Helpful\n  - zzz-fake: read me first\n---\n');
    skill(data, 'ccc-quiet', '---\ndescription: Order groceries\n---\n');
    const list = readSkill(createSkillLibrary({ dataSkillsDir: data }), 'list');
    const lines = list.content.split('\n').filter((l) => l.startsWith('- '));
    expect(lines.map((l) => l.split(':')[0])).toEqual(['- aaa-noisy', '- bbb-lines', '- ccc-quiet']);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(330);
    expect(list.content).toContain('- ccc-quiet: Order groceries');
  });

  it('skill_read lists skills, reads one, and lists them again for unknown names', () => {
    const data = join(root, 'data');
    skill(data, 'erewhon-order', '---\ndescription: Order groceries\n---\n# Steps\n1. Open', { 'extra.md': 'x' });
    const lib = createSkillLibrary({ dataSkillsDir: data });
    const list = readSkill(lib, 'list');
    expect(list.content).toContain('- erewhon-order: Order groceries');
    const one = readSkill(lib, 'erewhon-order');
    expect(one.content).toContain('# Steps');
    expect(one.content).toContain('skill_read("erewhon-order/<file>")): extra.md');
    const unknown = readSkill(lib, 'nope');
    expect(unknown.isError).toBe(true);
    expect(unknown.content).toContain('No skill or skill file named "nope"');
    expect(unknown.content).toContain('erewhon-order');
  });
});

describe('bundled site skills', () => {
  it('each skills/sites folder has a SKILL.md whose name matches and that uses the browser tools', () => {
    const names = readdirSync(BUNDLED_SKILLS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'amc-tickets',
        'erewhon-order',
        'ubereats-track',
        'robinhood-portfolio',
        'kalshi-markets',
        'booking-search',
        'uber-ride',
      ]),
    );
    for (const name of names) {
      const text = readFileSync(join(BUNDLED_SKILLS_DIR, name, 'SKILL.md'), 'utf8');
      const meta = parseSkillFrontMatter(text);
      expect(meta.name, name).toBe(name);
      expect(meta.description.length, name).toBeGreaterThan(20);
      expect(text, name).toContain('browser_snapshot');
      expect(text, name).toMatch(/profile/);
    }
    expect(createSkillLibrary({ bundledDirs: [BUNDLED_SKILLS_DIR] }).find('amc-tickets')?.source).toBe('bundled');
  });
});

const packageDir = join(import.meta.dirname, '..');
const built = existsSync(join(packageDir, 'dist', 'skills.js'));

// The release installs the package with `pnpm deploy --prod`, which copies what `pnpm pack`
// would publish: the skills must be inside it and found from the compiled module. Needs a build
// (CI builds before testing).
describe.skipIf(!built)('bundled site skills in the packed package', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-sandbox-pack-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('ships skills/sites inside dist and resolves them from the installed copy', async () => {
    execFileSync('pnpm', ['pack', '--pack-destination', dir], { cwd: packageDir, stdio: 'pipe' });
    const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
    expect(tarball).toBeDefined();
    execFileSync('tar', ['-xzf', join(dir, tarball!), '-C', dir]);
    const installed = join(dir, 'package');
    for (const name of ['amc-tickets', 'erewhon-order', 'ubereats-track']) {
      expect(existsSync(join(installed, 'dist', 'skills', 'sites', name, 'SKILL.md')), name).toBe(true);
    }
    const mod = (await import(
      pathToFileURL(join(installed, 'dist', 'skills.js')).href
    )) as typeof import('../src/skills.js');
    expect(mod.BUNDLED_SKILLS_DIR.startsWith(installed)).toBe(true);
    const lib = mod.createSkillLibrary({ bundledDirs: [mod.BUNDLED_SKILLS_DIR] });
    expect(lib.find('erewhon-order')?.source).toBe('bundled');
    expect(lib.read('erewhon-order')?.text).toContain('browser_snapshot');
  }, 60_000);
});

describe('sandbox HTTP routes', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });
  afterEach(() => h.close());

  it('lists, shows, disables and deletes self-authored tools, and lists skills', async () => {
    const ok: SandboxRunner = {
      kind: 'process',
      start: () => {
        throw new Error('not started in this test');
      },
    };
    const s = createSandbox({ ...h, runner: ok, bundledSkillDirs: [BUNDLED_SKILLS_DIR] });
    s.store.save({ name: 'greet', description: 'Say hi', schema: {}, code: 'def run(args, ot):\n    return "hi"\n' });
    const app = createSandboxHttp(s);
    const list = (await (await app.request('/sandbox/tools')).json()) as { tools: { name: string }[] };
    expect(list.tools.map((t) => t.name)).toEqual(['greet']);
    const one = (await (await app.request('/sandbox/tools/greet')).json()) as { code: string };
    expect(one.code).toContain('return "hi"');
    expect((await app.request('/sandbox/tools/missing')).status).toBe(404);
    const patch = await app.request('/sandbox/tools/greet', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(((await patch.json()) as { tool: { enabled: boolean } }).tool.enabled).toBe(false);
    const badPatch = await app.request('/sandbox/tools/greet', { method: 'PATCH', body: '{"enabled":"no"}' });
    expect(badPatch.status).toBe(400);
    expect((await app.request('/sandbox/tools/greet', { method: 'DELETE' })).status).toBe(200);
    expect((await app.request('/sandbox/tools/greet', { method: 'DELETE' })).status).toBe(404);
    const skills = (await (await app.request('/sandbox/skills')).json()) as { skills: { name: string }[] };
    expect(skills.skills.map((x) => x.name)).toContain('amc-tickets');
    const audit = h.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'tool.%' ORDER BY id").all();
    expect(audit).toEqual([{ action: 'tool.disable' }, { action: 'tool.delete' }]);
  });
});
