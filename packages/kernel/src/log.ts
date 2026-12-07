import type { Logger, LogLevel } from '@opentruffle/shared';

export const LEVELS: Record<LogLevel, number> = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, silent: 100 };

export interface LogRecord {
  ts: number;
  level: Exclude<LogLevel, 'silent'>;
  msg: string;
  [key: string]: unknown;
}

export interface LoggerOptions {
  level?: LogLevel;
  bindings?: Record<string, unknown>;
  /** Default: one JSON line per record on stderr. */
  sink?: (rec: LogRecord) => void;
  now?: () => number;
  /** Field names whose values are replaced with "[redacted]" (case-insensitive substring match). */
  redact?: readonly string[];
}

export const DEFAULT_REDACT = [
  'password',
  'passphrase',
  'secret',
  'token',
  'authorization',
  'cookie',
  'api_key',
  'apikey',
];

const jsonSink = (rec: LogRecord) => {
  process.stderr.write(`${JSON.stringify(rec, errorReplacer)}\n`);
};

function errorReplacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  if (typeof value === 'bigint') return value.toString();
  return value;
}

function redactFields(fields: Record<string, unknown>, redact: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    const lk = k.toLowerCase();
    out[k] = redact.some((r) => lk.includes(r)) ? '[redacted]' : v;
  }
  return out;
}

/** Minimal structured JSON logger (no telemetry, stderr only). */
export function createLogger(o: LoggerOptions = {}): Logger {
  const sink = o.sink ?? jsonSink;
  const now = o.now ?? Date.now;
  const redact = o.redact ?? DEFAULT_REDACT;
  const bindings = o.bindings ?? {};
  const logger: Logger = {
    level: o.level ?? 'info',
    trace: (msg, f) => write('trace', msg, f),
    debug: (msg, f) => write('debug', msg, f),
    info: (msg, f) => write('info', msg, f),
    warn: (msg, f) => write('warn', msg, f),
    error: (msg, f) => write('error', msg, f),
    child: (b) => createLogger({ ...o, level: logger.level, sink, now, redact, bindings: { ...bindings, ...b } }),
  };
  function write(level: Exclude<LogLevel, 'silent'>, msg: string, fields?: Record<string, unknown>) {
    if (LEVELS[level] < LEVELS[logger.level]) return;
    sink({ ts: now(), level, msg, ...redactFields({ ...bindings, ...fields }, redact) });
  }
  return logger;
}

/** A logger that drops everything. */
export const nullLogger: Logger = createLogger({ level: 'silent', sink: () => {} });

/** A logger that records into an array (tests). */
export function createMemoryLogger(level: LogLevel = 'trace'): { log: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  return { log: createLogger({ level, sink: (r) => records.push(r) }), records };
}
