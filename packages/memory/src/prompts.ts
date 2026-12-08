import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** This package's prompts directory (works from both src/ and dist/). */
export const MEMORY_PROMPTS_DIR = fileURLToPath(new URL('../prompts/', import.meta.url));

export const PROMPT_NAMES = [
  'reflector',
  'sweeper',
  'weekly-review',
  'entity-summary',
  'workflow-proposal',
  'caption',
  'caption_video',
] as const;
export type PromptName = (typeof PROMPT_NAMES)[number];

export type Prompts = Record<PromptName, string>;

/** Load every prompt (`prompts/<name>.md`); `overrides` replace individual prompts (tests, tuning). */
export function loadPrompts(overrides: Partial<Prompts> = {}, dir: string = MEMORY_PROMPTS_DIR): Prompts {
  const out = {} as Prompts;
  for (const name of PROMPT_NAMES) {
    const override = overrides[name];
    if (override !== undefined) {
      out[name] = override;
      continue;
    }
    const file = `${dir}${name}.md`;
    if (!existsSync(file)) throw new Error(`memory prompt missing: ${file}`);
    out[name] = readFileSync(file, 'utf8').trim();
  }
  return out;
}

/** Replace `{{key}}` placeholders; unknown keys are left as-is. */
export function renderPrompt(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
