/**
 * Exit codes (§1.6 D9). They are the CLI's contract with scripts and coding agents, documented in
 * docs/agent-skills and printed by `ot help exit-codes`:
 *
 *   0    success
 *   1    failure (the run ended in error, the server refused, a check failed)
 *   2    usage error (unknown command or option, missing argument)
 *   3    not connected: no credentials, rejected credentials (401/403), untrusted TLS certificate
 *   75   temporary failure, try again later (box unreachable, engines loading, 429/503, or a run
 *        waiting for an approval: `status: "interaction_required"`)
 *   124  timed out (`--timeout` elapsed, or the run hit its own wall-clock limit)
 *   130  interrupted (Ctrl-C, or the run was interrupted)
 */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  auth: 3,
  tempfail: 75,
  timeout: 124,
  interrupted: 130,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

export const EXIT_CODE_HELP = `Exit codes:
  0    success
  1    failure (run error, server error, failed check)
  2    usage error
  3    not connected (no or rejected credentials, untrusted TLS certificate)
  75   temporary failure, retry later (unreachable, engines loading, waiting for an approval)
  124  timed out
  130  interrupted`;

/** An error that carries the exit code the CLI should end with. */
export class CliError extends Error {
  override name = 'CliError';
  constructor(
    message: string,
    readonly exitCode: number = EXIT.error,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export class UsageError extends CliError {
  override name = 'UsageError';
  constructor(message: string) {
    super(message, EXIT.usage);
  }
}

/** A non-2xx answer from core, with the `ApiError` envelope's code when it sent one. */
export class ApiCallError extends CliError {
  override name = 'ApiCallError';
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    details?: unknown,
  ) {
    super(message, exitCodeForStatus(status), details);
  }
}

/** The box could not be reached (refused, unreachable, reset): retry later. */
export class ConnectError extends CliError {
  override name = 'ConnectError';
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message, EXIT.tempfail);
  }
}

export function exitCodeForStatus(status: number): number {
  if (status === 401 || status === 403) return EXIT.auth;
  if (status === 408 || status === 429 || status === 502 || status === 503 || status === 504) return EXIT.tempfail;
  return EXIT.error;
}

export function exitCodeFor(err: unknown): number {
  if (err instanceof CliError) return err.exitCode;
  if (isAbortError(err)) return EXIT.interrupted;
  return EXIT.error;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || (err as NodeJS.ErrnoException).code === 'ABORT_ERR' || err.name === 'TimeoutError')
  );
}
