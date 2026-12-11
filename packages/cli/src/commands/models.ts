import { nullLogger, systemClock } from '@opentruffle/kernel';
import {
  EngineProfile,
  type EngineProfile as EngineProfileT,
  type ModelManifest,
  ModelRole,
  type ModelRole as ModelRoleT,
  type OtConfig,
  type PullProgress,
} from '@opentruffle/shared';
import { bool, type Command, str } from '../command.js';
import type { Ctx } from '../context.js';
import { CliError, EXIT, errorMessage, isAbortError, UsageError } from '../exit.js';
import { activeProfile, airgapOn } from '../local.js';
import { formatBytes, formatTime, table } from '../output.js';

/** The part of the inference ModelRegistryControl the CLI uses (tests inject a fake). */
export interface RegistryLike {
  manifest(): ModelManifest | null;
  pull(
    o: {
      profile: string;
      includeDreamBase?: boolean;
      only?: readonly ModelRoleT[];
      update?: boolean;
      signal?: AbortSignal;
    },
    onProgress?: (p: PullProgress) => void,
  ): Promise<ModelManifest>;
  verify(o?: { quick?: boolean }): Promise<{ ok: boolean; problems: string[] }>;
  readonly modelsDir: string;
}

export type RegistryFactory = (o: { config: OtConfig; fetch: typeof fetch }) => Promise<RegistryLike>;

const defaultRegistry: RegistryFactory = async ({ config, fetch }) => {
  const { createModelRegistryControl } = await import('@opentruffle/inference');
  return createModelRegistryControl({ dataDir: config.data_dir, config, clock: systemClock, log: nullLogger, fetch });
};

export function registryFor(ctx: Ctx): Promise<RegistryLike> {
  const factory = ctx.hook<RegistryFactory>('modelRegistry') ?? defaultRegistry;
  return factory({ config: ctx.config(), fetch: ctx.deps.fetch });
}

function parseProfile(ctx: Ctx, v: string | undefined): EngineProfileT {
  if (v === undefined) return activeProfile(ctx.config());
  const p = EngineProfile.safeParse(v);
  if (!p.success) throw new UsageError(`--profile must be one of ${EngineProfile.options.join(', ')}`);
  return p.data;
}

function parseOnly(v: string | undefined): ModelRoleT[] | undefined {
  if (v === undefined) return undefined;
  return v.split(',').map((role) => {
    const r = ModelRole.safeParse(role.trim());
    if (!r.success) throw new UsageError(`--only takes a comma-separated list of ${ModelRole.options.join(', ')}`);
    return r.data;
  });
}

/** Progress lines: per-file phases, and download percentage at most every 2 s (or 10% steps off a TTY). */
class PullReporter {
  private readonly phase = new Map<string, string>();
  private readonly lastPct = new Map<string, number>();
  private lastWrite = 0;
  private live = false;

  constructor(private readonly ctx: Ctx) {}

  on = (p: PullProgress): void => {
    const tty = Boolean(this.ctx.io.stderr.isTTY);
    if (p.phase === 'downloading') {
      const pct = p.bytes_total > 0 ? Math.floor((p.bytes_done / p.bytes_total) * 100) : 0;
      const prev = this.lastPct.get(p.file) ?? -1;
      const now = this.ctx.deps.now();
      if (this.phase.get(p.file) !== 'downloading') {
        this.endLive();
        this.ctx.err(`↓ ${p.file} (${formatBytes(p.bytes_total)})`);
      } else if (tty && now - this.lastWrite >= 500) {
        this.ctx.io.stderr.write(`\r  ${pct}%  ${formatBytes(p.bytes_done)} / ${formatBytes(p.bytes_total)}   `);
        this.live = true;
        this.lastWrite = now;
      } else if (!tty && Math.floor(pct / 10) > Math.floor(prev / 10) && now - this.lastWrite >= 2000) {
        this.ctx.err(`  ${pct}%  ${formatBytes(p.bytes_done)} / ${formatBytes(p.bytes_total)}`);
        this.lastWrite = now;
      }
      this.lastPct.set(p.file, pct);
    } else if (p.phase !== this.phase.get(p.file)) {
      this.endLive();
      if (p.phase === 'verifying') this.ctx.err(`  verifying ${p.file}`);
      else if (p.phase === 'done') this.ctx.err(`✓ ${p.file}`);
      else if (p.phase === 'error') this.ctx.err(`✗ ${p.file}: ${p.error ?? 'failed'}`);
      else if (p.phase === 'resolving' && this.ctx.opts.verbose) this.ctx.err(`  resolving ${p.file}`);
    }
    this.phase.set(p.file, p.phase);
  };

  endLive(): void {
    if (this.live) this.ctx.io.stderr.write('\n');
    this.live = false;
  }
}

function summarize(m: ModelManifest) {
  const byRole = new Map<string, { files: number; bytes: number }>();
  for (const f of m.files) {
    const r = byRole.get(f.role) ?? { files: 0, bytes: 0 };
    r.files++;
    r.bytes += f.bytes;
    byRole.set(f.role, r);
  }
  return {
    profile: m.profile,
    updated_at: m.updated_at,
    files: m.files.length,
    bytes: m.files.reduce((s, f) => s + f.bytes, 0),
    roles: Object.fromEntries(byRole),
  };
}

export const modelsCommand: Command = {
  name: 'models',
  summary: 'download and check the model files (runs on the box)',
  subcommands: [
    {
      name: 'pull',
      summary: "download the profile's models (resumes, verifies sha256, writes models/manifest.json)",
      maxPositionals: 0,
      description: `Run as the opentruffle user on the box (the installer does: ot models pull --profile standard).
Downloads resume where they stopped; every file is verified against the Hub's sha256.`,
      options: {
        profile: {
          type: 'string',
          value: '<name>',
          description: 'standard, lean, turbo or max (default: the active profile)',
        },
        'include-dream-base': { type: 'boolean', description: 'also the bf16 checkpoint Dream trains on (~114 GB)' },
        only: {
          type: 'string',
          value: '<roles>',
          description: 'only these models, e.g. stt,vad,tts for voice',
        },
        update: { type: 'boolean', description: "follow each repo's main instead of the release-pinned commits" },
      },
      async run(ctx, a) {
        const config = ctx.config();
        const profile = parseProfile(ctx, str(a, 'profile'));
        const only = parseOnly(str(a, 'only'));
        if (airgapOn(config)) {
          throw new CliError('air-gap mode is on: model downloads are disabled (turn it off with `ot airgap off`)');
        }
        const registry = await registryFor(ctx);
        const reporter = new PullReporter(ctx);
        if (!ctx.json) ctx.err(`pulling the ${only ? only.join(', ') : profile} models into ${registry.modelsDir}`);
        try {
          const manifest = await ctx.deps.interrupts.scope((signal) =>
            registry.pull(
              {
                profile,
                includeDreamBase: bool(a, 'include-dream-base'),
                ...(only ? { only } : {}),
                ...(bool(a, 'update') ? { update: true } : {}),
                signal,
              },
              reporter.on,
            ),
          );
          reporter.endLive();
          const sum = summarize(manifest);
          if (ctx.json) ctx.printJson({ ok: true, ...sum, manifest });
          else
            ctx.out(
              `${sum.files} files, ${formatBytes(sum.bytes)}: ${only ? only.join(', ') : `models for ${profile}`} ready`,
            );
          return EXIT.ok;
        } catch (err) {
          reporter.endLive();
          if (isAbortError(err))
            throw new CliError('download interrupted (run the same command to resume)', EXIT.interrupted);
          throw new CliError(`model download failed: ${errorMessage(err)}`, EXIT.error);
        }
      },
    },
    {
      name: 'list',
      summary: 'the downloaded model files (models/manifest.json)',
      maxPositionals: 0,
      async run(ctx) {
        const registry = await registryFor(ctx);
        const m = registry.manifest();
        if (!m) {
          if (ctx.json) ctx.printJson({ manifest: null });
          else ctx.out('no models have been pulled (run `ot models pull`)');
          return EXIT.ok;
        }
        if (ctx.json) ctx.printJson({ ...summarize(m), manifest: m });
        else {
          ctx.out(`profile ${m.profile}, updated ${formatTime(m.updated_at)}`);
          ctx.out(
            table(
              m.files.map((f) => [f.role, f.local_path, formatBytes(f.bytes), f.revision.slice(0, 12)]),
              ['ROLE', 'FILE', 'SIZE', 'REVISION'],
            ),
          );
        }
        return EXIT.ok;
      },
    },
    {
      name: 'verify',
      summary: 'check that every file in the manifest is present and intact',
      maxPositionals: 0,
      options: { quick: { type: 'boolean', description: 'sizes only (no hashing)' } },
      async run(ctx, a) {
        const registry = await registryFor(ctx);
        const res = await registry.verify({ quick: bool(a, 'quick') });
        if (ctx.json) ctx.printJson(res);
        else if (res.ok) ctx.out('all model files verified');
        else for (const p of res.problems) ctx.out(`✗ ${p}`);
        return res.ok ? EXIT.ok : EXIT.error;
      },
    },
  ],
};
