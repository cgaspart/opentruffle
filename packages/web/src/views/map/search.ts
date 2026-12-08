import { MapView } from '@opentruffle/shared';
import { z } from 'zod';

/**
 * `/map` search params: `view=now` (All time is the default) and `c=<cluster id>`, the
 * breadcrumb focus. Pushing `c` when a label is clicked makes Back walk up the breadcrumb.
 *
 * Links into the Map can also carry one-shot intents, applied once on arrival and then dropped
 * from the URL: `q=<text>` opens the search panel with that text (its matches light up),
 * `project=<name>` opens "Start a project" for that name (with `q` as what to gather; the
 * project confirmation card's "Review on Map"), and `item=<map item id>` opens that item's peek
 * (a mood board card's "Show on Map").
 */
/** Free text from a link; the router's search parser turns `q=2024` into a number, so take it back. */
const linkText = (max: number) =>
  z
    .preprocess(
      (v) => (typeof v === 'number' || typeof v === 'boolean' ? String(v) : v),
      z.string().trim().min(1).max(max),
    )
    .optional()
    .catch(undefined);

export const mapSearch = z.object({
  view: MapView.optional().catch(undefined),
  c: z.string().min(1).max(200).optional().catch(undefined),
  q: linkText(500),
  project: linkText(200),
  item: z.string().min(1).max(200).optional().catch(undefined),
});
export type MapSearch = z.infer<typeof mapSearch>;

/** Canonical search params: defaults are left out of the URL. */
export function mapSearchFor(view: MapView, focus: string | null): MapSearch {
  return { ...(view === 'now' ? { view } : {}), ...(focus ? { c: focus } : {}) };
}

/** The one-shot intent a link carries (null when there is none). */
export type MapIntent =
  | { kind: 'project'; name: string; query: string }
  | { kind: 'search'; query: string }
  | { kind: 'item'; id: string };

export function mapIntent(s: MapSearch): MapIntent | null {
  if (s.project) return { kind: 'project', name: s.project, query: s.q ?? s.project };
  if (s.item) return { kind: 'item', id: s.item };
  if (s.q) return { kind: 'search', query: s.q };
  return null;
}
