import type { MemoryKind, MemoryTrust, RunTrigger } from '@opentruffle/shared';
import { contentWords } from './util.js';

/** Rank used to combine sources: the least trusted source wins. */
const RANK: Record<MemoryTrust, number> = { external: 0, agent: 1, user: 2 };

/**
 * Trust of a statement derived from its sources (§4.6 anti-poisoning): any external source
 * (ingested mail/chat/web, app tool output) makes it `external`; otherwise a direct user turn
 * makes it `user`; agent synthesis alone is `agent`.
 */
export function combineTrust(sources: Iterable<MemoryTrust>, fallback: MemoryTrust = 'agent'): MemoryTrust {
  let any = false;
  let hasUser = false;
  for (const s of sources) {
    any = true;
    if (s === 'external') return 'external';
    if (s === 'user') hasUser = true;
  }
  if (!any) return fallback;
  return hasUser ? 'user' : 'agent';
}

export const minTrust = (a: MemoryTrust, b: MemoryTrust): MemoryTrust => (RANK[a] <= RANK[b] ? a : b);

/**
 * Tools whose output is the agent's own state (memory, history, thread and tool plumbing), not
 * ingested app/web data.
 */
export const INTERNAL_TOOLS = /^(memory_|profile_set|insight_|history_|tools_find|threads_list|context_message)/;

/** Context-node purposes that carry ingested items (as opposed to internal observations). */
const INGESTED_CONTEXT_PURPOSES = new Set([
  'card_seed',
  'onboarding',
  'recall',
  'bulletin_digest',
  'long_job',
  'briefing',
  'card',
]);

export interface TrustNode {
  role: string;
  kind: string;
  source_app: string | null;
  status?: string | undefined;
  content?: string | undefined;
  /** Parsed `nodes.data`. */
  data?: Record<string, unknown> | undefined;
}

/**
 * A context node that is an internal observation (card engagement statistics, thread hand-offs):
 * no source app, no ingested context item and no ingesting purpose.
 */
export function isInternalObservation(n: TrustNode): boolean {
  if (n.kind !== 'context_item' || n.source_app) return false;
  const d = n.data ?? {};
  if (typeof d.context_item_id === 'string' || typeof d.app_id === 'string') return false;
  return !(typeof d.purpose === 'string' && INGESTED_CONTEXT_PURPOSES.has(d.purpose));
}

/** Trust of a node's content by role/kind/provenance. */
export function nodeTrust(n: TrustNode): MemoryTrust {
  if (n.source_app) return 'external';
  if (n.role === 'user' && n.kind === 'message') return 'user';
  if (isInternalObservation(n)) return 'agent';
  // Tool output carries app/web data: never more trusted than its origin.
  if (n.role === 'tool' || n.kind === 'tool_result' || n.kind === 'context_item') return 'external';
  return 'agent';
}

/**
 * Trust of a node as a *causal signal* for an insight (as opposed to the provenance of its
 * content): structured approval rejections, permission-gate blocks, internal tool calls and
 * internal observations are the agent's own experience. External tool outputs — including error
 * bodies and free-text strings — remain `external` so untrusted payloads cannot forge insights.
 */
export function signalTrust(n: TrustNode): MemoryTrust {
  if (n.source_app) return 'external';
  if (n.role === 'user' && n.kind === 'message') return 'user';
  if (n.kind === 'tool_result' || n.role === 'tool') {
    const d = n.data ?? {};
    if (d.rejected === true || d.blocked === true) return 'agent';
    if (typeof d.name === 'string' && INTERNAL_TOOLS.test(d.name)) return 'agent';
    return 'external';
  }
  if (n.kind === 'context_item') return isInternalObservation(n) ? 'agent' : 'external';
  return 'agent';
}

/**
 * Trust of a memory written through a tool, by the run's trigger. Only runs the user started
 * in conversation (and Dream's own synthesis) write as `agent`: proactive, scheduled, card,
 * worker and API runs act on ingested context (mail, chat, web, feeds, third-party callers), so
 * their writes are `external` and cannot overwrite the user's own rows (§4.6 anti-poisoning).
 */
export function triggerTrust(trigger: RunTrigger): MemoryTrust {
  return trigger === 'user' || trigger === 'dream' ? 'agent' : 'external';
}

/**
 * Does the text of the cited user turns support `statement`? Two checks, both prefix-tolerant
 * ("prefer"/"prefers"): the distinctive tokens of the statement — names (capitalised words
 * after the first) and numbers — must mostly occur in the user's text, and at least a third of
 * its content words must. The user's own name, which the reflector substitutes for "I", is
 * ignored. A claim injected by external content and pinned on an unrelated user turn fails.
 */
export function supportedBy(statement: string, sources: string[], ignore: string[] = []): boolean {
  const key = (w: string) => w.slice(0, 5);
  const skip = new Set(['user', ...ignore.flatMap((x) => contentWords(x))]);
  const sourceContent = sources.flatMap((s) => contentWords(s));
  const exactHave = new Set(sourceContent);
  const have = new Set(sourceContent.map(key));
  const tokens = [...statement.normalize('NFKC').matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}]+)?/gu)].map((m) => m[0]);
  if (tokens.length === 0) return false;
  const standalone =
    tokens.length === 1 || (tokens.length <= 2 && tokens.every((t) => /^\p{Lu}/u.test(t) || /\d/.test(t)));
  const isDistinctive = (t: string, i: number): boolean => {
    if (/\d/.test(t)) return true;
    if (/^\p{Lu}{2,}$/u.test(t)) return true;
    if (/\p{Lu}/u.test(t.slice(1))) return true;
    if ((i > 0 || standalone) && /^\p{Lu}/u.test(t)) return true;
    return false;
  };
  const distinctive = tokens
    .filter((t, i) => isDistinctive(t, i))
    .map((t) => t.toLowerCase())
    .filter((t) => !skip.has(t));
  if (distinctive.length > 0) {
    const found = distinctive.filter((t) => have.has(key(t))).length;
    if (found / distinctive.length < 0.5) return false;
  }
  const distinctiveSet = new Set(distinctive);
  const want = contentWords(statement).filter((w) => (w.length > 2 || distinctiveSet.has(w)) && !skip.has(w));
  if (want.length === 0) {
    if (distinctive.length > 0) return true;
    const short = contentWords(statement).filter((w) => !skip.has(w));
    return short.length > 0 && short.every((w) => exactHave.has(w));
  }
  const hit = want.filter((w) => have.has(key(w))).length;
  return hit / want.length >= 1 / 3;
}

export type TrustTarget =
  | { type: 'profile'; trust: MemoryTrust }
  | { type: 'memory'; trust: MemoryTrust; kind: MemoryKind }
  | { type: 'insight' };

/**
 * The anti-poisoning gate (§4.6): may an `actor`-trust source overwrite or retire `target`?
 * External sources may only touch external rows: never user-trust profile entries or memories,
 * never decisions recorded by the user or the agent, never insights. User and agent sources may
 * modify anything.
 */
export function canModify(actor: MemoryTrust, target: TrustTarget): boolean {
  if (actor !== 'external') return true;
  if (target.type === 'insight') return false;
  return target.trust === 'external';
}
