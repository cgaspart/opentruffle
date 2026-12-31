import { type AgentApi, type Card, type CardStore, routes, THREAD_IDS } from '@opentruffle/shared';
import { Hono } from 'hono';
import type { AuthEnv } from './auth/index.js';
import { readJson } from './http-util.js';

export interface ShortcutsDeps {
  agent: Pick<AgentApi, 'send' | 'waitRun'>;
  cards: () => CardStore | undefined;
  /** How long `ask` waits (default 60 s, §3.4). */
  waitMs?: number;
}

const R = routes;

/** Plain text for Siri: Markdown markers and links reduced to their text. */
export function plainText(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```\w*\n?/g, ''))
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|\s)[*_](\S[^*_]*)[*_]/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The top cards as one short paragraph per card. */
export function cardsSummary(cards: Card[], n = 3): string {
  const top = cards.slice(0, n);
  if (top.length === 0) return 'Nothing new on Home.';
  return top.map((c) => (c.body ? `${c.title}: ${plainText(c.body)}` : c.title)).join('\n');
}

/** iOS Shortcuts recipes (§3.4, scope `shortcuts`). */
export function shortcutsRoutes(d: ShortcutsDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();
  const waitMs = d.waitMs ?? 60_000;

  app.post(R['POST /shortcuts/ask'].path, async (c) => {
    const body = await readJson(c, R['POST /shortcuts/ask'].body);
    const p = c.get('principal');
    const actorId = p.kind === 'api_key' ? `shortcuts:${p.keyId}` : 'shortcuts';
    const { runId } = await d.agent.send(
      THREAD_IDS.main,
      { text: body.text },
      { origin: { kind: 'shortcuts', actor_id: actorId } },
    );
    try {
      const out = await d.agent.waitRun(runId, { timeoutMs: waitMs, signal: c.req.raw.signal });
      if (out.run.status === 'interaction_required') {
        return c.json({ text: `${plainText(out.finalText ?? '')}\n\nOpen the app to approve.`.trim() });
      }
      if (out.finalText) return c.json({ text: plainText(out.finalText) });
      return c.json({ text: out.run.status === 'ok' ? 'Done.' : `That did not work (${out.run.status}).` });
    } catch {
      return c.json({ text: 'Still working on it. I will post the answer in the app.' });
    }
  });

  app.get(R['GET /shortcuts/summary'].path, (c) => c.json({ text: cardsSummary(d.cards()?.active() ?? []) }));

  return app;
}
