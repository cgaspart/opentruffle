import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type EngineProfile, EngineProfile as EngineProfileSchema, type OtConfig } from '@opentruffle/shared';
import { type CommandResult, type Ctx, SERVICE_USER } from './context.js';

/**
 * Facts about the box that local commands (`models`, `doctor`, `dream doctor`, `restore`) read
 * straight from disk, matching what deploy/install.sh records (docs/install.md, "The active
 * profile").
 */

export const enginesDir = (dataDir: string) => join(dataDir, 'engines');
export const airgapMarker = (dataDir: string) => join(dataDir, 'airgap.on');

/** The profile the engines run: `engines/profile` (installer and core write it), else the config. */
export function activeProfile(config: OtConfig): EngineProfile {
  const file = join(enginesDir(config.data_dir), 'profile');
  if (existsSync(file)) {
    try {
      const p = EngineProfileSchema.safeParse(readFileSync(file, 'utf8').trim());
      if (p.success) return p.data;
    } catch {
      // unreadable: fall back to the configured profile
    }
  }
  return config.profile;
}

export function airgapOn(config: OtConfig): boolean {
  return existsSync(airgapMarker(config.data_dir));
}

/**
 * `systemctl --user` for the service user's units: directly when we are that user, through
 * `-M opentruffle@` when root (the installer's own pattern).
 */
export function userSystemctl(ctx: Ctx, args: string[]): Promise<CommandResult> {
  const user = ctx.env.OT_SERVICE_USER || SERVICE_USER;
  const prefix = ctx.deps.uid === 0 ? ['--user', '-M', `${user}@`] : ['--user'];
  return ctx.deps.run('systemctl', [...prefix, ...args], { timeoutMs: 180_000 });
}

export async function unitActive(ctx: Ctx, unit: string): Promise<boolean> {
  const r = await userSystemctl(ctx, ['is-active', '--quiet', unit]);
  return r.code === 0;
}
