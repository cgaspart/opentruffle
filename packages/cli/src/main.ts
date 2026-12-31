import { type Args, type Command, GLOBAL_OPTIONS, helpText, parseCommandArgs, str } from './command.js';
import { appsCommand, connectionsCommand } from './commands/apps.js';
import { connectCommand, loginCommand, logoutCommand, whoamiCommand } from './commands/auth.js';
import { approvalsCommand, convoCommand } from './commands/convo.js';
import { doctorCommand } from './commands/doctor.js';
import { dreamCommand } from './commands/dream.js';
import { inferCommand } from './commands/infer.js';
import { loadCommand } from './commands/load.js';
import { modelsCommand } from './commands/models.js';
import { restoreCommand } from './commands/restore.js';
import { scanCommand } from './commands/scan.js';
import {
  airgapCommand,
  backupCommand,
  devicesCommand,
  keysCommand,
  logsCommand,
  profileCommand,
  remoteCommand,
  resetCommand,
  settingsCommand,
  statusCommand,
  updateCommand,
} from './commands/system.js';
import { tasksCommand } from './commands/tasks.js';
import { type CliDeps, Ctx, type GlobalOptions } from './context.js';
import { ApiCallError, CliError, EXIT, EXIT_CODE_HELP, errorMessage, exitCodeFor, UsageError } from './exit.js';

/** Top-level commands, grouped for `ot --help`. */
export const COMMAND_GROUPS: { title: string; commands: Command[] }[] = [
  { title: 'Connect', commands: [scanCommand, connectCommand, loginCommand, logoutCommand, whoamiCommand] },
  {
    title: 'Use',
    commands: [
      convoCommand,
      approvalsCommand,
      tasksCommand,
      inferCommand,
      appsCommand,
      connectionsCommand,
      dreamCommand,
    ],
  },
  { title: 'Coding agents', commands: [loadCommand] },
  {
    title: 'Operate',
    commands: [
      statusCommand,
      doctorCommand,
      modelsCommand,
      profileCommand,
      airgapCommand,
      remoteCommand,
      backupCommand,
      restoreCommand,
      resetCommand,
      updateCommand,
      logsCommand,
      settingsCommand,
      keysCommand,
      devicesCommand,
    ],
  },
];

export const COMMANDS: Command[] = COMMAND_GROUPS.flatMap((g) => g.commands);

const ROOT: Command = {
  name: 'ot',
  summary: 'the opentruffle command line',
  subcommands: COMMANDS,
};

export function rootHelp(version: string): string {
  const w = Math.max(...COMMANDS.map((c) => c.name.length));
  const lines = [
    `ot ${version}: the opentruffle command line`,
    '',
    'Usage: ot <command> [options]',
    '       ot help <command>    ot help exit-codes',
  ];
  for (const g of COMMAND_GROUPS) {
    lines.push('', `${g.title}:`);
    for (const c of g.commands) lines.push(`  ${c.name.padEnd(w)}  ${c.summary}`);
  }
  lines.push('', 'Global options:');
  for (const [k, o] of Object.entries(GLOBAL_OPTIONS)) {
    const flag = `${o.short ? `-${o.short}, ` : '    '}--${k}${o.type === 'string' ? ` ${o.value ?? '<value>'}` : ''}`;
    lines.push(`  ${flag.padEnd(22)}  ${o.description}`);
  }
  lines.push(
    '',
    'Environment: OT_URL, OT_API_KEY, OT_CA_FILE, OT_CONFIG, OT_CLI_CONFIG.',
    '',
    EXIT_CODE_HELP,
    '',
    'Coding agents: `ot load all` installs the agent skills (Claude Code, Codex) and example apps;',
    'see also docs/agent-skills/ and docs/llms.txt.',
  );
  return `${lines.join('\n')}\n`;
}

const findSub = (cmd: Command, name: string) =>
  cmd.subcommands?.find((s) => s.name === name || s.aliases?.includes(name));

/** Index of the first positional token in argv, skipping options (and the values of string options). */
function firstPositional(argv: string[], options: Command['options']): number {
  const all = { ...GLOBAL_OPTIONS, ...(options ?? {}) };
  const shortString = new Set(
    Object.values(all)
      .filter((o) => o.type === 'string' && o.short)
      .map((o) => o.short!),
  );
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i]!;
    if (t === '--') return i + 1 < argv.length ? i + 1 : -1;
    if (t.startsWith('--')) {
      const name = t.slice(2);
      if (!name.includes('=') && all[name]?.type === 'string') i++;
      continue;
    }
    if (t.startsWith('-') && t.length > 1) {
      const last = t.at(-1)!;
      if (t.length === 2 && shortString.has(last)) i++;
      continue;
    }
    return i;
  }
  return -1;
}

/** Walk argv down the command tree: `ot apps deploy ./x` → [ROOT, apps, deploy], rest ['./x']. */
export function resolveCommand(argv: string[]): { path: Command[]; rest: string[] } {
  const path: Command[] = [ROOT];
  let rest = argv;
  for (;;) {
    const cmd = path.at(-1)!;
    if (!cmd.subcommands?.length) break;
    const i = firstPositional(rest, cmd === ROOT ? {} : cmd.options);
    if (i < 0) break;
    const sub = findSub(cmd, rest[i]!);
    if (!sub) {
      if (cmd.run) break;
      throw new UsageError(
        cmd === ROOT
          ? `unknown command "${rest[i]}" (see \`ot --help\`)`
          : `unknown command "${rest[i]}" for \`${path.map((c) => c.name).join(' ')}\` (see \`--help\`)`,
      );
    }
    path.push(sub);
    rest = [...rest.slice(0, i), ...rest.slice(i + 1)];
  }
  return { path, rest };
}

function globalsFrom(a: Args): GlobalOptions {
  const url = str(a, 'url');
  const apiKey = str(a, 'api-key');
  const config = str(a, 'config');
  const ca = str(a, 'ca');
  return {
    ...(url ? { url } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(config ? { config } : {}),
    ...(ca ? { ca } : {}),
    json: a.values.json === true,
    verbose: a.values.verbose === true,
  };
}

const wantsHelp = (argv: string[]) => {
  const end = argv.indexOf('--');
  return (end < 0 ? argv : argv.slice(0, end)).some((t) => t === '--help' || t === '-h');
};

function errorDocument(err: unknown, code: number) {
  return {
    ok: false,
    exit_code: code,
    error: {
      message: errorMessage(err),
      ...(err instanceof ApiCallError ? { code: err.code, status: err.status } : {}),
      ...(err instanceof CliError && err.details !== undefined ? { details: err.details } : {}),
    },
  };
}

/**
 * Run `ot` with `argv` (without node and the script). Returns the exit code; never calls
 * process.exit, so tests drive it directly.
 */
export async function run(argv: string[], deps: CliDeps): Promise<number> {
  const json = argv.slice(0, argv.includes('--') ? argv.indexOf('--') : undefined).includes('--json');
  const write = (s: string) => deps.io.stdout.write(s);
  const fail = (err: unknown, path?: Command[]): number => {
    const code = exitCodeFor(err);
    if (json) write(`${JSON.stringify(errorDocument(err, code), null, 2)}\n`);
    let msg = `ot: ${errorMessage(err)}`;
    if (err instanceof UsageError && path && path.length > 1)
      msg += `\n(see \`${path.map((c) => c.name).join(' ')} --help\`)`;
    deps.io.stderr.write(`${msg}\n`);
    if (!(err instanceof CliError) && argv.includes('--verbose') && err instanceof Error && err.stack) {
      deps.io.stderr.write(`${err.stack}\n`);
    }
    return code;
  };

  if (argv.length === 0 || (argv.length === 1 && wantsHelp(argv))) {
    write(rootHelp(deps.version));
    return EXIT.ok;
  }
  if (argv[0] === '--version' || argv[0] === 'version') {
    write(json ? `${JSON.stringify({ version: deps.version })}\n` : `${deps.version}\n`);
    return EXIT.ok;
  }
  if (argv[0] === 'help') {
    const topic = argv.slice(1).filter((t) => !t.startsWith('-'));
    if (!topic.length) {
      write(rootHelp(deps.version));
      return EXIT.ok;
    }
    if (topic[0] === 'exit-codes') {
      write(`${EXIT_CODE_HELP}\n`);
      return EXIT.ok;
    }
    try {
      const { path, rest } = resolveCommand(topic);
      if (rest.length && !path.at(-1)!.run) throw new UsageError(`unknown command "${rest[0]}"`);
      write(helpText(path));
      return EXIT.ok;
    } catch (err) {
      return fail(err);
    }
  }

  let path: Command[] = [ROOT];
  try {
    const resolved = resolveCommand(argv);
    path = resolved.path;
    const cmd = path.at(-1)!;
    const shown = path;
    if (cmd === ROOT) throw new UsageError(`missing command (see \`ot --help\`)`);
    if (wantsHelp(resolved.rest)) {
      write(helpText(shown));
      return EXIT.ok;
    }
    if (!cmd.run) {
      if (json) {
        const msg = `missing subcommand for \`${shown.map((c) => c.name).join(' ')}\``;
        write(`${JSON.stringify(errorDocument(new UsageError(msg), EXIT.usage), null, 2)}\n`);
      }
      deps.io.stderr.write(helpText(shown));
      return EXIT.usage;
    }
    const args = parseCommandArgs(cmd, resolved.rest);
    const ctx = new Ctx(deps, globalsFrom(args));
    return await cmd.run(ctx, args);
  } catch (err) {
    return fail(err, path);
  }
}
