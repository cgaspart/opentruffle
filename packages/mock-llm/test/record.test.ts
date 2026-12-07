import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createMockLlm,
  createRecorder,
  loadScenarioFile,
  type MockLlmServerHandle,
  optionsFromEnv,
  parseSseCompletion,
} from '../src/index.js';

// biome-ignore lint/suspicious/noExplicitAny: loosely typed JSON from wire responses in assertions
type Json = Record<string, any>;

describe('record mode', () => {
  let upstream: MockLlmServerHandle;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mock-record-'));
    upstream = await createMockLlm({
      scenarios: [
        {
          name: 'upstream-tool',
          match: { last_user_regex: 'lights' },
          steps: [
            { think: 'turn them off' },
            { text: 'Turning off the lights.' },
            { tool_call: { name: 'ha_call', args: { entity: 'light.kitchen', on: false } } },
          ],
        },
      ],
    }).listen();
  });
  afterAll(async () => {
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a failed write neither crashes the process nor blocks later recordings', async () => {
    const outFile = join(dir, 'blocked.yaml');
    mkdirSync(outFile); // a directory where the YAML file should go: writes fail with EISDIR
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on('unhandledRejection', onRejection);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const recorder = createRecorder({ upstream: upstream.url, outFile });
    const ask = async (content: string) => {
      const res = await recorder.handle(
        new Request('http://mock/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content }] }),
        }),
      );
      return res.text();
    };
    try {
      // The proxied answer is unaffected by the failing write.
      expect(JSON.parse(await ask('first'))).toMatchObject({ choices: [{ message: { content: 'Echo: first' } }] });
      await expect(recorder.flush()).rejects.toMatchObject({ code: 'EISDIR' });
      // Reported once; the queue keeps working once the path is writable again.
      await expect(recorder.flush()).resolves.toBeUndefined();
      rmSync(outFile, { recursive: true });
      await ask('second');
      await recorder.flush();
      expect(loadScenarioFile(outFile).map((x) => x.match?.last_user_regex)).toEqual(['^\\s*second']);
      await new Promise((r) => setTimeout(r, 10));
      expect(rejections).toEqual([]);
      expect(stderr.mock.calls.some(([m]) => String(m).includes('could not append scenario'))).toBe(true);
    } finally {
      process.off('unhandledRejection', onRejection);
      stderr.mockRestore();
    }
  });

  it('proxies to the upstream, records scenarios and replays them', async () => {
    const outFile = join(dir, 'rec.yaml');
    const recorder = createMockLlm({ record: { upstream: upstream.url, outFile } });
    const h = await recorder.listen();
    const tools = [
      {
        type: 'function',
        function: { name: 'ha_call', description: 'Home Assistant', parameters: { type: 'object' } },
      },
    ];
    const body = { stream: true, tools, messages: [{ role: 'user', content: 'Turn off the kitchen lights please' }] };
    try {
      const res = await fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const proxied = await res.text();
      const captured = parseSseCompletion(proxied);
      expect(captured).toMatchObject({ reasoning: 'turn them off', content: 'Turning off the lights.' });
      expect(JSON.parse(captured.toolCalls[0]!.args)).toEqual({ entity: 'light.kitchen', on: false });

      const nonStream = await fetch(`${h.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'plain question' }] }),
      });
      expect(((await nonStream.json()) as Json).choices[0].message.content).toBe('Echo: plain question');
      // Non-chat routes are proxied untouched.
      expect(await (await fetch(`${h.url}/health`)).json()).toEqual({ status: 'ok' });
      await recorder.flushRecording();
    } finally {
      await h.close();
    }

    const recorded = loadScenarioFile(outFile);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]!.match).toMatchObject({ has_tool_result: false, tool_names_include: ['ha_call'] });

    const replay = createMockLlm({ builtins: false, scenarioDirs: [dir] });
    const again = (await (
      await replay.fetch(
        new Request('http://mock/v1/chat/completions', {
          method: 'POST',
          body: JSON.stringify({ ...body, stream: false }),
        }),
      )
    ).json()) as Json;
    expect(again.choices[0].message).toMatchObject({
      content: 'Turning off the lights.',
      reasoning_content: 'turn them off',
    });
    expect(JSON.parse(again.choices[0].message.tool_calls[0].function.arguments)).toEqual({
      entity: 'light.kitchen',
      on: false,
    });
  });

  it('builds options from MOCK_* env vars', () => {
    expect(
      optionsFromEnv({
        MOCK_TPS: '20',
        MOCK_LORA: 'a.gguf,b.gguf',
        MOCK_RECORD: 'http://x',
        MOCK_RECORD_OUT: '/tmp/r.yaml',
      }),
    ).toEqual({
      tokensPerSecond: 20,
      loraAdapters: [{ path: 'a.gguf' }, { path: 'b.gguf' }],
      record: { upstream: 'http://x', outFile: '/tmp/r.yaml' },
    });
    expect(() => optionsFromEnv({ MOCK_TPS: 'fast' })).toThrow(/MOCK_TPS/);
  });
});
