import { writeFileSync } from 'node:fs';
import type { CliResult, CliRunner } from '../src/index.js';

// A scripted agent-browser CLI: a tiny site with a form, emitting the same `--json` envelopes as
// agent-browser 0.45.0 (recorded from the real CLI against a local page).

export interface FakePage {
  title: string;
  /** ref id (without @) → element */
  elements: Record<string, { role: string; name: string; href?: string; submits?: string; options?: string[] }>;
}

export interface FakeCall {
  args: string[];
  env: Record<string, string> | undefined;
  global: Record<string, string | true>;
  cmd: string[];
}

export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

export function fakeCli(site: Record<string, FakePage>) {
  const calls: FakeCall[] = [];
  const sessions = new Map<string, { url: string; values: Record<string, string>; gen: number }>();
  const ok = (data: Record<string, unknown>): CliResult => ({
    code: 0,
    stdout: `${JSON.stringify({ success: true, data: { lifecycle: { launched: false }, ...data }, error: null })}\n`,
    stderr: '',
  });
  const fail = (error: string): CliResult => ({
    code: 1,
    stdout: `${JSON.stringify({ success: false, data: null, error })}\n`,
    stderr: '',
  });
  let delayMs = 0;
  const run: CliRunner = async (all, o) => {
    const global: Record<string, string | true> = {};
    let i = 0;
    for (; i < all.length; i++) {
      const a = all[i]!;
      if (a === '--json' || a === '--headed') global[a.slice(2)] = true;
      else if (['--session', '--profile', '--args', '--executable-path'].includes(a)) global[a.slice(2)] = all[++i]!;
      else break;
    }
    const cmd = all.slice(i);
    if (o.signal?.aborted) return { code: null, stdout: '', stderr: 'killed', cancelled: true };
    calls.push({ args: all, env: o.env, global, cmd });
    if (delayMs) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, delayMs);
        o.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          r();
        });
      });
    }
    // Like nodeCliRunner: an aborted command is killed before it does anything.
    if (o.signal?.aborted) return { code: null, stdout: '', stderr: 'killed', cancelled: true };
    const name = String(global.session);
    const s = sessions.get(name) ?? { url: 'about:blank', values: {}, gen: 0 };
    sessions.set(name, s);
    const page = site[s.url];
    const el = (ref: string) => {
      const id = ref.replace(/^@/, '');
      if (!page?.elements[id]) return null;
      return page.elements[id]!;
    };
    const go = (url: string) => {
      s.url = url;
      s.gen++;
      s.values = {};
    };
    switch (cmd[0]) {
      case 'open': {
        const url = cmd[1] ?? 'about:blank';
        go(url);
        return ok({ url, title: site[url]?.title ?? '' });
      }
      case 'get':
        return cmd[1] === 'url' ? ok({ url: s.url }) : ok({ title: page?.title ?? '' });
      case 'snapshot': {
        if (!page) return ok({ origin: s.url, refs: {}, snapshot: '' });
        const lines = Object.entries(page.elements).map(
          ([id, e]) => `- ${e.role} "${e.name}" [ref=${id}]${s.values[id] ? `: ${s.values[id]}` : ''}`,
        );
        const refs = Object.fromEntries(
          Object.entries(page.elements).map(([id, e]) => [id, { role: e.role, name: e.name }]),
        );
        return ok({ origin: s.url, refs, snapshot: lines.join('\n') });
      }
      case 'click': {
        const e = el(cmd[1]!);
        if (!e) return fail(`Unknown ref: ${cmd[1]!.replace(/^@/, '')}`);
        if (e.href) go(e.href);
        if (e.submits) go(`${e.submits}?${new URLSearchParams(s.values)}`);
        return ok({ clicked: cmd[1] });
      }
      case 'fill': {
        if (cmd[2] !== '--') return fail('fill: expected -- before the text');
        const e = el(cmd[1]!);
        if (!e)
          return fail(
            `Ref ${cmd[1]} is from a document that is no longer loaded (the page navigated or the frame was removed). Take a new snapshot and use a fresh ref.`,
          );
        s.values[cmd[1]!.replace(/^@/, '')] = cmd[3]!;
        return ok({ filled: cmd[1] });
      }
      case 'press': {
        const submit = page && Object.values(page.elements).find((e) => e.submits);
        if (cmd.at(-1) === 'Enter' && submit) go(`${submit.submits}?${new URLSearchParams(s.values)}`);
        return ok({ pressed: cmd.at(-1) });
      }
      case 'select': {
        const e = el(cmd[1]!);
        if (!e?.options) return fail(`Unknown ref: ${cmd[1]}`);
        const v = cmd[3]!;
        if (!e.options.includes(v)) return fail(`No option matches "${v}"`);
        s.values[cmd[1]!.replace(/^@/, '')] = v;
        return ok({ selected: [v] });
      }
      case 'screenshot': {
        const path = cmd.at(-1)!;
        writeFileSync(path, PNG);
        return ok({ path });
      }
      case 'wait':
        return cmd[1] === '--load' ? ok({ state: cmd[2] }) : ok({ ms: Number(cmd[1]), waited: 'timeout' });
      case 'close':
        sessions.delete(name);
        return ok({ closed: true });
      default:
        return { code: 1, stdout: '', stderr: `unknown command ${cmd[0]}` };
    }
  };
  return {
    run,
    calls,
    sessions,
    setDelay(ms: number) {
      delayMs = ms;
    },
  };
}

export const SHOP: Record<string, FakePage> = {
  'https://shop.example.com/': {
    title: 'Test shop',
    elements: {
      e1: { role: 'heading', name: 'Test shop' },
      e2: { role: 'textbox', name: 'Name' },
      e3: { role: 'combobox', name: 'Size', options: ['Small', 'Large'] },
      e4: { role: 'button', name: 'Order', submits: 'https://shop.example.com/submit' },
      e5: { role: 'link', name: 'Other page', href: 'https://shop.example.com/other' },
    },
  },
  'https://shop.example.com/other': { title: 'Other', elements: { e6: { role: 'heading', name: 'Other page' } } },
};
