import { resolve } from 'node:path';
import type { AppManifestParsed, InstallRequest, PermissionLevel, ScheduleSpec } from '@opentruffle/shared';
import { type Args, bool, type Command, intOption, list, requirePositional, str } from '../command.js';
import type { Ctx } from '../context.js';
import { ApiCallError, CliError, EXIT, UsageError } from '../exit.js';
import type { ApiClient } from '../http/client.js';
import { formatBytes, formatTime, table, truncate } from '../output.js';
import { packAppDir } from '../tar-pack.js';
import { checkAppDir, findTemplate, installRequestFor, planSteps, scaffoldApp } from './apps-local.js';
import {
  confirmReplace,
  identifyApp,
  installedApp,
  localUpdatePreview,
  postUpdate,
  printUpdate,
  updateRefused,
} from './apps-update.js';
import { driveSession, parseAnswers, parseFileAnswers, reportSession, type SessionInputs } from './install-session.js';

const ANSWER_OPTIONS = {
  answer: { type: 'string', multiple: true, value: '<id=value>', description: 'answer an install step field' },
  'answers-file': { type: 'string', value: '<file.json>', description: 'answers as a JSON object {id: value}' },
  file: { type: 'string', multiple: true, value: '<step=path>', description: 'file for a `files` install step' },
  'sign-in-timeout': {
    type: 'string',
    value: '<seconds>',
    description: 'wait this long for OAuth/device/browser sign-ins (default 600)',
  },
} as const satisfies Command['options'];

function sessionInputs(ctx: Ctx, a: Args): SessionInputs {
  return {
    answers: parseAnswers(ctx, list(a, 'answer'), str(a, 'answers-file')),
    files: parseFileAnswers(list(a, 'file')),
    signInTimeoutMs: (intOption(a, 'sign-in-timeout', { min: 1 }) ?? 600) * 1000,
    pollMs: 2000,
  };
}

/** Whether core runs on this machine (a local path is only meaningful to a local core). */
function coreIsLocal(baseUrl: string): boolean {
  if (baseUrl.startsWith('unix:')) return true;
  try {
    const h = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '::1' || /^127\./.test(h);
  } catch {
    return false;
  }
}

async function confirmed(ctx: Ctx, a: Args, question: string): Promise<boolean> {
  if (bool(a, 'yes')) return true;
  const answer = await ctx.io.prompt(question);
  if (answer === null) throw new UsageError('confirm with --yes');
  return /^y(es)?$/i.test(answer.trim());
}

function cancelled(ctx: Ctx): number {
  if (ctx.json) {
    ctx.printJson({
      ok: false,
      exit_code: EXIT.error,
      cancelled: true,
      error: { code: 'cancelled', message: 'cancelled' },
    });
  } else {
    ctx.err('cancelled');
  }
  return EXIT.error;
}

/** "Delete data from this connection" (O10): separate from removing it. */
async function forget(ctx: Ctx, a: Args, kind: 'connection' | 'app'): Promise<number> {
  const id = requirePositional(a, 0, kind === 'app' ? 'app id' : 'connection id');
  const what = kind === 'app' ? `everything ${id} brought in` : `everything connection ${id} brought in`;
  const question = `Delete ${what}, with its Bulletin posts and Home cards? It stays connected (if it still is); facts already learned from it stay in memory. [y/N] `;
  if (!(await confirmed(ctx, a, question))) return cancelled(ctx);
  const r =
    kind === 'app'
      ? await ctx.client().call('DELETE /apps/:id/data', { params: { id } })
      : await ctx.client().call('DELETE /connections/:id/data', { params: { id } });
  if (ctx.json) ctx.printJson(r);
  else {
    ctx.out(`deleted ${r.deleted} item${r.deleted === 1 ? '' : 's'} from ${id}`);
    ctx.out('facts already learned from it stay in memory (remove them in Settings → Memory)');
  }
  return EXIT.ok;
}

const FORGET_OPTIONS = {
  yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' },
} as const satisfies Command['options'];

async function runValidate(ctx: Ctx, a: Args): Promise<number> {
  const dir = resolve(ctx.deps.cwd, a.positionals[0] ?? '.');
  const check = await checkAppDir(dir);
  const ok = check.problems.length === 0;
  if (ctx.json) {
    ctx.printJson({
      ok,
      dir,
      manifest_file: check.manifestFile,
      manifest: check.manifest,
      problems: check.problems,
      warnings: check.warnings,
    });
  } else {
    if (check.manifest) ctx.out(`${check.manifest.name} (${check.manifest.bundle_id} ${check.manifest.version})`);
    for (const p of check.problems) ctx.out(`  ✗ ${p}`);
    for (const w of check.warnings) ctx.out(`  ! ${w}`);
    ctx.out(ok ? 'manifest is valid' : `${check.problems.length} problem(s)`);
  }
  return ok ? EXIT.ok : EXIT.error;
}

interface DeployPlan {
  request: InstallRequest;
  localDir: string | null;
  check: Awaited<ReturnType<typeof checkAppDir>> | null;
  problems: string[];
  warnings: string[];
  upload: string | null;
}

/** `ot apps deploy --update`: redeploy the installed app in place (see apps-update.ts). */
async function runUpdate(ctx: Ctx, a: Args, p: DeployPlan): Promise<number> {
  const dryRun = bool(a, 'dry-run');
  const manifest = p.check?.manifest;
  if (p.problems.length && !dryRun) {
    for (const x of p.problems) ctx.err(`✗ ${x}`);
    throw new CliError(`not deploying: ${p.problems.length} problem(s) (see \`ot apps validate\`)`);
  }
  const client = ctx.client();
  if (dryRun) {
    const problems = [...p.problems];
    let preview: Awaited<ReturnType<typeof localUpdatePreview>> | null = null;
    if (manifest) {
      // A local directory is compared with the installed manifest here: nothing is uploaded.
      const app = await installedApp(client, manifest.bundle_id);
      if (app) preview = await localUpdatePreview(app, manifest, app.connection_count ?? 0);
      else problems.push(`${manifest.bundle_id} is not installed; deploy it without --update`);
    } else if (!p.localDir) {
      try {
        preview = await postUpdate(client, {
          source: p.request.source,
          ...(p.request.kind ? { kind: p.request.kind } : {}),
          dry_run: true,
        });
      } catch (err) {
        if (!(err instanceof ApiCallError && err.status === 404)) throw err;
        problems.push(err.message);
      }
    }
    const ok = problems.length === 0 && (preview?.blockers.length ?? 0) === 0;
    if (ctx.json) {
      ctx.printJson({
        dry_run: true,
        update: true,
        ok,
        request: p.request,
        upload: p.upload !== null,
        ...(preview ?? {}),
        problems,
        warnings: p.warnings,
      });
    } else {
      if (preview) printUpdate(ctx, preview, { dryRun: true });
      for (const x of problems) ctx.out(`  ✗ ${x}`);
      for (const w of p.warnings) ctx.out(`  ! ${w}`);
      ctx.out(ok ? 'ready to update (nothing was changed)' : 'nothing was changed');
    }
    return ok ? EXIT.ok : EXIT.error;
  }
  for (const w of p.warnings) ctx.err(`! ${w}`);
  let body: Parameters<typeof postUpdate>[1] = {
    source: p.request.source,
    ...(p.request.kind ? { kind: p.request.kind } : {}),
    ...(manifest ? { app_id: manifest.bundle_id } : {}),
  };
  if (p.upload) {
    const packed = packAppDir(p.upload);
    if (!ctx.json) ctx.err(`uploading ${p.upload} (${packed.files} files, ${formatBytes(packed.data.length)})…`);
    const up = await client.uploadBundle(packed.data);
    body = { ...body, source: up.source, kind: 'upload' };
  }
  if (!ctx.json) ctx.err(`redeploying ${manifest?.bundle_id ?? p.request.source}…`);
  let r: Awaited<ReturnType<typeof postUpdate>>;
  try {
    r = await postUpdate(client, body);
  } catch (err) {
    updateRefused(ctx, err);
  }
  if (ctx.json) ctx.printJson({ ok: true, ...r });
  else printUpdate(ctx, r, { dryRun: false });
  return EXIT.ok;
}

/**
 * `--replace`: find and confirm replacing the installed app BEFORE uploading a bundle (N-MD-3),
 * then return the installed app to uninstall (or null if not installed yet, or `'cancelled'`).
 */
async function prepareReplace(
  ctx: Ctx,
  a: Args,
  client: ApiClient,
  body: InstallRequest,
  manifest: AppManifestParsed | null | undefined,
): Promise<Awaited<ReturnType<typeof installedApp>> | 'cancelled'> {
  // A git / OCI / catalog / remote MCP source: work out which app it is without installing it.
  const appId = manifest?.bundle_id ?? (await identifyApp(client, body));
  const installed = appId ? await installedApp(client, appId) : undefined;
  if (!installed) {
    if (!ctx.json) ctx.err(`${appId ?? 'the app'} is not installed yet; installing it`);
    return undefined;
  }
  if (installed.source === 'builtin') throw new CliError(`${installed.name} is built in and cannot be replaced`);
  if (!(await confirmReplace(ctx, installed, bool(a, 'yes')))) return 'cancelled';
  return installed;
}

async function runDeploy(ctx: Ctx, a: Args): Promise<number> {
  const update = bool(a, 'update');
  const replace = bool(a, 'replace');
  if (update && replace) throw new UsageError('--update and --replace exclude each other');
  if (update && (list(a, 'answer').length || str(a, 'answers-file') || list(a, 'file').length || str(a, 'label'))) {
    throw new UsageError(
      '--update keeps the installed connections and their answers; --answer, --answers-file, --file and --label are for new installs (or --replace)',
    );
  }
  const source = a.positionals[0] ?? '.';
  const label = str(a, 'label');
  const { request, localDir } = await installRequestFor(source, {
    cwd: ctx.deps.cwd,
    ...(str(a, 'kind') ? { kind: str(a, 'kind')! } : {}),
    ...(label ? { label } : {}),
  });
  const inputs = sessionInputs(ctx, a);
  const problems: string[] = [];
  const warnings: string[] = [];
  let check: Awaited<ReturnType<typeof checkAppDir>> | null = null;
  let upload: string | null = null;
  if (localDir) {
    check = await checkAppDir(localDir);
    problems.push(...check.problems);
    warnings.push(...check.warnings);
    // A core on another machine cannot read `localDir`: the directory is packed and uploaded with
    // `POST /apps/bundles`, and installed from the returned `upload:<sha256>` source.
    if (bool(a, 'upload') || !coreIsLocal(ctx.baseUrl())) upload = localDir;
  }
  if (update) return runUpdate(ctx, a, { request, localDir, check, problems, warnings, upload });
  const steps = check?.manifest
    ? planSteps(check.manifest.install_steps, inputs.answers, inputs.files, {
        interactive: ctx.interactive && !bool(a, 'dry-run'),
        cwd: ctx.deps.cwd,
      })
    : [];
  for (const s of steps) if (s.problem) problems.push(`install step ${s.id}: ${s.problem}`);

  if (bool(a, 'dry-run')) {
    const m = check?.manifest;
    const plan = {
      dry_run: true,
      ok: problems.length === 0,
      ...(replace ? { replace: true } : {}),
      request,
      upload: upload !== null,
      manifest: m
        ? {
            bundle_id: m.bundle_id,
            name: m.name,
            version: m.version,
            description: m.description,
            image: m.image ?? null,
            build: m.build ?? null,
            foreground: m.foreground ?? null,
            foreground_command: check?.foregroundCommand ?? null,
            background: m.background ?? null,
            remote_mcp: m.remote_mcp ?? null,
            permissions_default: m.permissions_default,
            requires_internet: m.requires_internet,
            network_egress: m.network?.egress ?? [],
          }
        : null,
      steps,
      problems,
      warnings,
    };
    if (ctx.json) ctx.printJson(plan);
    else {
      if (upload) ctx.out(`Dry run: would upload ${upload} with POST /api/apps/bundles to ${ctx.baseUrl()}`);
      if (replace)
        ctx.out(`Dry run: would uninstall ${m?.bundle_id ?? 'the installed app'} first (its data stays), if installed`);
      ctx.out(`Dry run: would POST /api/apps/install ${JSON.stringify(request)} to ${ctx.baseUrl()}`);
      if (m) {
        ctx.out(`  app        ${m.name} (${m.bundle_id} ${m.version})`);
        const runs = [
          m.image ? `image ${m.image}` : m.build ? `build ${m.build.containerfile}` : null,
          m.foreground ? `tools over MCP :${m.foreground.mcp.port}${m.foreground.mcp.path}` : null,
          m.background ? `background cycle (${describeSchedule(m.background.default_schedule)})` : null,
          m.remote_mcp ? `remote MCP ${m.remote_mcp.url}` : null,
        ].filter(Boolean);
        ctx.out(`  runs       ${runs.join('; ') || '-'}`);
        ctx.out(`  permission ${m.permissions_default}${m.requires_internet ? '' : ', works offline'}`);
        if (steps.length) {
          ctx.out('  install steps:');
          for (const s of steps)
            ctx.out(
              `    ${s.id.padEnd(16)} ${s.type.padEnd(13)} ${s.readiness.padEnd(8)} ${s.label}${s.problem ? `  ✗ ${s.problem}` : ''}`,
            );
        }
      } else if (!localDir) {
        ctx.out('  the manifest is fetched by core from the source; nothing to check locally');
      }
      for (const p of problems) ctx.out(`  ✗ ${p}`);
      for (const w of warnings) ctx.out(`  ! ${w}`);
      ctx.out(
        problems.length
          ? `${problems.length} problem(s); nothing was deployed`
          : 'ready to deploy (nothing was changed)',
      );
    }
    return problems.length ? EXIT.error : EXIT.ok;
  }

  if (problems.length) {
    for (const p of problems) ctx.err(`✗ ${p}`);
    throw new CliError(`not deploying: ${problems.length} problem(s) (see \`ot apps validate\`)`);
  }
  for (const w of warnings) ctx.err(`! ${w}`);
  const client = ctx.client();
  let body = request;
  // Confirm --replace BEFORE uploading a bundle so a declined prompt never leaves an orphan upload (N-MD-3).
  let toUninstall: Awaited<ReturnType<typeof installedApp>>;
  if (replace) {
    const prep = await prepareReplace(ctx, a, client, body, check?.manifest);
    if (prep === 'cancelled') return cancelled(ctx);
    toUninstall = prep;
  }
  if (upload) {
    const packed = packAppDir(upload);
    if (!ctx.json) ctx.err(`uploading ${upload} (${packed.files} files, ${formatBytes(packed.data.length)})…`);
    const up = await client.uploadBundle(packed.data);
    body = { source: up.source, kind: 'upload', ...(request.label ? { label: request.label } : {}) };
  }
  if (toUninstall) {
    await client.call('DELETE /apps/:id', { params: { id: toUninstall.id }, query: { purge_data: false } });
    if (!ctx.json) ctx.err(`uninstalled ${toUninstall.id} ${toUninstall.version}`);
  }
  const session = await client.call('POST /apps/install', { body });
  if (!ctx.json) ctx.err(`installing ${session.app_id} (session ${session.id})…`);
  const done = await driveSession(ctx, client, session, inputs);
  return reportSession(ctx, done, 'installed');
}

function describeSchedule(s: ScheduleSpec): string {
  switch (s.kind) {
    case 'interval':
      return `every ${s.every}`;
    case 'always':
      return 'always running';
    case 'times':
      return `at ${s.run_times.join(', ')}`;
    case 'once':
      return `once at ${new Date(s.at).toISOString()}`;
    case 'cron':
      return `cron ${s.expr}`;
  }
}

export const appsCommand: Command = {
  name: 'apps',
  summary: 'build, validate, deploy and manage apps',
  subcommands: [
    {
      name: 'list',
      summary: 'installed apps',
      maxPositionals: 0,
      async run(ctx) {
        const { apps } = await ctx.client().call('GET /apps');
        if (ctx.json) ctx.printJson({ apps });
        else
          ctx.out(
            table(
              apps.map((x) => [
                x.id,
                x.name,
                x.version,
                x.source,
                x.enabled ? 'enabled' : 'disabled',
                x.connection_count ?? '',
              ]),
              ['ID', 'NAME', 'VERSION', 'SOURCE', 'STATE', 'CONNECTIONS'],
            ),
          );
        return EXIT.ok;
      },
    },
    {
      name: 'catalog',
      summary: 'search the app catalog',
      usage: '[<query...>]',
      async run(ctx, a) {
        const q = a.positionals.join(' ').trim();
        const { apps } = await ctx.client().call('GET /apps/catalog', { query: q ? { q } : {} });
        if (ctx.json) ctx.printJson({ apps });
        else
          ctx.out(
            table(
              apps.map((x) => [
                x.bundle_id,
                x.name,
                x.version,
                x.installed ? 'installed' : '',
                truncate(x.description, 60),
              ]),
              ['BUNDLE ID', 'NAME', 'VERSION', '', 'DESCRIPTION'],
            ),
          );
        return EXIT.ok;
      },
    },
    {
      name: 'create',
      summary: 'scaffold a new app from the Python template',
      usage: '<dir>',
      maxPositionals: 1,
      options: {
        name: { type: 'string', value: '<name>', description: 'display name (default: from the directory)' },
        'bundle-id': { type: 'string', value: '<id>', description: 'reverse-DNS bundle id (default dev.local.<slug>)' },
        description: { type: 'string', value: '<text>', description: 'one-line description' },
        template: { type: 'string', value: '<dir>', description: 'template directory (default templates/app-python)' },
      },
      async run(ctx, a) {
        const target = resolve(ctx.deps.cwd, requirePositional(a, 0, 'target directory'));
        const res = scaffoldApp({
          target,
          template: findTemplate(ctx.env, str(a, 'template') ? resolve(ctx.deps.cwd, str(a, 'template')!) : undefined),
          ...(str(a, 'name') ? { name: str(a, 'name')! } : {}),
          ...(str(a, 'bundle-id') ? { bundleId: str(a, 'bundle-id')! } : {}),
          ...(str(a, 'description') ? { description: str(a, 'description')! } : {}),
        });
        const check = await checkAppDir(target);
        if (check.problems.length) throw new CliError(`the scaffold does not validate: ${check.problems.join('; ')}`);
        if (ctx.json) ctx.printJson({ ok: true, ...res });
        else {
          ctx.out(`created ${res.name} (${res.bundleId}) in ${res.dir}`);
          ctx.out('next: edit opentruffle.app.yaml and the tools, then');
          ctx.out(`  ot apps validate ${a.positionals[0]}`);
          ctx.out(`  ot apps deploy ${a.positionals[0]} --dry-run`);
        }
        return EXIT.ok;
      },
    },
    {
      name: 'validate',
      summary: "check an app directory's manifest and files",
      usage: '[<dir>]',
      maxPositionals: 1,
      run: runValidate,
    },
    {
      name: 'deploy',
      summary: 'install an app (local dir, git URL, OCI image, remote MCP URL or catalog id)',
      usage: '[<source>]',
      maxPositionals: 1,
      description: `The source defaults to the current directory. A local directory is validated first and
sent as an absolute path, which core reads from its own disk, so it is refused unless core
runs on this machine (loopback URL or unix socket): run it on the box, or deploy a git / OCI source.
--dry-run validates and prints the plan (request, manifest, install steps and which answers
are still missing) without contacting core; it exits 1 when deploying would fail.

An app that is already installed is redeployed with --update (new code and manifest in place;
its connections, sign-ins, permissions and data stay) or --replace (uninstall it, keeping
the data, then install the new version and answer its install steps again). --update is
refused when the new version adds install steps the connections never answered, or changes
one they cannot reuse (more OAuth scopes, a different bash setup, a stricter text answer); use
--replace then. With --update, --dry-run compares the manifests (it asks core which version is
installed) and lists what would change.

Examples:
  ot apps deploy ./my-app --dry-run --json
  ot apps deploy ./my-app --answer name=Ada
  ot apps deploy ./my-app --update
  ot apps deploy ./my-app --replace --yes --answer name=Ada
  ot apps deploy https://github.com/me/whoop-app.git --label personal`,
      options: {
        'dry-run': { type: 'boolean', short: 'n', description: 'validate and show the plan; change nothing' },
        update: {
          type: 'boolean',
          short: 'u',
          description: 'redeploy the installed app in place (keeps connections and data)',
        },
        replace: {
          type: 'boolean',
          description: 'uninstall the installed app (keeping its data), then install this version',
        },
        yes: { type: 'boolean', short: 'y', description: 'do not ask before --replace removes the installed app' },
        upload: {
          type: 'boolean',
          description: 'upload a local directory to core even when core runs on this machine (e.g. in a container)',
        },
        kind: {
          type: 'string',
          value: '<kind>',
          description: 'catalog, git, oci, remote_mcp or local (default: detected)',
        },
        label: { type: 'string', value: '<label>', description: 'label of the first connection' },
        ...ANSWER_OPTIONS,
      },
      run: runDeploy,
    },
    {
      name: 'remove',
      summary: 'uninstall an app',
      usage: '<app-id>',
      maxPositionals: 1,
      options: {
        'purge-data': { type: 'boolean', description: "also delete the data the app's connections brought in" },
        yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' },
      },
      async run(ctx, a) {
        const id = requirePositional(a, 0, 'app id');
        if (!bool(a, 'yes')) {
          const answer = await ctx.io.prompt(
            `Uninstall ${id}${bool(a, 'purge-data') ? ' and delete its data' : ''}? [y/N] `,
          );
          if (answer === null) throw new UsageError('confirm with --yes');
          if (!/^y(es)?$/i.test(answer.trim())) return cancelled(ctx);
        }
        await ctx.client().call('DELETE /apps/:id', { params: { id }, query: { purge_data: bool(a, 'purge-data') } });
        if (ctx.json) ctx.printJson({ ok: true });
        else
          ctx.out(
            `removed ${id}${bool(a, 'purge-data') ? '' : `; what it brought in stays (delete it with: ot apps forget ${id})`}`,
          );
        return EXIT.ok;
      },
    },
    {
      name: 'data',
      summary: 'what each app and connection brought in, removed ones included',
      maxPositionals: 0,
      async run(ctx) {
        const { sources } = await ctx.client().call('GET /apps/data');
        if (ctx.json) ctx.printJson({ sources });
        else if (!sources.length) ctx.out('no app has brought anything in');
        else
          ctx.out(
            table(
              sources.map((x) => [
                x.app_name ?? x.app_id,
                x.connection_id ?? '-',
                x.label ?? (x.status === 'removed' ? '(removed)' : '-'),
                x.items,
                x.last_at ? formatTime(x.last_at) : '-',
                x.status,
              ]),
              ['APP', 'CONNECTION', 'LABEL', 'ITEMS', 'LAST', 'STATUS'],
            ),
          );
        return EXIT.ok;
      },
    },
    {
      name: 'forget',
      summary: 'delete everything an app brought in, without uninstalling it (also after removal)',
      usage: '<app-id>',
      maxPositionals: 1,
      options: FORGET_OPTIONS,
      run: (ctx, a) => forget(ctx, a, 'app'),
    },
  ],
};

const PERMISSIONS: readonly PermissionLevel[] = ['default', 'read_only', 'read_write', 'auto_review'];

export const connectionsCommand: Command = {
  name: 'connections',
  summary: "manage apps' connections (accounts)",
  subcommands: [
    {
      name: 'list',
      summary: 'connections of every app, or of one',
      usage: '[<app-id>]',
      maxPositionals: 1,
      async run(ctx, a) {
        const client = ctx.client();
        const ids = a.positionals[0] ? [a.positionals[0]] : (await client.call('GET /apps')).apps.map((x) => x.id);
        const connections = [];
        for (const id of ids)
          connections.push(...(await client.call('GET /apps/:id/connections', { params: { id } })).connections);
        if (ctx.json) ctx.printJson({ connections });
        else
          ctx.out(
            table(
              connections.map((c) => [c.id, c.app_id, c.label, c.account_hint, c.permission, c.status]),
              ['ID', 'APP', 'LABEL', 'ACCOUNT', 'PERMISSION', 'STATUS'],
            ),
          );
        return EXIT.ok;
      },
    },
    {
      name: 'add',
      summary: 'add a connection (another account) to an installed app',
      usage: '<app-id>',
      maxPositionals: 1,
      options: { label: { type: 'string', value: '<label>', description: 'connection label' }, ...ANSWER_OPTIONS },
      async run(ctx, a) {
        const id = requirePositional(a, 0, 'app id');
        const client = ctx.client();
        const label = str(a, 'label');
        const session = await client.call('POST /apps/:id/connections', {
          params: { id },
          body: label ? { label } : {},
        });
        return reportSession(ctx, await driveSession(ctx, client, session, sessionInputs(ctx, a)), 'connected');
      },
    },
    {
      name: 'set',
      summary: "change a connection's label, permission or review notes",
      usage: '<connection-id>',
      maxPositionals: 1,
      options: {
        label: { type: 'string', value: '<label>', description: 'new label' },
        permission: { type: 'string', value: '<level>', description: PERMISSIONS.join(', ') },
        'review-notes': { type: 'string', value: '<text>', description: 'notes for the auto-reviewer ("" clears)' },
        'allow-proactive-writes': {
          type: 'string',
          value: '<true|false>',
          description: 'let proactive runs use write tools',
        },
      },
      async run(ctx, a) {
        const id = requirePositional(a, 0, 'connection id');
        const permission = str(a, 'permission');
        if (permission && !PERMISSIONS.includes(permission as PermissionLevel)) {
          throw new UsageError(`--permission must be one of ${PERMISSIONS.join(', ')}`);
        }
        const apw = str(a, 'allow-proactive-writes');
        if (apw !== undefined && apw !== 'true' && apw !== 'false')
          throw new UsageError('--allow-proactive-writes takes true or false');
        const notes = str(a, 'review-notes');
        const body = {
          ...(str(a, 'label') ? { label: str(a, 'label')! } : {}),
          ...(permission ? { permission: permission as PermissionLevel } : {}),
          ...(notes !== undefined ? { review_notes: notes === '' ? null : notes } : {}),
          ...(apw !== undefined ? { allow_proactive_writes: apw === 'true' } : {}),
        };
        if (!Object.keys(body).length) throw new UsageError('nothing to change (see --help)');
        const c = await ctx.client().call('PATCH /connections/:id', { params: { id }, body });
        if (ctx.json) ctx.printJson({ connection: c });
        else ctx.out(`${c.id}: ${c.label}, ${c.permission}, ${c.status}`);
        return EXIT.ok;
      },
    },
    {
      name: 'reconnect',
      summary: 'sign a connection in again',
      usage: '<connection-id>',
      maxPositionals: 1,
      options: ANSWER_OPTIONS,
      async run(ctx, a) {
        const id = requirePositional(a, 0, 'connection id');
        const client = ctx.client();
        const session = await client.call('POST /connections/:id/reconnect', { params: { id } });
        return reportSession(ctx, await driveSession(ctx, client, session, sessionInputs(ctx, a)), 'reconnected');
      },
    },
    {
      name: 'remove',
      summary: 'revoke a connection (its data stays unless --purge-data)',
      usage: '<connection-id>',
      maxPositionals: 1,
      options: {
        'purge-data': { type: 'boolean', description: 'also delete the data this connection brought in' },
        yes: { type: 'boolean', short: 'y', description: 'do not ask for confirmation' },
      },
      async run(ctx, a) {
        const id = requirePositional(a, 0, 'connection id');
        if (!bool(a, 'yes')) {
          const answer = await ctx.io.prompt(
            `Remove connection ${id}${bool(a, 'purge-data') ? ' and its data' : ''}? [y/N] `,
          );
          if (answer === null) throw new UsageError('confirm with --yes');
          if (!/^y(es)?$/i.test(answer.trim())) return cancelled(ctx);
        }
        await ctx
          .client()
          .call('DELETE /connections/:id', { params: { id }, query: { purge_data: bool(a, 'purge-data') } });
        if (ctx.json) ctx.printJson({ ok: true });
        else
          ctx.out(
            `removed ${id}${bool(a, 'purge-data') ? '' : `; what it brought in stays (delete it with: ot connections forget ${id})`}`,
          );
        return EXIT.ok;
      },
    },
    {
      name: 'forget',
      summary: 'delete everything a connection brought in, keeping it connected (also after removal)',
      usage: '<connection-id>',
      maxPositionals: 1,
      options: FORGET_OPTIONS,
      run: (ctx, a) => forget(ctx, a, 'connection'),
    },
  ],
};
