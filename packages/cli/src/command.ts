import { parseArgs } from 'node:util';
import type { Ctx } from './context.js';
import { UsageError } from './exit.js';

export interface OptionSpec {
  type: 'string' | 'boolean';
  short?: string;
  multiple?: boolean;
  description: string;
  /** Placeholder shown in help (`--timeout <seconds>`). */
  value?: string;
}

export type OptionValues = Record<string, string | boolean | string[] | undefined>;

export interface Args {
  values: OptionValues;
  positionals: string[];
}

export interface Command {
  name: string;
  aliases?: string[];
  summary: string;
  /** Positional arguments shown in usage (`<message...>`). */
  usage?: string;
  /** Extra help text (examples, notes). */
  description?: string;
  options?: Record<string, OptionSpec>;
  /** Maximum number of positionals (default unlimited). */
  maxPositionals?: number;
  subcommands?: Command[];
  run?: (ctx: Ctx, args: Args) => Promise<number>;
}

export const GLOBAL_OPTIONS: Record<string, OptionSpec> = {
  url: { type: 'string', value: '<url>', description: "core's URL (default: the logged-in box, else 127.0.0.1:7300)" },
  'api-key': { type: 'string', value: '<key>', description: 'API key (prefer OT_API_KEY or `ot login`)' },
  ca: { type: 'string', value: '<file>', description: "trust this CA certificate (the box's LAN CA)" },
  config: { type: 'string', value: '<file>', description: 'opentruffle.toml for local commands' },
  json: { type: 'boolean', description: 'machine-readable JSON on stdout' },
  verbose: { type: 'boolean', short: 'v', description: 'more detail on stderr' },
  help: { type: 'boolean', short: 'h', description: 'show help' },
};

/** Typed accessors over parseArgs values. */
export const str = (a: Args, k: string): string | undefined => {
  const v = a.values[k];
  return typeof v === 'string' ? v : undefined;
};
export const bool = (a: Args, k: string): boolean => a.values[k] === true;
export const list = (a: Args, k: string): string[] => {
  const v = a.values[k];
  return Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
};

export function intOption(a: Args, k: string, o: { min?: number; max?: number } = {}): number | undefined {
  const v = str(a, k);
  if (v === undefined) return undefined;
  if (!/^-?\d+$/.test(v.trim())) throw new UsageError(`--${k} expects an integer, got "${v}"`);
  const n = Number(v);
  if (o.min !== undefined && n < o.min) throw new UsageError(`--${k} must be at least ${o.min}`);
  if (o.max !== undefined && n > o.max) throw new UsageError(`--${k} must be at most ${o.max}`);
  return n;
}

export function numberOption(a: Args, k: string, o: { min?: number } = {}): number | undefined {
  const v = str(a, k);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UsageError(`--${k} expects a number, got "${v}"`);
  if (o.min !== undefined && n < o.min) throw new UsageError(`--${k} must be at least ${o.min}`);
  return n;
}

export function requirePositional(a: Args, index: number, name: string): string {
  const v = a.positionals[index];
  if (v === undefined || v === '') throw new UsageError(`missing ${name}`);
  return v;
}

export function parseCommandArgs(cmd: Command, argv: string[]): Args {
  const options = { ...GLOBAL_OPTIONS, ...(cmd.options ?? {}) };
  const config: Record<string, { type: 'string' | 'boolean'; short?: string; multiple?: boolean }> = {};
  for (const [k, o] of Object.entries(options)) {
    config[k] = { type: o.type, ...(o.short ? { short: o.short } : {}), ...(o.multiple ? { multiple: true } : {}) };
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({ args: argv, options: config, allowPositionals: true, strict: true });
  } catch (err) {
    throw new UsageError((err as Error).message.replace(/\. To specify a positional argument.*$/s, ''));
  }
  const values = parsed.values as OptionValues;
  if (cmd.maxPositionals !== undefined && parsed.positionals.length > cmd.maxPositionals && !values.help) {
    throw new UsageError(
      `unexpected argument "${parsed.positionals[cmd.maxPositionals]}" for \`${cmd.name}\` (see \`--help\`)`,
    );
  }
  return { values, positionals: parsed.positionals };
}

function optionLines(options: Record<string, OptionSpec>): string[] {
  const rows = Object.entries(options).map(([k, o]) => {
    const flag = `${o.short ? `-${o.short}, ` : '    '}--${k}${o.type === 'string' ? ` ${o.value ?? '<value>'}` : ''}`;
    return [flag, `${o.description}${o.multiple ? ' (repeatable)' : ''}`] as const;
  });
  const w = Math.min(34, Math.max(...rows.map(([f]) => f.length), 0));
  return rows.map(([f, d]) => `  ${f.padEnd(w)}  ${d}`);
}

export function helpText(path: Command[]): string {
  const cmd = path.at(-1)!;
  const names = path.map((c) => c.name).join(' ');
  const lines: string[] = [];
  if (cmd.subcommands?.length) {
    lines.push(`Usage: ${names} <command>${cmd.run ? ` ${cmd.usage ?? ''}` : ''} [options]`, '', cmd.summary, '');
    lines.push('Commands:');
    const w = Math.max(...cmd.subcommands.map((s) => s.name.length));
    for (const s of cmd.subcommands) lines.push(`  ${s.name.padEnd(w)}  ${s.summary}`);
  } else {
    lines.push(`Usage: ${names}${cmd.usage ? ` ${cmd.usage}` : ''} [options]`, '', cmd.summary);
  }
  if (cmd.description) lines.push('', cmd.description.trimEnd());
  if (cmd.options && Object.keys(cmd.options).length) lines.push('', 'Options:', ...optionLines(cmd.options));
  lines.push('', 'Global options:', ...optionLines(GLOBAL_OPTIONS));
  return `${lines.join('\n')}\n`;
}
