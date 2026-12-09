import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { newId } from '@opentruffle/kernel';
import { type AppManifestParsed, DATA_SUBDIRS, type Skill } from '@opentruffle/shared';
import { parse as parseYaml } from 'yaml';
import type { AppsRuntime } from './connections.js';
import { appSlug, ManifestError, resolveInside, slugify } from './manifest.js';

// ---------------------------------------------------------------------------
// App skills (§1.5 A15, §2.3 `skills/<skill>/SKILL.md`): the SKILL.md folders a manifest lists
// under `skills:` are copied into the data dir at install (and on update) and registered in the
// `skills` table with the app's id, where `skill_read` finds them. Uninstall removes them.
// ---------------------------------------------------------------------------

/** Limits for one skill folder (they are prompts and small assets, not code bundles). */
const MAX_SKILL_BYTES = 5 * 1024 * 1024;
const MAX_SKILL_FILES = 200;
const MAX_SKILL_MD_BYTES = 256 * 1024;

export const skillsRoot = (rt: Pick<AppsRuntime, 'deps'>) => join(rt.deps.config.data_dir, DATA_SUBDIRS.skills);

/** `name` and `description` from SKILL.md's YAML front matter, falling back to the first paragraph. */
export function parseSkillMd(text: string): { name?: string; description: string } {
  let body = text;
  let meta: Record<string, unknown> = {};
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (fm) {
    try {
      const parsed = parseYaml(fm[1]!) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch {
      // not YAML: treat as body text
    }
    body = text.slice(fm[0].length);
  }
  const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : undefined;
  let description = typeof meta.description === 'string' ? meta.description.trim() : '';
  if (!description) {
    description =
      body
        .split(/\r?\n\s*\r?\n/)
        .map((p) => p.trim())
        .find((p) => p && !p.startsWith('#'))
        ?.replace(/\s+/g, ' ')
        .slice(0, 300) ?? '';
  }
  return { ...(name ? { name } : {}), description };
}

/** Pre-validate a skill folder's file count and total bytes (skipping symlinks) before modifying disk/DB. */
function validateSkillFolder(src: string): void {
  let files = 0;
  let bytes = 0;
  const walk = (from: string) => {
    for (const entry of readdirSync(from)) {
      const p = join(from, entry);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        files++;
        bytes += st.size;
        if (files > MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES) {
          throw new ManifestError(`skill folder ${src} is too large (limit ${MAX_SKILL_FILES} files, 5 MiB)`);
        }
      }
    }
  };
  walk(src);
}

/** Copy a folder without following or copying symlinks, within the size limits. */
function copySkillFolder(src: string, dest: string): void {
  let files = 0;
  let bytes = 0;
  const walk = (from: string, to: string) => {
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(from)) {
      const p = join(from, entry);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p, join(to, entry));
      else if (st.isFile()) {
        files++;
        bytes += st.size;
        if (files > MAX_SKILL_FILES || bytes > MAX_SKILL_BYTES) {
          throw new ManifestError(`skill folder ${src} is too large (limit ${MAX_SKILL_FILES} files, 5 MiB)`);
        }
        writeFileSync(join(to, entry), readFileSync(p), { mode: 0o600 });
      }
    }
  };
  walk(src, dest);
}

/** Remove an app's skills: their folders under the data dir and their `skills` rows. */
export function removeSkills(rt: Pick<AppsRuntime, 'db' | 'deps'>, appId: string): void {
  const root = resolve(skillsRoot(rt));
  const rows = rt.db.prepare<{ id: string; path: string }>('SELECT id, path FROM skills WHERE app_id = ?').all(appId);
  for (const r of rows) {
    const dir = resolve(dirname(r.path));
    if (dir.startsWith(root + sep)) rmSync(dir, { recursive: true, force: true });
  }
  rt.db.prepare('DELETE FROM skills WHERE app_id = ?').run(appId);
}

export interface PreparedSkills {
  folders: readonly { name: string; description: string; rel: string; scratchFrom?: string }[];
  hasSource: boolean;
  cleanup(): void;
}

/**
 * Validate every skill listed in `manifest.skills` (reading from `src.dir` or copying out of
 * `src.image` into a temporary scratch dir) without modifying installed skills or the DB.
 * Callers must always invoke `cleanup()` in a `finally` block.
 */
export async function prepareSkills(
  rt: AppsRuntime,
  appId: string,
  manifest: AppManifestParsed,
  src: { dir?: string; image?: string },
): Promise<PreparedSkills> {
  const folders = manifest.skills ?? [];
  if (!folders.length) return { folders: [], hasSource: true, cleanup: () => undefined };
  const log = rt.deps.log.child({ pkg: 'apps', part: 'skills', app: appId });
  if (!src.dir && !(src.image && rt.runners.podman)) {
    log.warn('the app lists skills but has no source to read them from');
    return { folders: [], hasSource: false, cleanup: () => undefined };
  }
  const root = skillsRoot(rt);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const scratch = join(rt.appsDir, '.skills', randomBytes(6).toString('hex'));
  const cleanup = () => rmSync(scratch, { recursive: true, force: true });
  const prepared: { name: string; description: string; rel: string; scratchFrom?: string }[] = [];
  const plannedNames = new Set<string>();
  const otherTaken = rt.db.prepare<{ app_id: string | null }>('SELECT app_id FROM skills WHERE name = ?');
  const existingOwned = new Set(
    rt.db
      .prepare<{ name: string }>('SELECT name FROM skills WHERE app_id = ?')
      .all(appId)
      .map((r) => r.name),
  );
  const takenByOther = (name: string): boolean => {
    if (plannedNames.has(name)) return true;
    const row = otherTaken.get(name);
    if (row && row.app_id !== appId) return true;
    if (!existingOwned.has(name) && existsSync(join(root, name))) return true;
    return false;
  };
  try {
    for (const [i, rel] of folders.entries()) {
      let from: string;
      let scratchFrom: string | undefined;
      if (src.dir) {
        const real = resolveInside(src.dir, rel);
        if (!real || lstatSync(real).isSymbolicLink() || !lstatSync(real).isDirectory()) {
          throw new ManifestError(`skills[${i}]: ${rel} is not a folder inside the app`);
        }
        from = real;
      } else {
        from = join(scratch, String(i));
        scratchFrom = from;
        await rt.runners.podman!.copyOut(src.image!, rel, from);
        if (!existsSync(from)) {
          throw new ManifestError(`skills[${i}]: ${rel} not found in image`);
        }
        const fromSt = lstatSync(from);
        if (fromSt.isSymbolicLink() || !fromSt.isDirectory()) {
          throw new ManifestError(`skills[${i}]: ${rel} is not a folder inside the image`);
        }
      }
      const md = join(from, 'SKILL.md');
      if (!existsSync(md) || lstatSync(md).isSymbolicLink() || !lstatSync(md).isFile()) {
        throw new ManifestError(`skills[${i}]: ${rel} has no SKILL.md`);
      }
      if (lstatSync(md).size > MAX_SKILL_MD_BYTES) throw new ManifestError(`skills[${i}]: SKILL.md is too large`);
      validateSkillFolder(from);
      const meta = parseSkillMd(readFileSync(md, 'utf8'));
      const base = slugify(meta.name ?? rel.split(/[\\/]/).filter(Boolean).at(-1) ?? '', '');
      if (!base) throw new ManifestError(`skills[${i}]: the skill needs a name`);
      let finalName = base;
      if (takenByOther(finalName)) finalName = `${appSlug(appId)}-${base}`;
      if (takenByOther(finalName)) throw new ManifestError(`a skill called ${base} already exists`);
      plannedNames.add(finalName);
      prepared.push({
        name: base,
        description: meta.description || base,
        rel,
        ...(scratchFrom ? { scratchFrom } : {}),
      });
    }
    return { folders: prepared, hasSource: true, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Commit skills prepared by `prepareSkills`, replacing the app's previous skills. */
export function commitPreparedSkills(
  rt: AppsRuntime,
  appId: string,
  prepared: PreparedSkills,
  srcDir?: string,
): Skill[] {
  if (!prepared.hasSource) return [];
  if (!prepared.folders.length) {
    removeSkills(rt, appId);
    return [];
  }
  const log = rt.deps.log.child({ pkg: 'apps', part: 'skills', app: appId });
  const root = skillsRoot(rt);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let replaced = false;
  try {
    removeSkills(rt, appId);
    replaced = true;
    const out: Skill[] = [];
    const taken = rt.db.prepare<{ app_id: string | null }>('SELECT app_id FROM skills WHERE name = ?');
    for (const [i, p] of prepared.folders.entries()) {
      const from = p.scratchFrom ?? (srcDir ? resolveInside(srcDir, p.rel) : null);
      if (!from || lstatSync(from).isSymbolicLink() || !lstatSync(from).isDirectory()) {
        throw new ManifestError(`skills[${i}]: ${p.rel} is not a folder inside the app`);
      }
      // Another app's (or the user's) skill keeps its name; this one gets the app's prefix.
      let name = p.name;
      if (taken.get(name) || existsSync(join(root, name))) name = `${appSlug(appId)}-${p.name}`;
      if (taken.get(name) || existsSync(join(root, name))) {
        throw new ManifestError(`a skill called ${p.name} already exists`);
      }
      const dest = join(root, name);
      copySkillFolder(from, dest);
      const skill: Skill = {
        id: newId(),
        name,
        description: p.description,
        path: join(dest, 'SKILL.md'),
        app_id: appId,
      };
      rt.db
        .prepare('INSERT INTO skills(id, name, description, path, app_id) VALUES (?, ?, ?, ?, ?)')
        .run(skill.id, skill.name, skill.description, skill.path, skill.app_id);
      out.push(skill);
    }
    if (out.length) log.info('app skills installed', { skills: out.map((s) => s.name) });
    return out;
  } catch (err) {
    // Half-copied skills are removed; a source that failed validation leaves the old ones alone.
    if (replaced) removeSkills(rt, appId);
    throw err;
  }
}

/**
 * Install the manifest's skills for an app, replacing the ones it had. Folders come from the app's
 * source directory or, for image-only apps, are copied out of the image.
 */
export async function installSkills(
  rt: AppsRuntime,
  appId: string,
  manifest: AppManifestParsed,
  src: { dir?: string; image?: string },
): Promise<Skill[]> {
  const prepared = await prepareSkills(rt, appId, manifest, src);
  try {
    return commitPreparedSkills(rt, appId, prepared, src.dir);
  } finally {
    prepared.cleanup();
  }
}
