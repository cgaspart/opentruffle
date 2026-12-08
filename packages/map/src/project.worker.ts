/**
 * Projection worker (§4.11): receives one `ComputeInput`, posts back `{ok, out}` with the
 * coordinates and cluster trees, and exits. Started by `workerRunner()` in project.ts.
 *
 * From source this file is executed by Node with type stripping: keep to erasable syntax and
 * `.ts` relative imports (rewritten to `.js` on build).
 */
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { type ComputeInput, type ComputeOutput, computeMap, WORKER_MARKER } from './project.ts';

if (!isMainThread && parentPort && (workerData as { marker?: string } | null)?.marker === WORKER_MARKER) {
  const port = parentPort;
  // The module (and computeMap's dependencies) loaded: from here on, failures are computation failures.
  port.postMessage({ ready: true });
  port.once('message', (input: ComputeInput) => {
    try {
      const out: ComputeOutput = computeMap(input);
      const transfer: ArrayBuffer[] = [out.coords.buffer as ArrayBuffer];
      for (const tree of Object.values(out.trees)) {
        const stack = [...tree];
        while (stack.length) {
          const n = stack.pop()!;
          transfer.push(n.members.buffer as ArrayBuffer, n.centroid.buffer as ArrayBuffer);
          stack.push(...n.children);
        }
      }
      port.postMessage({ ok: true, out }, transfer);
    } catch (err) {
      port.postMessage({ ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
    }
  });
}
