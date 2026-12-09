import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { FILES_FIRST_SYNC_MAX, files, filesCycle } from '../src/files/index.js';
import { parseExtensions, parseNote, resolveInside } from '../src/files/vault.js';
import { fakeConn, fakeSink, run } from './helpers.js';

let root: string;
const now = Date.now();
const write = (rel: string, body: string, ageMs = 60_000) => {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, body);
  const t = (now - ageMs) / 1000;
  utimesSync(p, t, t);
};

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ot-vault-')));
  write(
    'Recipes/Ragu.md',
    '---\ntitle: Sunday Ragù\ntags:\n  - cooking\n  - italian\n---\n# Ragù\n\nSoffritto first, then three hours. See [[Tagliatelle]] and [[Pasta#Fresh|fresh pasta]]. #family\n\n```\n#not-a-tag\n```\n',
    3 * 3_600_000,
  );
  write('Journal/2026-12-07.md', '# Sunday\n\nMade ragù with Giulia. Lovely day.\n', 2 * 3_600_000);
  write('todo.txt', 'buy parmigiano\ncall the plumber\n', 3_600_000);
  write('old.md', 'ancient note', 30 * 86_400_000);
  write('.obsidian/workspace.json', '{"secret":true}');
  write('image.png', '\u0000PNG');
});

const conn = (extra: Record<string, string> = {}) =>
  fakeConn({ appId: 'dev.opentruffle.files', label: 'Vault', secrets: { path: root, ...extra } });

describe('vault helpers', () => {
  it('parses extension lists', () => {
    expect(parseExtensions('md, .txt *.org')).toEqual(['md', 'txt', 'org']);
    expect(parseExtensions('')).toContain('md');
  });

  it('parses Obsidian notes', () => {
    const n = parseNote('Recipes/Ragu.md', readFileSync(join(root, 'Recipes/Ragu.md'), 'utf8'));
    expect(n.title).toBe('Sunday Ragù');
    expect(n.tags.sort()).toEqual(['cooking', 'family', 'italian']);
    expect(n.links).toEqual(['Tagliatelle', 'Pasta']);
    expect(n.body.startsWith('# Ragù')).toBe(true);
    expect(parseNote('a/b.md', 'plain').title).toBe('b');
  });

  it('keeps paths inside the folder', async () => {
    await expect(resolveInside(root, '../etc/passwd')).rejects.toThrow(/outside/);
    await expect(resolveInside(root, '.obsidian/workspace.json')).rejects.toThrow(/not accessible/);
    await expect(resolveInside(root, 'missing.md')).rejects.toThrow(/does not exist/);
    expect(await resolveInside(root, '/todo.txt')).toBe(join(root, 'todo.txt'));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ot-outside-')));
    writeFileSync(join(outside, 'secret.md'), 'secret');
    symlinkSync(outside, join(root, 'escape'));
    await expect(resolveInside(root, 'escape/secret.md')).rejects.toThrow(/outside/);
    await expect(resolveInside(root, 'escape/new.md', { mustExist: false })).rejects.toThrow(/outside/);
  });

  it('refuses hidden entries, also behind symlinks', async () => {
    write('.env', 'SECRET=1');
    write('.ssh/id_ed25519', 'key');
    await expect(resolveInside(root, '.env')).rejects.toThrow(/not accessible/);
    await expect(resolveInside(root, '.ssh/id_ed25519')).rejects.toThrow(/not accessible/);
    await expect(resolveInside(root, 'Recipes/../.env')).rejects.toThrow(/not accessible/);
    symlinkSync(join(root, '.obsidian'), join(root, 'settings'));
    await expect(resolveInside(root, 'settings/workspace.json')).rejects.toThrow(/not accessible/);
    symlinkSync(join(root, '.env'), join(root, 'env.md'));
    await expect(resolveInside(root, 'env.md')).rejects.toThrow(/not accessible/);
  });

  it('refuses to write through a dangling symlink', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ot-outside-')));
    symlinkSync(join(outside, 'pwned.md'), join(root, 'evil.md'));
    await expect(resolveInside(root, 'evil.md', { mustExist: false })).rejects.toThrow(/broken link/);
    symlinkSync(join(outside, 'missing-dir'), join(root, 'gone'));
    await expect(resolveInside(root, 'gone/x.md', { mustExist: false })).rejects.toThrow(/broken link/);
  });
});

describe('files tools', () => {
  it('lists recent text files, skipping hidden folders and other types', async () => {
    const r = await run(files.foreground!(conn()), 'files_list');
    const paths = (r.data as { path: string }[]).map((x) => x.path);
    expect(paths).toEqual(['todo.txt', 'Journal/2026-12-07.md', 'Recipes/Ragu.md', 'old.md']);
    const named = await run(files.foreground!(conn()), 'files_list', { sort: 'name', path: 'Recipes' });
    expect((named.data as { path: string }[]).map((x) => x.path)).toEqual(['Recipes/Ragu.md']);
    const onlyTxt = await run(files.foreground!(conn({ extensions: 'txt' })), 'files_list');
    expect((onlyTxt.data as { path: string }[]).map((x) => x.path)).toEqual(['todo.txt']);
  });

  it('reads notes with their metadata', async () => {
    const r = await run(files.foreground!(conn()), 'files_read', { path: 'Recipes/Ragu.md' });
    expect(r.content).toMatch(
      /^# Sunday Ragù\npath: Recipes\/Ragu.md\ntags: cooking, italian, family\nlinks: Tagliatelle, Pasta\n\n---/,
    );
    const clipped = await run(files.foreground!(conn()), 'files_read', { path: 'todo.txt', max_chars: 100 });
    expect(clipped.content).not.toContain('[truncated');
    const bin = await run(files.foreground!(conn({ extensions: 'png' })), 'files_read', { path: 'image.png' });
    expect(bin).toMatchObject({ isError: true });
  });

  it('does not read hidden files, other file types or special files', async () => {
    write('.env', 'SECRET=1');
    write('.ssh/id_ed25519', 'PRIVATE KEY');
    write('run.sh', 'echo hi');
    const tools = files.foreground!(conn());
    for (const path of ['.env', '.ssh/id_ed25519', 'run.sh']) {
      const r = await run(tools, 'files_read', { path });
      expect(r.isError, path).toBe(true);
      expect(r.content).not.toMatch(/SECRET|PRIVATE|echo/);
    }
    expect((await run(tools, 'files_list', { path: '.ssh' })).content).toMatch(/not accessible/);
    expect((await run(tools, 'files_search', { query: 'secret', path: '.ssh' })).content).toMatch(/not accessible/);
    execFileSync('mkfifo', [join(root, 'pipe.md')]);
    const fifo = await run(tools, 'files_read', { path: 'pipe.md' });
    expect(fifo).toMatchObject({ isError: true });
    expect(fifo.content).toMatch(/not a file/);
  });

  it('searches with every term required', async () => {
    const r = await run(files.foreground!(conn()), 'files_search', { query: 'ragù giulia' });
    expect((r.data as { path: string }[]).map((x) => x.path)).toEqual(['Journal/2026-12-07.md']);
    expect(r.content).toContain('3: Made ragù with Giulia. Lovely day.');
    const byName = await run(files.foreground!(conn()), 'files_search', { query: 'ragu' });
    expect((byName.data as { path: string }[])[0]!.path).toBe('Recipes/Ragu.md');
    const none = await run(files.foreground!(conn()), 'files_search', { query: 'zebra' });
    expect(none.content).toMatch(/Nothing in the folder matches/);
  });

  it('creates, appends and overwrites notes inside the folder only', async () => {
    const tools = files.foreground!(conn());
    expect((await run(tools, 'files_write', { path: 'Inbox/idea.md', content: '# Idea' })).content).toBe(
      'Created Inbox/idea.md.',
    );
    expect((await run(tools, 'files_write', { path: 'Inbox/idea.md', content: 'x' })).content).toMatch(
      /already exists/,
    );
    expect(
      (await run(tools, 'files_write', { path: 'Inbox/idea.md', content: '- more', mode: 'append' })).content,
    ).toBe('Appended to Inbox/idea.md.');
    expect(readFileSync(join(root, 'Inbox/idea.md'), 'utf8')).toBe('# Idea\n- more');
    await run(tools, 'files_write', { path: 'Inbox/idea.md', content: 'replaced', mode: 'overwrite' });
    expect(readFileSync(join(root, 'Inbox/idea.md'), 'utf8')).toBe('replaced');
    expect((await run(tools, 'files_write', { path: '../escape.md', content: 'x' })).content).toMatch(/outside/);
    expect((await run(tools, 'files_write', { path: 'run.sh', content: 'x' })).content).toMatch(/only \.md/);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ot-outside-')));
    symlinkSync(join(outside, 'pwned.md'), join(root, 'evil.md'));
    const evil = await run(tools, 'files_write', { path: 'evil.md', content: 'x', mode: 'append' });
    expect(evil.isError).toBe(true);
    expect(existsSync(join(outside, 'pwned.md'))).toBe(false);
    expect(files.foreground!(conn()).find((t) => t.name === 'files_write')!.annotations.readOnlyHint).toBe(false);
  });

  it('explains a missing or wrong folder', async () => {
    const none = fakeConn({ secrets: {} });
    expect((await run(files.foreground!(none), 'files_list')).content).toMatch(/no folder is configured/);
    const rel = fakeConn({ secrets: { path: 'notes' } });
    expect((await run(files.foreground!(rel), 'files_list')).content).toMatch(/absolute path/);
  });
});

describe('files watch cycle', () => {
  it('first cycle submits recent notes and starts the watch at the newest file', async () => {
    const c = conn();
    const sink = fakeSink();
    const r = await filesCycle(c, sink, new AbortController().signal);
    expect(r.items).toBe(3);
    expect(sink.items.map((i) => i.uris?.[0])).toEqual([
      `file://${encodeURI(join(root, 'Recipes/Ragu.md'))}`,
      `file://${encodeURI(join(root, 'Journal/2026-12-07.md'))}`,
      `file://${encodeURI(join(root, 'todo.txt'))}`,
    ]);
    const ragu = sink.items[0]!;
    expect(ragu.content).toMatch(
      /^Note "Sunday Ragù" \(Recipes\/Ragu.md\) changed in Vault.\nTags: cooking, italian, family\n\n# Ragù/,
    );
    expect(ragu.priority).toBe('low');
    expect(ragu.external_id).toMatch(/^file:Recipes\/Ragu.md:[0-9a-f]{16}$/);
    expect(JSON.parse(r.cursor!)).toMatchObject({ v: 2 });
    // every file is recorded, so old.md (outside the lookback) is not submitted later either
    const manifest = JSON.parse(readFileSync(join(c.dataDir, 'files-manifest.json'), 'utf8'));
    expect(Object.keys(manifest.files).sort()).toEqual([
      'Journal/2026-12-07.md',
      'Recipes/Ragu.md',
      'old.md',
      'todo.txt',
    ]);
    expect((await filesCycle(c, fakeSink(), new AbortController().signal)).items).toBe(0);
  });

  it('later cycles submit only what changed since the cursor', async () => {
    const c = conn();
    const first = await filesCycle(c, fakeSink(), new AbortController().signal);
    c.cursorValue = first.cursor;
    expect((await filesCycle(c, fakeSink(), new AbortController().signal)).items).toBe(0);
    write('Journal/2026-12-08.md', '# Monday\n\nTrain to Turin.', 1_000);
    write('old.md', 'ancient note, edited', 500);
    const sink = fakeSink();
    const r = await filesCycle(c, sink, new AbortController().signal);
    expect(sink.items.map((i) => i.content.split('\n')[0])).toEqual([
      'Note "Monday" (Journal/2026-12-08.md) changed in Vault.',
      'Note "old" (old.md) changed in Vault.',
    ]);
    expect(r.items).toBe(2);
    // unchanged content with a new timestamp is not submitted again
    write('todo.txt', 'buy parmigiano\ncall the plumber\n', 100);
    expect((await filesCycle(c, fakeSink(), new AbortController().signal)).items).toBe(0);
  });

  it('picks up notes that sync in late with an older mtime', async () => {
    const c = conn();
    await filesCycle(c, fakeSink(), new AbortController().signal);
    write('desktop.md', 'edited on the desktop at 11:00', 60 * 60_000);
    expect((await filesCycle(c, fakeSink(), new AbortController().signal)).items).toBe(1);
    // edited on the phone at 10:00, arrives now with its original mtime (as Syncthing keeps it)
    write('phone.md', 'edited on the phone at 10:00', 2 * 60 * 60_000);
    write('Recipes/Ragu.md', '# Ragù\n\nNow with pancetta.', 2 * 60 * 60_000);
    const sink = fakeSink();
    expect((await filesCycle(c, sink, new AbortController().signal)).items).toBe(2);
    expect(sink.items.map((i) => i.content.split('\n')[0]).sort()).toEqual([
      'Note "Ragù" (Recipes/Ragu.md) changed in Vault.',
      'Note "phone" (phone.md) changed in Vault.',
    ]);
  });

  it('upgrades from the old (mtime, path) cursor without resubmitting', async () => {
    const c = conn();
    // the old cursor sat at todo.txt (changed an hour ago)
    c.cursorValue = JSON.stringify({ t: Math.floor(now - 3_600_000 + 500), p: 'todo.txt' });
    write('new.md', 'fresh', 1_000);
    const sink = fakeSink();
    expect((await filesCycle(c, sink, new AbortController().signal)).items).toBe(1);
    expect(sink.items[0]!.content).toMatch(/^Note "new"/);
  });

  it('caps the first sync and reports a broken folder as an error', async () => {
    for (let i = 0; i < FILES_FIRST_SYNC_MAX + 5; i++)
      write(`bulk/n${String(i).padStart(2, '0')}.md`, `note ${i}`, 10_000 + i);
    const sink = fakeSink();
    await filesCycle(conn(), sink, new AbortController().signal);
    expect(sink.items).toHaveLength(FILES_FIRST_SYNC_MAX);
    const broken = fakeConn({ secrets: { path: join(root, 'nope') } });
    expect(await filesCycle(broken, fakeSink(), new AbortController().signal)).toMatchObject({
      items: 0,
      error: expect.stringMatching(/does not exist/),
    });
  });

  it('refuses in-root symlink extension bypass, oversized writes, and sensitive roots (MD-1)', async () => {
    write('script.sh', '#!/bin/sh\necho hi');
    symlinkSync(join(root, 'script.sh'), join(root, 'alias.md'));
    const tools = files.foreground!(conn());
    // Symlink at target path cannot bypass extension allowlist or overwrite target.
    const sym = await run(tools, 'files_write', { path: 'alias.md', content: 'pwned', mode: 'overwrite' });
    expect(sym.isError).toBe(true);
    expect(readFileSync(join(root, 'script.sh'), 'utf8')).toBe('#!/bin/sh\necho hi');

    // Content exceeding 2 MiB is rejected.
    const big = await run(tools, 'files_write', { path: 'big.md', content: 'a'.repeat(2 * 1024 * 1024 + 10) });
    expect(big.isError).toBe(true);
    expect(big.content).toMatch(/byte limit/);

    // Sensitive system roots are refused.
    for (const dir of ['/', '/etc']) {
      const r = await run(files.foreground!(fakeConn({ secrets: { path: dir } })), 'files_list');
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/sensitive system folder/);
    }
  });
});
