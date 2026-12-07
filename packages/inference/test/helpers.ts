import { createMemoryLogger, nullLogger, systemClock } from '@opentruffle/kernel';
import { type InferenceDeps, OtConfig, type OtConfigInput } from '@opentruffle/shared';

/** InferenceDeps with a real clock, silent logger and default config. */
export function deps(config: OtConfigInput = {}, extra: Partial<InferenceDeps> = {}): InferenceDeps {
  return { clock: systemClock, log: nullLogger, config: OtConfig.parse(config), ...extra };
}

export function depsWithLog(config: OtConfigInput = {}) {
  const { log, records } = createMemoryLogger('debug');
  return { deps: { clock: systemClock, log, config: OtConfig.parse(config) } as InferenceDeps, records };
}

/** A fetch that routes to an in-process handler (e.g. createMockLlm().fetch). */
export function handlerFetch(handler: (req: Request) => Promise<Response>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) =>
    handler(new Request(input instanceof URL ? input.toString() : input, init))) as typeof fetch;
}
