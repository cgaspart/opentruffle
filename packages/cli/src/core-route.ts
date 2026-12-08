import type { RouteKey } from '@opentruffle/shared';
import type { Ctx } from './context.js';
import { ApiCallError, ConnectError } from './exit.js';
import type { ApiClient } from './http/client.js';

/**
 * Commands that used to run only on the box (`ot restore`, `ot dream doctor`) go through core's
 * route when core is reachable and the CLI is logged in, and fall back to the local path
 * otherwise (core down, not logged in, or an older core without the route).
 */

/** A logged-in client for a reachable core, or null. */
export async function reachableCore(ctx: Ctx): Promise<ApiClient | null> {
  let client: ApiClient;
  try {
    client = ctx.client();
  } catch {
    return null;
  }
  try {
    const s = await client.call('GET /auth/status', { timeoutMs: 5000 });
    return s.authenticated ? client : null;
  } catch (err) {
    if (err instanceof ConnectError) return null;
    if (err instanceof ApiCallError && (err.status === 401 || err.status === 403)) return null;
    throw err;
  }
}

/** True when a route call failed because this core does not have the route (an older release). */
export function missingRoute(err: unknown, _key?: RouteKey): boolean {
  return err instanceof ApiCallError && (err.status === 404 || err.status === 405) && err.code !== 'not_found_item';
}
