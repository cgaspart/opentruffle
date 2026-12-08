import type { Card, Urgency } from '@opentruffle/shared';
import { HOUR } from '../util.js';

/**
 * Home curation score (§4.8 `cards/score.ts`):
 *
 *   score = priority·0.5 + urgency_decay + engagement_bonus(app, kind) + insight_match − staleness
 *
 * - urgency_decay: the urgency of the card's source items (triage) as points that halve every
 *   URGENCY_HALF_LIFE hours after the card was created, so urgent cards rise, then settle.
 * - engagement_bonus: how often the user engaged with vs dismissed cards of the same app and
 *   kind (Laplace-smoothed, so no history means no bonus), within ±ENGAGEMENT_MAX.
 * - insight_match: lexical overlap of the card with the user's global insights; insights phrased
 *   as dislikes ("not interested in…", "ignores…") count against the card. Within ±INSIGHT_MAX.
 * - staleness: grows with time since the card was last updated, capped at STALENESS_MAX.
 */

export const MAX_ACTIVE_CARDS = 12;
export const URGENCY_POINTS: Record<Urgency, number> = { urgent: 30, high: 20, normal: 8, low: 0 };
export const URGENCY_HALF_LIFE_H = 6;
export const ENGAGEMENT_MAX = 15;
export const INSIGHT_MAX = 10;
export const STALENESS_PER_HOUR = 0.5;
export const STALENESS_MAX = 30;

export interface EngagementStats {
  shown: number;
  engaged: number;
  dismissed: number;
}

export interface ScoreInputs {
  card: Pick<Card, 'kind' | 'title' | 'body' | 'priority' | 'created_at' | 'updated_at' | 'data'>;
  now: number;
  urgency: Urgency | null;
  stats: EngagementStats | undefined;
  insights: readonly string[];
}

export interface ScoreBreakdown {
  priority: number;
  urgency: number;
  engagement: number;
  insight: number;
  staleness: number;
  score: number;
}

export function urgencyDecay(urgency: Urgency | null, createdAt: number, now: number): number {
  if (!urgency) return 0;
  const ageH = Math.max(0, now - createdAt) / HOUR;
  return URGENCY_POINTS[urgency] * 0.5 ** (ageH / URGENCY_HALF_LIFE_H);
}

export function engagementBonus(stats: EngagementStats | undefined): number {
  if (!stats || stats.shown <= 0) return 0;
  const engageRate = (stats.engaged + 1) / (stats.shown + 2);
  const dismissRate = (stats.dismissed + 1) / (stats.shown + 2);
  const v = 2 * ENGAGEMENT_MAX * (engageRate - dismissRate);
  return Math.max(-ENGAGEMENT_MAX, Math.min(ENGAGEMENT_MAX, v));
}

const STOPWORDS = new Set(
  'the a an and or but of to in on at for with from by about into over after before this that these those is are was were be been being has have had do does did not no never user users their they them you your his her its our will would should could can may might very more most less much many some any all each every just only also than then when what which who whom whose why how prefers likes like wants'.split(
    ' ',
  ),
);

const NEGATIVE_RE =
  /\b(not interested|isn't interested|is not interested|doesn't care|does not care|dislikes?|hates?|ignores?|avoids?|never wants?|no longer|don't show|do not show|stop showing|not relevant)\b/i;

export function contentWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 3 || STOPWORDS.has(w)) continue;
    // Light stemming so "flights" matches "flight".
    out.add(w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w);
  }
  return out;
}

export function insightMatch(cardText: string, insights: readonly string[]): number {
  const cardWords = contentWords(cardText);
  if (cardWords.size === 0 || insights.length === 0) return 0;
  let best = 0;
  for (const insight of insights) {
    const iw = contentWords(insight);
    if (iw.size === 0) continue;
    let hit = 0;
    for (const w of iw) if (cardWords.has(w)) hit++;
    if (hit === 0) continue;
    // Overlap relative to the insight's topic words: two shared topic words is a strong match.
    const strength = Math.min(1, hit / Math.min(2, iw.size));
    const signed = NEGATIVE_RE.test(insight) ? -strength : strength;
    if (Math.abs(signed) > Math.abs(best)) best = signed;
  }
  return best * INSIGHT_MAX;
}

export function staleness(updatedAt: number, now: number): number {
  return Math.min(STALENESS_MAX, (Math.max(0, now - updatedAt) / HOUR) * STALENESS_PER_HOUR);
}

/** Text a card is matched on (title, body and string fields of its data). */
export function cardText(card: Pick<Card, 'title' | 'body' | 'data'>): string {
  const parts = [card.title, card.body ?? ''];
  const walk = (v: unknown, depth: number) => {
    if (depth > 3) return;
    if (typeof v === 'string') parts.push(v.length > 300 ? v.slice(0, 300) : v);
    else if (Array.isArray(v)) for (const x of v.slice(0, 20)) walk(x, depth + 1);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(card.data, 0);
  return parts.join(' ');
}

export function scoreCard(i: ScoreInputs): ScoreBreakdown {
  const priority = i.card.priority * 0.5;
  const urgency = urgencyDecay(i.urgency, i.card.created_at, i.now);
  const engagement = engagementBonus(i.stats);
  const insight = insightMatch(cardText(i.card), i.insights);
  const stale = staleness(i.card.updated_at, i.now);
  const score = priority + urgency + engagement + insight - stale;
  return {
    priority,
    urgency,
    engagement,
    insight,
    staleness: stale,
    score: Math.round(score * 100) / 100,
  };
}
