import { MapView } from '@opentruffle/shared';
import { z } from 'zod';

/**
 * `/map` search params: `view=now` (All time is the default) and `c=<cluster id>`, the
 * breadcrumb focus. Pushing `c` when a label is clicked makes Back walk up the breadcrumb.
 */
export const mapSearch = z.object({
  view: MapView.optional().catch(undefined),
  c: z.string().min(1).max(200).optional().catch(undefined),
});
export type MapSearch = z.infer<typeof mapSearch>;

/** Canonical search params: defaults are left out of the URL. */
export function mapSearchFor(view: MapView, focus: string | null): MapSearch {
  return { ...(view === 'now' ? { view } : {}), ...(focus ? { c: focus } : {}) };
}
