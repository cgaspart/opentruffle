/**
 * Labels (§4.11): for new or changed clusters only, the core model (slot 3) receives 12
 * representative titles and the parent label and returns a label of at most 4 words. When the
 * model is unavailable a keyword label is used instead and marked `fallback`, so the next rebuild
 * retries it.
 */
import { type ChatEngine, ClusterLabelOutput, type Logger } from '@opentruffle/shared';
import { z } from 'zod';
import { errorMessage } from './context.js';

export const CLUSTER_LABEL_SYSTEM = [
  'You name clusters on a personal knowledge map.',
  'You get representative item titles from one cluster and, when the cluster is a sub-cluster, the label of its parent cluster.',
  'Reply with a short, specific label of at most 4 words that says what the items have in common (a project, a topic, a person, a place or an activity).',
  'Do not repeat the parent label, and do not use generic words like "Items", "Misc", "Various" or "Cluster".',
  'Use title case. No quotes, no trailing punctuation, no emoji.',
  'Return JSON: {"label": "..."}',
].join('\n');

const LABEL_SCHEMA = z.toJSONSchema(ClusterLabelOutput) as Record<string, unknown>;

const MAX_WORDS = 4;
const MAX_CHARS = 60;

/** Trim a model label to the contract: at most 4 words and 60 characters, no wrapping quotes. */
export function sanitizeLabel(raw: string): string {
  let s = raw
    .replace(/[\r\n]+/g, ' ')
    .replace(/^\s*(?:label\s*:\s*)/i, '')
    .replace(/^["'“”‘’`*_\s]+|["'“”‘’`*_\s.,;:!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const words = s.split(' ').filter(Boolean);
  if (words.length > MAX_WORDS) s = words.slice(0, MAX_WORDS).join(' ');
  if (s.length > MAX_CHARS)
    s =
      s
        .slice(0, MAX_CHARS)
        .replace(/\s+\S*$/, '')
        .trim() || s.slice(0, MAX_CHARS);
  return s.replace(/[\s.,;:!?-]+$/, '');
}

const STOPWORDS = new Set(
  (
    'a an and are as at be but by for from has have i in is it its me my of on or our re fw fwd ' +
    'that the their this to was we were what when where which who will with you your about after ' +
    'before into over under up down out new notes note meeting call chat thread email message ' +
    'image attachment document untitled conversation draft hi hello thanks thank please'
  ).split(' '),
);

const titleCase = (w: string) => w.charAt(0).toUpperCase() + w.slice(1);

/** Keyword label from titles: the most common non-stopwords (document frequency, then first seen). */
export function fallbackLabel(titles: readonly string[], parentLabel?: string | null): string {
  const parentWords = new Set((parentLabel ?? '').toLowerCase().split(/\W+/).filter(Boolean));
  const df = new Map<string, { n: number; first: number }>();
  let order = 0;
  for (const t of titles) {
    const seen = new Set<string>();
    for (const w of t.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (w.length < 3 || STOPWORDS.has(w) || /^\d+$/.test(w) || seen.has(w)) continue;
      seen.add(w);
      const cur = df.get(w);
      if (cur) cur.n++;
      else df.set(w, { n: 1, first: order++ });
    }
  }
  const ranked = [...df.entries()]
    .filter(([w]) => !parentWords.has(w))
    .sort((a, b) => b[1].n - a[1].n || a[1].first - b[1].first)
    .map(([w]) => w);
  const top = ranked.slice(0, 2);
  if (top.length === 0) return parentLabel ? `${parentLabel} (more)`.slice(0, MAX_CHARS) : 'Miscellany';
  return sanitizeLabel(top.map(titleCase).join(' '));
}

export interface LabelRequest {
  titles: readonly string[];
  parentLabel: string | null;
}

export interface LabelResult {
  label: string;
  source: 'llm' | 'fallback';
}

export interface Labeller {
  label(req: LabelRequest, signal?: AbortSignal): Promise<LabelResult>;
}

/** Labels through the core model on slot 3 (json_schema output, reasoning off). */
export function createLabeller(chat: ChatEngine, log: Logger, system: string = CLUSTER_LABEL_SYSTEM): Labeller {
  return {
    async label(req, signal) {
      const titles = [...new Set(req.titles.map((t) => t.trim()).filter(Boolean))];
      const fallback = (): LabelResult => ({ label: fallbackLabel(titles, req.parentLabel), source: 'fallback' });
      if (titles.length === 0) return fallback();
      const user = [
        req.parentLabel ? `Parent cluster: ${req.parentLabel}` : 'Top-level cluster.',
        '',
        'Representative titles:',
        ...titles.map((t) => `- ${t}`),
      ].join('\n');
      try {
        const res = await chat.complete(
          {
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
            response_format: {
              type: 'json_schema',
              json_schema: { name: 'cluster_label', schema: LABEL_SCHEMA, strict: true },
            },
            reasoning: { effort: 'off' },
            temperature: 0.2,
            max_tokens: 32,
          },
          { slot: 3, ...(signal ? { signal } : {}) },
        );
        const label = sanitizeLabel(parseLabel(res.json, res.text));
        if (!label) return fallback();
        return { label, source: 'llm' };
      } catch (err) {
        if (signal?.aborted) throw err;
        log.warn('map: cluster label generation failed; using a keyword label', { err: errorMessage(err) });
        return fallback();
      }
    },
  };
}

function parseLabel(json: unknown, text: string | null | undefined): string {
  const parsed = ClusterLabelOutput.safeParse(json);
  if (parsed.success) return parsed.data.label;
  const t = (text ?? '').trim();
  if (t.startsWith('{')) {
    try {
      const p = ClusterLabelOutput.safeParse(JSON.parse(t));
      if (p.success) return p.data.label;
      const loose = JSON.parse(t) as { label?: unknown };
      if (typeof loose.label === 'string') return loose.label;
    } catch {
      // fall through to the raw text
    }
  }
  return t;
}
