import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT, TEMPLATE_DIR } from './helpers.js';

// The Python template must build on its own (with Podman, from its own directory as the build
// context): the SDK is not published, so the template vendors a copy of sdk/python.

const SDK_DIR = join(REPO_ROOT, 'sdk/python/opentruffle_app');
const VENDORED = join(TEMPLATE_DIR, 'vendor/opentruffle-app');

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (name === '__pycache__') return [];
    return statSync(p).isDirectory() ? files(p) : [p];
  });

describe('templates/app-python', () => {
  it('vendors an exact copy of the SDK sources', () => {
    const sdk = ['pyproject.toml', 'README.md', ...files(join(SDK_DIR, 'src')).map((f) => relative(SDK_DIR, f))].sort();
    const vendored = files(VENDORED)
      .map((f) => relative(VENDORED, f))
      .sort();
    expect(vendored).toEqual(sdk);
    for (const f of sdk) {
      expect(readFileSync(join(VENDORED, f), 'utf8'), `${f} is out of sync with sdk/python`).toBe(
        readFileSync(join(SDK_DIR, f), 'utf8'),
      );
    }
  });

  it('resolves the SDK from inside its own build context', () => {
    const pyproject = readFileSync(join(TEMPLATE_DIR, 'pyproject.toml'), 'utf8');
    expect(pyproject).toContain('"opentruffle-app==0.1.0"');
    expect(pyproject).toContain('opentruffle-app = { path = "vendor/opentruffle-app" }');
    expect(pyproject).not.toMatch(/\.\.\//);
    const version = /^version = "([^"]+)"/m.exec(readFileSync(join(VENDORED, 'pyproject.toml'), 'utf8'))?.[1];
    expect(version).toBe('0.1.0');
    const containerfile = readFileSync(join(TEMPLATE_DIR, 'Containerfile'), 'utf8');
    expect(containerfile).toMatch(/^COPY vendor \.\/vendor$/m);
    expect(containerfile).toMatch(/pip install --no-compile \.\/vendor\/opentruffle-app \./);
    for (const m of containerfile.matchAll(/^COPY (\S+) /gm)) expect(existsSync(join(TEMPLATE_DIR, m[1]!))).toBe(true);
  });

  // A real image build needs a container engine and the network (base image, hatchling).
  const engine = ['podman', 'docker'].find((b) => spawnSync(b, ['--version']).status === 0);
  it.skipIf(!process.env.OT_CONTAINER_TESTS || !engine)(
    'builds the Containerfile and lists the tools from the image',
    () => {
      const tag = `localhost/ot-template-test:${process.pid}`;
      const build = spawnSync(engine!, ['build', '-q', '-f', 'Containerfile', '-t', tag, '.'], {
        cwd: TEMPLATE_DIR,
        encoding: 'utf8',
      });
      expect(build.status, build.stderr).toBe(0);
      try {
        const run = spawnSync(engine!, ['run', '--rm', tag, 'python3', '-m', 'hello_app', 'tools'], {
          encoding: 'utf8',
        });
        expect(run.status, run.stderr).toBe(0);
        expect(JSON.parse(run.stdout).map((t: { name: string }) => t.name)).toEqual(
          expect.arrayContaining(['greet', 'add_note', 'list_notes']),
        );
      } finally {
        spawnSync(engine!, ['rmi', '-f', tag]);
      }
    },
    600_000,
  );
});
