import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SqlDb } from '@opentruffle/shared';

// ---------------------------------------------------------------------------
// Skills (§1.5 A15, §4.10): SKILL.md folders the agent reads with `skill_read`. They come from
// three places, first match wins:
//   1. the `skills` table (skills installed with apps, at any path)
//   2. `<data_dir>/skills/<name>/SKILL.md` (user and installed skills, §2.3)
//   3. bundled skill folders shipped with opentruffle (`skills/sites/*`: site skills for the browser)
// ---------------------------------------------------------------------------

/**
 * Where the bundled site skills can be, first existing wins:
 *   - `dist/skills/sites` next to the compiled module: the build copies the repository's
 *     `skills/sites` there, so it ships with the package (`files: ["dist"]`) and survives
 *     `pnpm deploy --prod` into `node_modules/@opentruffle/sandbox`.
 *   - `<repo>/skills/sites` when running from the source checkout (src/ or an unbuilt dist/).
 */
export const BUNDLED_SKILLS_CANDIDATES: readonly string[] = [
  fileURLToPath(new URL('./skills/sites/', import.meta.url)),
  fileURLToPath(new URL('../../../skills/sites/', import.meta.url)),
];

/** Bundled site skills (`skills/sites`): shipped inside the package, or the checkout's copy. */
export const BUNDLED_SKILLS_DIR = BUNDLED_SKILLS_CANDIDATES.find((d) => existsSync(d)) ?? BUNDLED_SKILLS_CANDIDATES[0]!;

export const SKILL_LIMITS = {
  maxChars: 40_000,
  maxListed: 100,
  maxFiles: 50,
} as const;

export interface SkillInfo {
  name: string;
  description: string;
  /** Absolute path of SKILL.md. */
  path: string;
  source: 'installed' | 'data' | 'bundled';
  app_id: string | null;
}

/** `name` / `description` from a SKILL.md YAML front matter (simple `key: value` lines and block scalars). */
export function parseSkillFrontMatter(text: string): { name?: string; description: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const meta: Record<string, string> = {};
  let body = text;
  if (m) {
    body = text.slice(m[0].length);
    const lines = m[1]!.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]!);
      if (!kv) continue;
      const key = kv[1]!;
      let value = kv[2]!.trim();
      if (value === '>' || value === '|' || value === '>-' || value === '|-') {
        const block: string[] = [];
        while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
        value = block.join(value.startsWith('>') ? ' ' : '\n').trim();
      } else if (/^".*"$/.test(value)) {
        try {
          value = JSON.parse(value) as string;
        } catch {
          value = value.slice(1, -1);
        }
      } else if (/^'.*'$/.test(value)) {
        value = value.slice(1, -1).replace(/''/g, "'");
      }
      meta[key] = value;
    }
  }
  let description = meta.description ?? '';
  if (!description) {
    description =
      body
        .split(/\r?\n\s*\r?\n/)
        .map((p) => p.trim())
        .find((p) => p && !p.startsWith('#'))
        ?.replace(/\s+/g, ' ')
        .slice(0, 300) ?? '';
  }
  return { ...(meta.name ? { name: meta.name } : {}), description, body };
}

export interface SkillLibrary {
  list(): SkillInfo[];
  find(name: string): SkillInfo | undefined;
  /** Read SKILL.md, or another file inside the skill folder (`<skill>/<relative path>`). */
  read(ref: string): { skill: SkillInfo; file: string; text: string; truncated: boolean; files: string[] } | null;
}

const normalise = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/^sites\//, '')
    .replace(/\/skill\.md$/, '')
    .replace(/\.md$/, '');

function isFile(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

function readBoundedUtf8(file: string, maxBytes: number): { text: string; bytesTruncated: boolean } {
  const st = statSync(file);
  const toRead = Math.min(st.size, maxBytes);
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(toRead);
    let off = 0;
    while (off < toRead) {
      const n = readSync(fd, buf, off, toRead - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { text: buf.subarray(0, off).toString('utf8'), bytesTruncated: st.size > maxBytes };
  } finally {
    closeSync(fd);
  }
}

function folderSkills(root: string, source: SkillInfo['source']): SkillInfo[] {
  if (!existsSync(root)) return [];
  const out: SkillInfo[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const md = join(root, entry.name, 'SKILL.md');
    if (!isFile(md)) continue;
    let meta: ReturnType<typeof parseSkillFrontMatter>;
    try {
      meta = parseSkillFrontMatter(readBoundedUtf8(md, SKILL_LIMITS.maxChars * 4).text);
    } catch {
      continue;
    }
    out.push({ name: entry.name.toLowerCase(), description: meta.description, path: md, source, app_id: null });
  }
  return out;
}

/** Files of a skill folder, relative, without following symlinks. */
function skillFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (out.length >= SKILL_LIMITS.maxFiles) return;
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

export function createSkillLibrary(o: { db?: SqlDb; dataSkillsDir?: string; bundledDirs?: string[] }): SkillLibrary {
  const list = (): SkillInfo[] => {
    const seen = new Map<string, SkillInfo>();
    const add = (s: SkillInfo) => {
      if (!seen.has(s.name)) seen.set(s.name, s);
    };
    if (o.db) {
      try {
        const rows = o.db
          .prepare<{ name: string; description: string; path: string; app_id: string | null }>(
            'SELECT name, description, path, app_id FROM skills ORDER BY name',
          )
          .all();
        for (const r of rows) {
          if (isFile(r.path)) {
            add({
              name: r.name.toLowerCase(),
              description: r.description,
              path: r.path,
              source: 'installed',
              app_id: r.app_id,
            });
          }
        }
      } catch {
        // no skills table (tests without the core schema)
      }
    }
    if (o.dataSkillsDir) for (const s of folderSkills(o.dataSkillsDir, 'data')) add(s);
    for (const d of o.bundledDirs ?? []) for (const s of folderSkills(d, 'bundled')) add(s);
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  };
  const find = (name: string) => {
    const n = normalise(name);
    return n ? list().find((s) => s.name === n) : undefined;
  };
  return {
    list,
    find,
    read(ref) {
      const raw = ref.trim().replace(/^sites\//i, '');
      const slash = raw.indexOf('/');
      const skillName = slash > 0 && !/\/skill\.md$/i.test(raw) ? raw.slice(0, slash) : raw;
      const skill = find(skillName);
      if (!skill) return null;
      const dir = dirname(skill.path);
      let file = skill.path;
      const sub = slash > 0 && !/\/skill\.md$/i.test(raw) ? raw.slice(slash + 1) : '';
      if (sub) {
        const target = resolve(dir, sub);
        if (!target.startsWith(dir + sep) || !isFile(target)) return null;
        // No escaping the folder through symlinked parents either.
        if (!realpathSync(target).startsWith(realpathSync(dir) + sep)) return null;
        file = target;
      }
      const { text: rawText, bytesTruncated } = readBoundedUtf8(file, SKILL_LIMITS.maxChars * 4);
      const truncated = bytesTruncated || rawText.length > SKILL_LIMITS.maxChars;
      const text = truncated ? rawText.slice(0, SKILL_LIMITS.maxChars) : rawText;
      return {
        skill,
        file: relative(dir, file).split(sep).join('/'),
        text,
        truncated,
        files: skillFiles(dir),
      };
    },
  };
}
