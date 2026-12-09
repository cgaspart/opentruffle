import { createHash } from 'node:crypto';
import {
  type AssistantChatMessage,
  type ChatMessage,
  estimateTokens as sharedEstimateTokens,
} from '@opentruffle/shared';

/** Rough token estimate, the one the agent's context budgets use (`estimateTokens` in @opentruffle/shared). */
export function estimateTokens(text: string | null | undefined): number {
  return text ? sharedEstimateTokens(text) : 0;
}

/** Everything the model emitted in an assistant turn, as one string (text, tool calls, optionally reasoning). */
export function completionText(m: AssistantChatMessage, o: { reasoning?: boolean } = {}): string {
  const parts: string[] = [];
  if (o.reasoning && m.reasoning_content) parts.push(m.reasoning_content);
  if (m.content) parts.push(m.content);
  for (const c of m.tool_calls ?? []) parts.push(`${c.function.name}(${c.function.arguments})`);
  return parts.join('\n');
}

/** Tokens the trainer scores for a completion (text, reasoning and tool calls; before the edge mask). */
export function completionTokens(m: AssistantChatMessage): number {
  return estimateTokens(completionText(m, { reasoning: true }));
}

/** Plain text of a chat message's content. */
export function messageText(m: ChatMessage): string {
  if (m.role === 'assistant') return completionText(m);
  if (typeof m.content === 'string') return m.content;
  return m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

export function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Deterministic 32-bit hash of a string (first 4 bytes of sha256). */
export function hash32(s: string): number {
  return createHash('sha256').update(s).digest().readUInt32BE(0);
}

/** Seeded PRNG (mulberry32): uniform floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic Fisher–Yates shuffle (returns a copy). */
export function shuffled<T>(items: readonly T[], rand: () => number): T[] {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i] as T;
    out[i] = out[j] as T;
    out[j] = tmp;
  }
  return out;
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Replace `{{key}}` placeholders; unknown keys are left as-is. */
export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
