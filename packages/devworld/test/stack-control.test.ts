import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { BodyTooLargeError, createResetQueue, readLimitedBody, writeJson } from '../e2e/control-http.ts';

function fakeReq(chunks: (string | Buffer)[]): IncomingMessage {
  return Readable.from(chunks.map((c) => (typeof c === 'string' ? Buffer.from(c) : c))) as unknown as IncomingMessage;
}

describe('devworld E2E control server hardening (N-MD-28)', () => {
  it('createResetQueue serializes work and recovers cleanly after a failure', async () => {
    const enqueue = createResetQueue();
    const order: string[] = [];

    const first = enqueue(async () => {
      order.push('first-start');
      await new Promise((r) => setTimeout(r, 10));
      order.push('first-fail');
      throw new Error('transient reset boom');
    });
    const second = enqueue(async () => {
      order.push('second-run');
      return 'ok';
    });

    await expect(first).rejects.toThrow('transient reset boom');
    await expect(second).resolves.toBe('ok');
    expect(order).toEqual(['first-start', 'first-fail', 'second-run']);

    // A later reset after an earlier rejection still succeeds.
    await expect(enqueue(async () => 'recovered')).resolves.toBe('recovered');
  });

  it('readLimitedBody reads within cap and rejects oversized payloads with 413', async () => {
    const ok = await readLimitedBody(fakeReq(['hello ', 'world']), 16);
    expect(ok.toString('utf8')).toBe('hello world');

    await expect(readLimitedBody(fakeReq([Buffer.alloc(10), Buffer.alloc(10)]), 16)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
    const err = await readLimitedBody(fakeReq([Buffer.alloc(32)]), 16).catch((e: unknown) => e);
    expect((err as BodyTooLargeError).status).toBe(413);
  });

  it('writeJson emits JSON without wildcard CORS headers, and stack.ts never sets wildcard ACAO', () => {
    let statusCode = 0;
    let headers: Record<string, string> = {};
    let body = '';
    const res = {
      writeHead(code: number, h: Record<string, string>) {
        statusCode = code;
        headers = h;
      },
      end(chunk: string) {
        body = chunk;
      },
    } as unknown as ServerResponse;

    writeJson(res, 200, { ok: true });
    expect(statusCode).toBe(200);
    expect(headers['content-type']).toBe('application/json');
    expect(headers['access-control-allow-origin']).toBeUndefined();
    expect(JSON.parse(body)).toEqual({ ok: true });

    const stackSrc = readFileSync(resolve(import.meta.dirname, '../e2e/stack.ts'), 'utf8');
    expect(stackSrc).not.toMatch(/access-control-allow-origin/i);
  });
});
