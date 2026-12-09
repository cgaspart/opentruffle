import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppManifest, InstallStep, ScheduleSpec } from '@opentruffle/shared';
import { describe, expect, it } from 'vitest';
import {
  ALPHAVANTAGE_BUNDLE_ID,
  alphavantage,
  archive,
  arxiv,
  builtinApps,
  files,
  github,
  homeassistant,
  notion,
  spotify,
  tools,
} from '../src/index.js';
import { fakeConn, silentLogger } from './helpers.js';

describe('builtinApps registry', () => {
  it('lists every connector of this chunk once, with unique bundle ids', () => {
    for (const app of [spotify, notion, github, homeassistant, files, alphavantage, arxiv, archive]) {
      expect(builtinApps).toContain(app);
    }
    const ids = builtinApps.map((a) => a.manifest.bundle_id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain(ALPHAVANTAGE_BUNDLE_ID);
  });

  it.each(builtinApps.map((a) => [a.manifest.bundle_id, a] as const))('%s has a valid manifest', (_id, app) => {
    const m = AppManifest.parse(app.manifest);
    expect(m.bundle_id).toMatch(/^dev\.opentruffle\./);
    expect(m.phosphor_icon).toBeTruthy();
    expect(m.description.length).toBeGreaterThan(10);
    for (const s of app.installSteps ?? m.install_steps) InstallStep.parse(s);
    if (app.background) ScheduleSpec.parse(app.background.defaultSchedule);
    // A built-in app must offer tools or a background cycle.
    expect(Boolean(app.foreground) || Boolean(app.background)).toBe(true);
    // Text validators must be valid regular expressions.
    for (const s of m.install_steps) if (s.type === 'text' && s.validator) new RegExp(s.validator);
  });

  it.each(builtinApps.filter((a) => a.foreground).map((a) => [a.manifest.bundle_id, a] as const))(
    '%s tools have unique names, object schemas and annotations',
    (_id, app) => {
      const conn = fakeConn({ appId: app.manifest.bundle_id });
      const list = app.foreground!(conn);
      expect(list.length).toBeGreaterThan(0);
      const names = list.map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
      for (const t of list) {
        expect(t.name).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/);
        expect(t.description.length).toBeGreaterThan(5);
        expect(t.inputSchema.type).toBe('object');
        expect(typeof t.annotations).toBe('object');
      }
    },
  );

  it('exports the web tools provider as tools(deps)', () => {
    const p = tools({
      settings: { get: (() => undefined) as never },
      config: { engines: { searxng_url: 'http://127.0.0.1:7304' } },
      log: silentLogger(),
    });
    expect(p.tools({ threadKind: 'main' }).map((t) => t.name)).toEqual(['web_search', 'web_fetch']);
  });
});

describe('ot-searxng Quadlet', () => {
  const file = new URL('../../../deploy/quadlets/ot-searxng.container', import.meta.url).pathname;
  const text = readFileSync(file, 'utf8');
  const section = (name: string) => {
    const m = new RegExp(`^\\[${name}\\]\\n([\\s\\S]*?)(?=^\\[|$(?![\\s\\S]))`, 'm').exec(text);
    const out: Record<string, string[]> = {};
    for (const line of (m?.[1] ?? '').split('\n')) {
      const kv = /^([A-Za-z]+)=(.*)$/.exec(line);
      if (!kv) continue;
      const list = out[kv[1]!] ?? [];
      list.push(kv[2]!);
      out[kv[1]!] = list;
    }
    return out;
  };

  it('runs the pinned image on loopback port 7304 with the JSON-enabled settings', () => {
    const c = section('Container');
    expect(c.ContainerName).toEqual(['ot-searxng']);
    expect(c.Image).toEqual(['localhost/opentruffle/searxng:current']);
    expect(c.Pull).toEqual(['never']);
    expect(c.PublishPort).toEqual(['127.0.0.1:7304:8080']);
    expect(c.ReadOnly).toEqual(['true']);
    expect(c.DropCapability).toEqual(['ALL']);
    expect(c.Tmpfs).toEqual(['/tmp:rw,noexec,nosuid,size=64m']);
    expect(c.HealthCmd?.[0]).toContain('http://127.0.0.1:8080/healthz');
    expect(c.Volume?.[0]).toBe('%h/.config/opentruffle/searxng/settings.yml:/etc/searxng/settings.yml:ro,Z');
    expect(section('Install').WantedBy).toEqual(['default.target']);
  });

  it('ExecStartPre writes settings.yml once with json enabled and a random secret', () => {
    const pre = section('Service').ExecStartPre![0]!;
    // Undo systemd's escaping the way systemd does before running the command.
    const home = mkdtempSync(join(tmpdir(), 'ot-searx-home-'));
    const script = /^\/bin\/sh -c '([\s\S]*)'$/
      .exec(pre)![1]!
      .replace(/%h/g, home)
      .replace(/%%/g, '%')
      .replace(/\$\$/g, '$');
    execFileSync('/bin/sh', ['-c', script]);
    const settingsPath = join(home, '.config/opentruffle/searxng/settings.yml');
    const settings = readFileSync(settingsPath, 'utf8');
    expect(settings).toMatch(/^use_default_settings: true\n/);
    expect(settings).toContain('  formats: [html, json]\n');
    expect(settings).toContain('  limiter: false\n');
    const secret = /secret_key: (ot-[0-9a-f]+)/.exec(settings)?.[1];
    expect(secret).toMatch(/^ot-[0-9a-f]{64}$/);
    // Idempotent: a second start keeps the file (and its secret).
    execFileSync('/bin/sh', ['-c', script]);
    expect(readFileSync(settingsPath, 'utf8')).toBe(settings);
  });
});
