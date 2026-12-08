import type { MemoryKind, MemoryTrust, RunTrigger } from '@opentruffle/shared';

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

/** Trust of a node by role/kind/provenance. */
export function nodeTrust(n: { role: string; kind: string; source_app: string | null }): MemoryTrust {
  if (n.source_app) return 'external';
  if (n.role === 'user' && n.kind === 'message') return 'user';
  // Tool output carries app/web data: never more trusted than its origin.
  if (n.role === 'tool' || n.kind === 'tool_result' || n.kind === 'context_item') return 'external';
  return 'agent';
}

/** Trust of a memory written through a tool, by the run's trigger. */
export function triggerTrust(trigger: RunTrigger): MemoryTrust {
  // Proactive runs act on ingested context items (mail, chat, web): their writes are external.
  return trigger === 'proactive' ? 'external' : 'agent';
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
