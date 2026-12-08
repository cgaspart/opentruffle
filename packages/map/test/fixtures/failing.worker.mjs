// Test worker: starts (reports ready), then its computation fails.
import { parentPort } from 'node:worker_threads';

parentPort.postMessage({ ready: true });
parentPort.once('message', () => parentPort.postMessage({ ok: false, error: 'boom' }));
