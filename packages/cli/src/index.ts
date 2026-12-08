/**
 * @opentruffle/cli: the `ot` command line (§1.6 D9). The executable is `ot.js`; this entry point
 * exports the router and the pieces other tools and the tests reuse.
 */
export { type Args, type Command, helpText, parseCommandArgs } from './command.js';
export { DEFAULT_LOGIN_SCOPES, normalizeBoxUrl } from './commands/auth.js';
export { type ConvoResult, DEFAULT_TIMEOUT_S } from './commands/convo.js';
export { type BenchmarkFile, type DoctorCheck, type DoctorReport, runDoctor } from './commands/doctor.js';
export { type RunOutput, summarizeRun, type WaitResult, waitForRun } from './commands/run-wait.js';
export { type CliDeps, type CommandResult, type CommandRunner, Ctx, defaultDeps, execRunner } from './context.js';
export { credentialsPath, readCredentials, type StoredCredentials, writeCredentials } from './credentials.js';
export { ApiCallError, CliError, ConnectError, EXIT, EXIT_CODE_HELP, exitCodeFor, UsageError } from './exit.js';
export { ApiClient } from './http/client.js';
export { McpClient } from './http/mcp.js';
export { parseSse, type SseFrame } from './http/sse.js';
export { createTransport, type Transport } from './http/transport.js';
export { InterruptHub, type Io, nodeIo, scriptedIo } from './io.js';
export { COMMANDS, resolveCommand, rootHelp, run } from './main.js';
export { browse, collectServices, decodeMessage, encodeMessage, type FoundService } from './mdns.js';
