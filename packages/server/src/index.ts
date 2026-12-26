/**
 * @opentruffle/server — the composition root (§3.1): auth, SSE, static PWA, `/v1`, `/mcp`, the
 * system routes, and the wiring of every package's `create*`, `http(deps)` and `tools(deps)`.
 * `main.ts` is the process entry point; this module exports the pieces for tests and tooling.
 */
export { type AppOptions, createApp, type ServerApp } from './app.js';
export * from './auth/index.js';
export { BACKUP_KEEP, ExportDownloads, runBackup, runExport } from './backup.js';
export { type CommandResult, type CommandRunner, execCommand } from './commands.js';
export { controlApp, listenControl } from './control.js';
export {
  type Core,
  type CoreOptions,
  createCore,
  migrationSources,
  parseGitDescribe,
  readVersion,
  SERVER_MIGRATIONS_DIR,
  serverMigrationSource,
} from './core.js';
export { apiError, errorResponse, HttpError } from './http-util.js';
export { missingJobHandlers, registerSystemJobs, trackedJobs } from './jobs.js';
export { type ListenOptions, listen, type RunningServer } from './listen.js';
export { buildMcpServer, type McpDeps, mcpRoutes } from './mcp.js';
export { engineChatBody, type OpenAiProxyDeps, openaiRoutesApp } from './openai.js';
export { clientAddress, DEFAULT_RATE_RULES, RateLimiter, type RateRule } from './ratelimit.js';
export { createSecrets, isSecretKey, SECRET_KEYS, type SecretKey, type Secrets } from './secrets.js';
export { cardsSummary, plainText, shortcutsRoutes } from './shortcuts.js';
export { eventStream, replayCursor, type SseOptions, sseFrame, sseRoutes } from './sse.js';
export { createCoreLogger, type Opentruffle, type StartOptions, startOpentruffle } from './start.js';
export { createServerState, type ServerState } from './state.js';
export { findWebDir, serveStatic } from './static.js';
export {
  AIRGAP_FEATURES,
  airgapMarker,
  type Connector,
  readProfileRecord,
  type ServerSupervisor,
  SystemError,
  SystemService,
  writeProfileRecord,
} from './system.js';
export {
  compareVersions,
  resolveUpdateTarget,
  UpdateError,
  Updates,
  type UpdateTarget,
  type UpdateTargetOptions,
} from './updates.js';
