import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeClock, createMemoryLogger } from '@opentruffle/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  contentToText,
  createMcpPool,
  createProcessRunner,
  McpAuthError,
  type McpEndpoint,
  McpUnavailableError,
  RunnerError,
  scrubbedEnv,
} from '../src/index.js';
import { until } from './helpers.js';
import { startMockMcp } from './mock-servers.js';

const { log } = createMemoryLogger('silent');

describe('MCP client pool', () => {
  let mcp: Awaited<ReturnType<typeof startMockMcp>>;
  beforeEach(async () => {
    mcp = await startMockMcp(
      [
        { name: 'echo', call: (a) => `echo ${String(a.text)}` },
        {
          name: 'rich',
          call: () => ({
            content: [
              { type: 'text', text: 'see' },
              { type: 'resource_link', name: 'doc', uri: 'file:///doc' },
            ],
            structuredContent: { ok: true },
          }),
        },
      ],
      { token: 'secret' },
    );
  });
  afterEach(async () => {
    await mcp.close();
  });

  const pool = (o: { endpoint?: Partial<McpEndpoint>; keepAliveMs?: number; released?: string[] } = {}) => {
    const clock = createFakeClock(0);
    const resolved: string[] = [];
    const p = createMcpPool({
      clock,
      log,
      keepAliveMs: o.keepAliveMs ?? 600_000,
      resolve: async (id) => {
        resolved.push(id);
        return {
          url: mcp.url,
          headers: { authorization: 'Bearer secret' },
          release: async () => {
            o.released?.push(id);
          },
          ...o.endpoint,
        };
      },
    });
    return { p, clock, resolved };
  };

  it('connects lazily, reuses the client and closes it after the idle timeout', async () => {
    const released: string[] = [];
    const { p, clock, resolved } = pool({ released });
    expect(p.active()).toEqual([]);
    const tools = await p.listTools('c1');
    expect(tools.map((t) => t.name)).toEqual(['echo', 'rich']);
    const r = await p.callTool('c1', 'echo', { text: 'hi' });
    expect(contentToText(r)).toBe('echo hi');
    expect(resolved).toEqual(['c1']);
    expect(mcp.log.filter((l) => l.method === 'initialize')).toHaveLength(1);
    expect(p.active()).toEqual(['c1']);
    await clock.advanceAsync(599_999);
    expect(p.active()).toEqual(['c1']);
    await clock.advanceAsync(1);
    await until(() => released.length === 1, 2000, 'release');
    expect(p.active()).toEqual([]);
    await p.callTool('c1', 'echo', { text: 'again' });
    expect(resolved).toEqual(['c1', 'c1']);
    await p.closeAll();
  });

  it('reconnects once when the server went away and recovers', async () => {
    const { p } = pool();
    await p.callTool('c1', 'echo', { text: '1' });
    // Restart the server on the same port by toggling it unreachable for one request.
    mcp.setDown(true);
    const failing = p.callTool('c1', 'echo', { text: '2' });
    await expect(failing).rejects.toBeInstanceOf(McpUnavailableError);
    mcp.setDown(false);
    expect(contentToText(await p.callTool('c1', 'echo', { text: '3' }))).toBe('echo 3');
    await p.closeAll();
  });

  it('maps 401 to McpAuthError without retrying', async () => {
    const { p } = pool({ endpoint: { headers: { authorization: 'Bearer wrong' } } });
    await expect(p.listTools('c1')).rejects.toBeInstanceOf(McpAuthError);
    expect(p.active()).toEqual([]);
  });

  it('reports protocol errors from the server as-is', async () => {
    const { p } = pool();
    await expect(p.callTool('c1', 'missing', {})).rejects.toThrow(/unknown tool missing/);
    expect(p.active()).toEqual(['c1']);
    await p.closeAll();
  });

  it('flattens content blocks', async () => {
    const { p } = pool();
    expect(contentToText(await p.callTool('c1', 'rich', {}))).toBe('see\n[resource doc: file:///doc]');
    expect(contentToText({ content: [], structuredContent: { a: 1 } })).toBe('{"a":1}');
    await p.closeAll();
  });
});

describe('ProcessRunner', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-proc-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('scrubs the host environment', () => {
    process.env.AWS_SECRET_ACCESS_KEY = 'host-secret';
    try {
      const env = scrubbedEnv({ OT_APP_ID: 'a' }, { EXTRA: '1' });
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env).toMatchObject({ OT_APP_ID: 'a', EXTRA: '1', PYTHONUNBUFFERED: '1', PATH: process.env.PATH });
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY;
    }
  });

  it('runs commands in the source directory, streaming lines, and kills them on timeout', async () => {
    const runner = createProcessRunner({ log });
    const lines: string[] = [];
    const errs: string[] = [];
    const ok = await runner.run(
      {
        appId: 'a.b',
        connectionId: 'c',
        sourceDir: dir,
        command: ['sh', '-c', 'pwd; printf "partial"; echo oops >&2'],
        env: { OT_APP_ID: 'a.b' },
        dataDir: join(dir, 'data'),
      },
      { onStdoutLine: (l) => void lines.push(l), onStderrLine: (l) => void errs.push(l) },
    );
    expect(ok).toEqual({ code: 0, stderrTail: 'oops\n' });
    expect(lines[0]!.endsWith(dir.split('/').at(-1)!)).toBe(true);
    expect(lines[1]).toBe('partial');
    expect(errs).toEqual(['oops']);

    const started = Date.now();
    const slow = await runner.run(
      { appId: 'a.b', connectionId: null, command: ['sh', '-c', 'sleep 30 & wait'], env: {}, dataDir: join(dir, 'd') },
      { onStdoutLine: () => undefined, timeoutMs: 200 },
    );
    expect(slow.killed).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5000);
    await expect(
      runner.run(
        { appId: 'a.b', connectionId: null, command: ['/nonexistent/binary'], env: {}, dataDir: join(dir, 'd') },
        { onStdoutLine: () => undefined },
      ),
    ).rejects.toBeInstanceOf(RunnerError);
  });

  it('starts a foreground server on a free loopback port and reports early exits', async () => {
    writeFileSync(
      join(dir, 'server.mjs'),
      [
        "import { createServer } from 'node:http';",
        'const s = createServer((req, res) => res.end(JSON.stringify({ path: req.url, data: process.env.OT_DATA_DIR, secret: process.env.HOST_SECRET ?? null })));',
        's.listen(Number(process.env.OT_MCP_PORT), process.env.OT_MCP_HOST);',
        "process.on('SIGUSR2', () => process.exit(3));",
      ].join('\n'),
    );
    process.env.HOST_SECRET = 'nope';
    const runner = createProcessRunner({ log, startTimeoutMs: 10_000 });
    try {
      const h = await runner.startForeground({
        appId: 'a.b',
        connectionId: 'c',
        sourceDir: dir,
        command: [process.execPath, 'server.mjs'],
        env: {},
        dataDir: join(dir, 'data'),
        port: 8080,
        path: '/mcp',
      });
      expect(h.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(h.url).not.toContain(':8080/');
      expect(await (await fetch(h.url)).json()).toEqual({ path: '/mcp', data: join(dir, 'data'), secret: null });
      const exits: unknown[] = [];
      h.onExit((i) => exits.push(i));
      await h.stop();
      expect(h.alive).toBe(false);
      expect(exits).toEqual([]);
    } finally {
      delete process.env.HOST_SECRET;
    }

    writeFileSync(join(dir, 'crash.mjs'), "console.error('ImportError: no module named mcp'); process.exit(1);");
    await expect(
      runner.startForeground({
        appId: 'a.b',
        connectionId: 'c',
        sourceDir: dir,
        command: [process.execPath, 'crash.mjs'],
        env: {},
        dataDir: join(dir, 'data'),
        port: 8080,
        path: '/mcp',
      }),
    ).rejects.toThrow(/exited before it accepted connections[\s\S]*ImportError/);
  });
});
