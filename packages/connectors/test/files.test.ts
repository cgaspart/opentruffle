import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
    const cur = JSON.parse(r.cursor!) as { t: number; p: string };
    expect(cur.p).toBe('todo.txt');
    expect(Math.abs(cur.t - (now - 3_600_000))).toBeLessThan(1_000);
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
    expect(JSON.parse(r.cursor!).p).toBe('old.md');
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
});
