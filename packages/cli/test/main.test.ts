import { describe, expect, it } from 'vitest';
import { COMMANDS, resolveCommand } from '../src/main.js';
import { ot, testEnv } from './helpers.js';

describe('ot routing and help', () => {
  it('resolves subcommands past leading options', () => {
    expect(resolveCommand(['apps', 'deploy', './x']).path.map((c) => c.name)).toEqual(['ot', 'apps', 'deploy']);
    const r = resolveCommand(['convo', '--thread', '3', 'send', 'hi']);
    expect(r.path.map((c) => c.name)).toEqual(['ot', 'convo', 'send']);
    expect(r.rest).toEqual(['--thread', '3', 'hi']);
    // A message that is not a subcommand goes to `convo` itself.
    expect(resolveCommand(['convo', 'hello', 'there']).path.map((c) => c.name)).toEqual(['ot', 'convo']);
    expect(resolveCommand(['users', 'clear-other']).path.map((c) => c.name)).toEqual(['ot', 'devices', 'clear-other']);
  });

  it('has the core command verbs', () => {
    const names = COMMANDS.map((c) => c.name);
    for (const v of [
      'scan',
      'connect',
      'apps',
      'connections',
      'convo',
      'infer',
      'models',
      'doctor',
      'profile',
      'airgap',
      'backup',
      'restore',
      'reset',
      'status',
    ]) {
      expect(names).toContain(v);
    }
  });

  it('prints help, versions and exit codes', async () => {
    const t = testEnv();
    expect((await ot(t)).out).toMatch(/Usage: ot <command>/);
    expect((await ot(t, '--version')).out.trim()).toBe('1.2.3-test');
    expect((await ot(t, 'help', 'exit-codes')).out).toMatch(/124 +timed out/);
    const h = await ot(t, 'convo', '--help');
    expect(h.code).toBe(0);
    expect(h.out).toMatch(/Usage: ot convo/);
    expect((await ot(t, 'help', 'apps', 'deploy')).out).toMatch(/--dry-run/);
    const missing = await ot(t, 'apps');
    expect(missing.code).toBe(2);
    expect(missing.err).toMatch(/Commands:/);
    const bad = await ot(t, 'apps', 'explode', '--json');
    expect(bad.code).toBe(2);
    expect(bad.json()).toMatchObject({ ok: false, exit_code: 2 });
    t.cleanup();
  });
});
