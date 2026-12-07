/**
 * @opentruffle/mock-llm — OpenAI/llama-server-compatible mock engine for tests and dev on macOS
 * (§7.2). Run directly (`node dist/index.js`) to serve it; configuration comes from the env:
 *
 *   MOCK_PORT        listen port (default 7301, the core engine port)
 *   MOCK_HOST        bind address (default 127.0.0.1)
 *   MOCK_MODEL       model alias (default core)
 *   MOCK_SCENARIOS   extra scenario directories, separated by ':'
 *   MOCK_TPS         streaming tokens/s (default 0 = unthrottled)
 *   MOCK_SLOT_DIR    persist slot saves to this directory (default: in memory)
 *   MOCK_LORA        comma-separated adapter paths to expose on /lora-adapters
 *   MOCK_RECORD      upstream engine URL: proxy to it and record scenarios
 *   MOCK_RECORD_OUT  YAML file for recorded scenarios (default ./recorded-scenarios.yaml)
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PORTS } from '@opentruffle/shared';
import { createMockLlm, type MockLlmOptions } from './server.js';

export { cosine, embedText, fnv1a, l2normalize, MOCK_EMBED_DIM, toBase64, wordTokens } from './embeddings.js';
export {
  DEFAULT_SLOW_MS,
  FAULT_HEADER,
  type Fault,
  FaultParseError,
  type FaultPlan,
  FaultQueue,
  parseFaults,
  planFaults,
} from './faults.js';
export {
  createRecorder,
  parseJsonCompletion,
  parseSseCompletion,
  type Recorder,
  type RecorderOptions,
  scenarioFromExchange,
} from './record.js';
export {
  BUILTIN_SCENARIOS_DIR,
  type ChatRequestBody,
  compileRegex,
  contentText,
  inspectRequest,
  loadBuiltinScenarios,
  loadScenarioDir,
  loadScenarioFile,
  parseScenarios,
  type RequestContext,
  type ResolvedStep,
  renderJson,
  renderTemplate,
  resolveSteps,
  Scenario,
  ScenarioError,
  type ScenarioInput,
  ScenarioMatch,
  ScenarioStep,
  scenarioMatches,
  selectScenario,
  synthesizeFromSchema,
} from './scenarios.js';
export {
  countTokens,
  createMockLlm,
  type MockLlm,
  type MockLlmOptions,
  type MockLlmServerHandle,
  pieces,
  type RecordedRequest,
} from './server.js';

/** Build server options from MOCK_* environment variables. */
export function optionsFromEnv(env: Record<string, string | undefined> = process.env): MockLlmOptions {
  const o: MockLlmOptions = {};
  if (env.MOCK_MODEL) o.model = env.MOCK_MODEL;
  if (env.MOCK_SCENARIOS) o.scenarioDirs = env.MOCK_SCENARIOS.split(':').filter(Boolean);
  if (env.MOCK_TPS) {
    const tps = Number(env.MOCK_TPS);
    if (!Number.isFinite(tps) || tps < 0) throw new Error(`MOCK_TPS must be a number >= 0, got "${env.MOCK_TPS}"`);
    o.tokensPerSecond = tps;
  }
  if (env.MOCK_SLOT_DIR) o.slotSavePath = env.MOCK_SLOT_DIR;
  if (env.MOCK_LORA)
    o.loraAdapters = env.MOCK_LORA.split(',')
      .filter(Boolean)
      .map((path) => ({ path }));
  if (env.MOCK_RECORD) {
    o.record = { upstream: env.MOCK_RECORD, outFile: resolve(env.MOCK_RECORD_OUT ?? 'recorded-scenarios.yaml') };
  }
  return o;
}

/** CLI entry: serve the mock until SIGINT/SIGTERM. */
export async function main(env: Record<string, string | undefined> = process.env): Promise<void> {
  const mock = createMockLlm(optionsFromEnv(env));
  const port = env.MOCK_PORT ? Number(env.MOCK_PORT) : PORTS.llmCore;
  const handle = await mock.listen({ port, host: env.MOCK_HOST ?? '127.0.0.1' });
  process.stdout.write(
    `mock-llm listening on ${handle.url}${env.MOCK_RECORD ? ` (recording ${env.MOCK_RECORD})` : ''}\n`,
  );
  const stop = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

function isEntrypoint(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  main().catch((e: unknown) => {
    process.stderr.write(`mock-llm: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
