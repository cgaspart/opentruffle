// Test worker: starts (reports ready), then crashes mid-computation.
import { parentPort } from 'node:worker_threads';

parentPort.postMessage({ ready: true });
parentPort.once('message', () => {
  throw new Error('crashed');
});
