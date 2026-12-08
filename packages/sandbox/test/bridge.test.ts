import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BRIDGE_LIMITS,
  createProcessRunner,
  type InvokeOptions,
  invoke,
  parseOutbound,
  RpcFault,
  type RpcHandlers,
  type SandboxExit,
  type SandboxRunner,
  type StartMessage,
} from '../src/index.js';
import { hasPython } from './helpers.js';

const ctx = { tool: 't', trigger: 'user', run_id: 'r1', thread_id: 0 };
const start = (args: Record<string, unknown> = {}, deadline_s = 30): StartMessage => ({
  type: 'start',
  mode: 'run',
  args,
  context: ctx,
  deadline_s,
});

describe('protocol parsing', () => {
  it('accepts the runner messages and rejects anything else', () => {
    expect(parseOutbound('{"type":"request","id":1,"method":"kv.get","params":{"key":"a"}}')).toEqual({
      type: 'request',
      id: 1,
      method: 'kv.get',
      params: { key: 'a' },
    });
    expect(parseOutbound('{"type":"result","ok":true,"value":[1]}')).toEqual({ type: 'result', ok: true, value: [1] });
    expect(
      parseOutbound(
        '{"type":"result","ok":false,"error":{"type":"ApprovalRequired","message":"m","approval_id":"a1"}}',
      ),
    ).toMatchObject({ ok: false, error: { type: 'ApprovalRequired', approval_id: 'a1' } });
    expect(parseOutbound('not json')).toBeNull();
    expect(parseOutbound('[1,2]')).toBeNull();
    expect(parseOutbound('{"type":"request","id":"x","method":"m"}')).toBeNull();
    expect(parseOutbound('{"type":"bogus"}')).toBeNull();
  });
});

/** A sandbox whose output the test writes: `reply(line)` is what the tool prints. */
function scriptedRunner() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exit!: (x: SandboxExit) => void;
  const exited = new Promise<SandboxExit>((r) => {
    exit = r;
  });
  const runner: SandboxRunner = {
    kind: 'process',
    start: () => ({
      stdin,
      stdout,
      stderr,
      exited,
      spawnError: Promise.resolve(null),
      kill: async () => exit({ code: null, signal: 'SIGKILL' }),
    }),
  };
  const started = new Promise<void>((r) => stdin.once('data', () => r()));
  return {
    runner,
    started,
    reply: (m: unknown) => stdout.write(`${JSON.stringify(m)}\n`),
    exit: () => exit({ code: 0, signal: null }),
  };
}

describe('deadline', () => {
  const T = Date.UTC(2026, 11, 8, 12);
  beforeEach(() => {
    // Only Date is faked: the deadline timer stays a real (long) timer that never gets to run.
    vi.useFakeTimers({ toFake: ['Date'], now: T });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const invokeScripted = (o: { timeoutMs: number; deadline?: number }) => {
    const s = scriptedRunner();
    const done = invoke({
      runner: s.runner,
      spec: { id: 'test', mode: 'run', toolDir: '/nonexistent', network: false },
      start: start(),
      handlers: { request: async () => null },
      ...o,
    });
    return { ...s, done };
  };

  it('a result that arrives before the deadline is the result', async () => {
    const s = invokeScripted({ timeoutMs: 60_000 });
    await s.started;
    vi.setSystemTime(T + 59_999);
    s.reply({ type: 'result', ok: true, value: 1 });
    s.exit();
    expect((await s.done).outcome).toEqual({ kind: 'result', value: 1 });
  });

  it('anything the tool reports at or after its deadline is a timeout, even before the timer runs', async () => {
    const result = invokeScripted({ timeoutMs: 60_000 });
    await result.started;
    vi.setSystemTime(T + 60_000);
    result.reply({ type: 'result', ok: true, value: 1 });
    expect((await result.done).outcome).toEqual({ kind: 'timeout' });

    // A ToolError the tool caught and re-raised (a nested run cut off at this same deadline).
    const error = invokeScripted({ timeoutMs: 60_000 });
    await error.started;
    vi.setSystemTime(T + 60_000 + 60_001);
    error.reply({ type: 'result', ok: false, error: { type: 'ToolError', message: 'child timed out' } });
    expect((await error.done).outcome).toEqual({ kind: 'timeout' });
  });

  it('an explicit deadline is the cut-off, however long ago it was fixed', async () => {
    // The deadline was fixed (and handed to nested runs) before the sandbox spawned.
    const s = invokeScripted({ timeoutMs: 60_000, deadline: T + 1000 });
    await s.started;
    vi.setSystemTime(T + 1000);
    s.reply({ type: 'result', ok: true, value: 1 });
    expect((await s.done).outcome).toEqual({ kind: 'timeout' });

    // Already past: the invocation times out without waiting for the tool.
    const late = invokeScripted({ timeoutMs: 60_000, deadline: T });
    expect((await late.done).outcome).toEqual({ kind: 'timeout' });
  });
});

describe.skipIf(!hasPython)('RPC bridge with the Python runner (process runner)', () => {
  let dir: string;
  const runner = createProcessRunner();
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ot-bridge-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (code: string, o: Partial<InvokeOptions> & { args?: Record<string, unknown> } = {}) => {
    writeFileSync(join(dir, 'tool.py'), code);
    const handlers: RpcHandlers = o.handlers ?? { request: async () => null };
    return invoke({
      runner,
      spec: { id: 'test', mode: 'run', toolDir: dir, network: true },
      start: o.start ?? start(o.args ?? {}),
      handlers,
      timeoutMs: o.timeoutMs ?? 20_000,
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.maxLineBytes ? { maxLineBytes: o.maxLineBytes } : {}),
      ...(o.maxRequests ? { maxRequests: o.maxRequests } : {}),
    });
  };

  it('returns the value of run(args, ot) and keeps prints off the protocol channel', async () => {
    const r = await run(
      [
        'import sys, os',
        'def run(args, ot):',
        '    print("hello from print")',
        '    os.write(1, b\'{"type":"result","ok":true,"value":"forged"}\\n\')',
        '    print("to stderr", file=sys.stderr)',
        '    return {"sum": args["a"] + args["b"], "tool": ot.context["tool"]}',
      ].join('\n'),
      { args: { a: 2, b: 3 } },
    );
    expect(r.outcome).toEqual({ kind: 'result', value: { sum: 5, tool: 't' } });
    expect(r.stderr).toContain('hello from print');
    expect(r.stderr).toContain('forged');
    expect(r.stderr).toContain('to stderr');
  });

  it('runs async tools', async () => {
    const r = await run(
      'import asyncio\nasync def run(args, ot):\n    await asyncio.sleep(0)\n    return "async ok"\n',
    );
    expect(r.outcome).toEqual({ kind: 'result', value: 'async ok' });
  });

  it('serialises values JSON cannot represent directly', async () => {
    const r = await run(
      'import datetime\ndef run(args, ot):\n    return {"when": datetime.date(2026, 12, 8), "tags": {"a"}, "raw": b"hi"}\n',
    );
    expect(r.outcome).toEqual({ kind: 'result', value: { when: '2026-12-08', tags: ['a'], raw: 'aGk=' } });
  });

  it('answers requests in order and relays progress and log lines', async () => {
    const seen: [string, unknown][] = [];
    const progress: string[] = [];
    const logs: string[] = [];
    const r = await run(
      [
        'def run(args, ot):',
        '    ot.progress("step 1")',
        '    ot.log("hello", "warn")',
        '    ot.kv.set("n", 1)',
        '    got = ot.kv.get("n")',
        '    missing = ot.kv.get("nope", "default")',
        '    try:',
        '        ot.kv.get("boom")',
        '    except ot.RpcError as e:',
        '        err = (e.code, str(e))',
        '    return {"got": got, "missing": missing, "err": err}',
      ].join('\n'),
      {
        handlers: {
          progress: (m) => progress.push(m),
          log: (lvl, m) => logs.push(`${lvl}:${m}`),
          async request(method, params) {
            seen.push([method, params]);
            if (method === 'kv.get' && (params as { key: string }).key === 'boom') {
              throw new RpcFault('kv', 'storage exploded');
            }
            if (method === 'kv.get') {
              const key = (params as { key: string }).key;
              return key === 'n' ? { found: true, value: 1 } : { found: false };
            }
            return { ok: true };
          },
        },
      },
    );
    expect(r.outcome).toEqual({
      kind: 'result',
      value: { got: 1, missing: 'default', err: ['kv', 'storage exploded'] },
    });
    expect(seen.map((s) => s[0])).toEqual(['kv.set', 'kv.get', 'kv.get', 'kv.get']);
    expect(progress).toEqual(['step 1']);
    expect(logs).toEqual(['warn:hello']);
    expect(r.requests).toBe(4);
  });

  it('reports exceptions with their traceback', async () => {
    const r = await run('def run(args, ot):\n    raise ValueError("bad input: " + args.get("x", "?"))\n', {
      args: { x: 'q' },
    });
    expect(r.outcome.kind).toBe('error');
    if (r.outcome.kind !== 'error') throw new Error('unreachable');
    expect(r.outcome.error.type).toBe('ValueError');
    expect(r.outcome.error.message).toBe('bad input: q');
    expect(r.outcome.error.traceback).toContain('tool.py');
  });

  it('reports a tool module without run()', async () => {
    const r = await run('x = 1\n');
    expect(r.outcome).toMatchObject({ kind: 'error', error: { type: 'TypeError' } });
  });

  it('kills a tool that runs past the deadline', async () => {
    const t0 = Date.now();
    const r = await run('import time\ndef run(args, ot):\n    time.sleep(30)\n', {
      timeoutMs: 700,
      start: start({}, 30),
    });
    expect(r.outcome).toEqual({ kind: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(8000);
  });

  it("the runner's own alarm stops a tool at deadline_s", async () => {
    const r = await run('import time\ndef run(args, ot):\n    time.sleep(30)\n', {
      timeoutMs: 20_000,
      start: start({}, 1),
    });
    expect(r.outcome).toMatchObject({ kind: 'error', error: { type: 'TimeoutError' } });
  });

  it('stops on abort', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await run('import time\ndef run(args, ot):\n    time.sleep(30)\n', { signal: ac.signal });
    expect(r.outcome).toEqual({ kind: 'aborted' });
  });

  it('reports a process that exits without a result', async () => {
    const r = await run('import os\ndef run(args, ot):\n    os._exit(3)\n');
    expect(r.outcome).toMatchObject({ kind: 'crashed', exit: { code: 3 } });
  });

  it('refuses oversized protocol lines', async () => {
    const r = await run('def run(args, ot):\n    return "x" * 200000\n', { maxLineBytes: 50_000 });
    expect(r.outcome).toMatchObject({ kind: 'crashed' });
  });

  it('refuses NaN and Infinity in requests before sending them', async () => {
    const seen: string[] = [];
    const r = await run(
      [
        'def run(args, ot):',
        '    try:',
        '        ot.kv.set("x", float("nan"))',
        '    except ot.RpcError as e:',
        '        return [e.code, str(e)]',
      ].join('\n'),
      { handlers: { request: async (m) => seen.push(m) } },
    );
    expect(r.outcome).toEqual({
      kind: 'result',
      value: ['invalid_params', expect.stringContaining('NaN and Infinity cannot be sent')],
    });
    expect(seen).toEqual([]);
  });

  it('answers a request line that is not valid JSON with an error instead of dropping it', async () => {
    const r = await run(
      [
        'import json',
        'def run(args, ot):',
        '    ch = ot._channel',
        '    ch._w.write(\'{"type":"request","id":7,"method":"kv.set","params":{"key":"x","value":NaN}}\\n\')',
        '    ch._w.flush()',
        '    return json.loads(ch._r.readline())',
      ].join('\n'),
      { timeoutMs: 10_000 },
    );
    expect(r.outcome).toEqual({
      kind: 'result',
      value: { type: 'response', id: 7, ok: false, error: { code: 'invalid_message', message: expect.any(String) } },
    });
  });

  it('reports a result JSON cannot carry, and carries lone surrogates', async () => {
    const nan = await run('def run(args, ot):\n    return {"x": float("inf")}\n');
    expect(nan.outcome).toMatchObject({
      kind: 'error',
      error: { type: 'ValueError', message: expect.stringContaining('NaN and Infinity') },
    });
    const sur = await run('def run(args, ot):\n    return "a\\udc80b"\n');
    expect(sur.outcome).toEqual({ kind: 'result', value: 'a\udc80b' });
  });

  it('throttles progress and caps log lines', async () => {
    const progress: string[] = [];
    const logs: string[] = [];
    const r = await run(
      [
        'import time',
        'def run(args, ot):',
        '    end = time.time() + 0.6',
        '    i = 0',
        '    while time.time() < end:',
        '        ot.progress(f"step {i}")',
        '        ot.log(f"line {i}")',
        '        i += 1',
        '    time.sleep(0.4)',
        '    return i',
      ].join('\n'),
      { handlers: { request: async () => null, progress: (m) => progress.push(m), log: (_l, m) => logs.push(m) } },
    );
    expect(r.outcome.kind).toBe('result');
    const sent = (r.outcome as { value: number }).value;
    expect(sent).toBeGreaterThan(300);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.length).toBeLessThanOrEqual(8);
    // The latest update wins.
    expect(progress.at(-1)).toBe(`step ${sent - 1}`);
    expect(logs.length).toBe(BRIDGE_LIMITS.maxLogLines + 1);
    expect(logs.at(-1)).toContain('log limit reached');
  });

  it('ends an invocation that makes too many requests instead of answering forever', async () => {
    let answered = 0;
    const r = await run(['def run(args, ot):', '    while True:', '        ot.kv.get("x")'].join('\n'), {
      maxRequests: 5,
      handlers: {
        request: async () => {
          answered++;
          return { found: false };
        },
      },
    });
    expect(r.outcome).toMatchObject({ kind: 'crashed', reason: expect.stringContaining('too many requests') });
    expect(answered).toBe(5);
  });

  it('does not buffer responses without bound for a tool that never reads them', async () => {
    let answered = 0;
    const big = 'x'.repeat(256 * 1024);
    const r = await run(
      [
        'import time',
        'def run(args, ot):',
        '    for i in range(1, 50):',
        '        ot._channel.send({"type": "request", "id": i, "method": "kv.get", "params": {"key": "x"}})',
        '    time.sleep(30)',
      ].join('\n'),
      {
        timeoutMs: 3000,
        handlers: {
          request: async () => {
            answered++;
            return { found: true, value: big };
          },
        },
      },
    );
    expect(r.outcome).toEqual({ kind: 'timeout' });
    // Answers stop once the pipe is full instead of piling up in core's memory.
    expect(answered).toBeLessThan(10);
    // It runs into its 3 s deadline by design: leave room above that for a busy machine.
  }, 15_000);

  it('reports an interpreter that cannot be started as unavailable', async () => {
    writeFileSync(join(dir, 'tool.py'), 'def run(args, ot):\n    return 1\n');
    const r = await invoke({
      runner: createProcessRunner({ python: join(dir, 'no-such-python') }),
      spec: { id: 'x', mode: 'run', toolDir: dir, network: true },
      start: start(),
      handlers: { request: async () => null },
      timeoutMs: 5000,
    });
    expect(r.outcome.kind).toBe('unavailable');
  });

  it('checks code without running it', async () => {
    const check = (code: string) =>
      invoke({
        runner,
        spec: { id: 'c', mode: 'check', network: false },
        start: { type: 'start', mode: 'check', code },
        handlers: { request: async () => null },
        timeoutMs: 10_000,
      }).then((r) => r.outcome);
    expect(await check('raise SystemExit("ran!")\ndef run(args, ot):\n    return 1\n')).toEqual({
      kind: 'result',
      value: { ok: true },
    });
    expect(await check('def run(args, ot)\n    return 1\n')).toMatchObject({
      kind: 'result',
      value: { ok: false, error: expect.stringContaining('SyntaxError') },
    });
    expect(await check('def helper():\n    pass\n')).toMatchObject({
      value: { ok: false, error: expect.stringContaining('run(args, ot)') },
    });
    expect(await check('def run(args):\n    pass\n')).toMatchObject({
      value: { ok: false, error: expect.stringContaining('two arguments') },
    });
  });
});
