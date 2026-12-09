import type { IncomingMessage, ServerResponse } from 'node:http';

/** Maximum body accepted by the localhost E2E control server (1 MiB). */
export const MAX_CONTROL_BODY_BYTES = 1024 * 1024;

export class BodyTooLargeError extends Error {
  readonly status = 413;
  constructor(limit: number) {
    super(`request body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

/** Read a request body with a hard byte cap so callers cannot OOM the control server. */
export function readLimitedBody(req: IncomingMessage, limit: number = MAX_CONTROL_BODY_BYTES): Promise<Buffer> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      if (err) fail(err);
      else ok(Buffer.concat(chunks));
    };
    req.on('data', (c: Buffer) => {
      if (done) return;
      bytes += c.length;
      if (bytes > limit) {
        finish(new BodyTooLargeError(limit));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => finish());
    req.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
  });
}

/** Serialize async tasks in FIFO order without letting a failed task poison the queue. */
export function createResetQueue(): <T>(fn: () => Promise<T>) => Promise<T> {
  let chain: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.catch(() => {}).then(fn);
    chain = run.then(
      () => {},
      () => {},
    );
    return run;
  };
}

/** Write a JSON response without wildcard CORS headers (localhost control server only). */
export function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
