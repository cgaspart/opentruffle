import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { CliError } from './exit.js';

/**
 * Where `ot login` keeps the box URL and the API key it minted:
 * `$OT_CLI_CONFIG`, else `$XDG_CONFIG_HOME/opentruffle/cli.json`, else `~/.config/opentruffle/cli.json`.
 * The file is written with mode 0600 in a 0700 directory.
 */
export const StoredCredentials = z.object({
  url: z.string().min(1),
  api_key: z.string().min(1),
  /** Server id of the key, so `ot logout` can revoke it. */
  key_id: z.string().optional(),
  /** Local CA certificate to trust for this URL (LAN address). */
  ca_file: z.string().optional(),
  created_at: z.number().int().optional(),
});
export type StoredCredentials = z.infer<typeof StoredCredentials>;

export function credentialsPath(env: Record<string, string | undefined>): string {
  if (env.OT_CLI_CONFIG) return env.OT_CLI_CONFIG;
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config');
  return join(base, 'opentruffle', 'cli.json');
}

export function readCredentials(path: string): StoredCredentials | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new CliError(`cannot read ${path}: ${(err as Error).message} (remove it and run \`ot login\` again)`);
  }
  const parsed = StoredCredentials.safeParse(raw);
  if (!parsed.success) throw new CliError(`${path} is not a valid ot credentials file (run \`ot login\` again)`);
  return parsed.data;
}

export function readCredentialsLenient(path: string): StoredCredentials | null {
  try {
    return readCredentials(path);
  } catch {
    return null;
  }
}

export function writeCredentials(path: string, creds: StoredCredentials): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function removeCredentials(path: string): boolean {
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}
