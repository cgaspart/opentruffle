import type { MapItem, MapProjectRequest } from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { ApiRequestError, api, errorFrom } from '../../lib/api';
import { homeKeys } from '../home/data';
import { mapKeys } from './data';

/**
 * M8 from the Map: start a project (`POST /map/projects`, then the confirmation card's File action
 * `POST /home/cards/:id/action`) and mood boards. The mood board routes are the map module's own
 * (`/map/moodboards`), which the shared route table does not list yet, so their schemas mirror
 * `packages/map/src/moodboards.ts` here.
 */

export const Moodboard = z.object({
  id: z.string(),
  item_id: z.string(),
  title: z.string(),
  query: z.string().nullable(),
  attachment_ids: z.array(z.string()),
  layout: z.enum(['grid', 'collage']),
  project_entity_id: z.string().nullable(),
  card_id: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});
export type Moodboard = z.infer<typeof Moodboard>;

export interface MoodboardRequest {
  query?: string;
  title?: string;
  project?: string;
  attachment_ids?: string[];
  layout?: 'grid' | 'collage';
}

export const moodboardKeys = {
  one: (id: string) => ['map', 'moodboard', id] as const,
};

async function moodboardCall<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  schema: z.ZodType<T>,
  o: { body?: unknown; signal?: AbortSignal } = {},
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(api.url(path), {
      method,
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
    });
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new ApiRequestError(0, 'network', 'Could not reach your box. Check the connection and try again.');
  }
  if (!res.ok) throw await errorFrom(res);
  const r = schema.safeParse(await res.json());
  if (!r.success) throw new ApiRequestError(0, 'bad_response', `Unexpected response from ${method} ${path}`);
  return r.data;
}

const BoardResponse = z.object({ moodboard: Moodboard });

/** One mood board (its images for the collage). Null id: nothing to load. */
export function useMoodboard(id: string | null) {
  return useQuery({
    queryKey: moodboardKeys.one(id ?? ''),
    queryFn: ({ signal }) =>
      moodboardCall('GET', `/map/moodboards/${encodeURIComponent(id!)}`, BoardResponse, { signal }).then(
        (r) => r.moodboard,
      ),
    enabled: id !== null,
    staleTime: 60_000,
    retry: (n, e) => !(e instanceof ApiRequestError && e.status === 404) && n < 2,
  });
}

export function useCreateMoodboard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: MoodboardRequest) =>
      moodboardCall('POST', '/map/moodboards', BoardResponse.extend({ created: z.boolean() }), { body }),
    onSuccess: (r) => {
      qc.setQueryData(moodboardKeys.one(r.moodboard.id), r.moodboard);
      void qc.invalidateQueries({ queryKey: homeKeys.cards });
    },
  });
}

export function useDeleteMoodboard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      moodboardCall('DELETE', `/map/moodboards/${encodeURIComponent(id)}`, z.object({ ok: z.boolean() })),
    onSuccess: (_r, id) => {
      qc.removeQueries({ queryKey: moodboardKeys.one(id) });
      void qc.invalidateQueries({ queryKey: mapKeys.root });
      void qc.invalidateQueries({ queryKey: homeKeys.cards });
    },
  });
}

export interface ProjectProposal {
  name: string;
  query: string;
  entityId: string;
  cardId: string | null;
  candidateIds: string[];
  /** Filed straight away (nothing matched, or no confirmation card on this box). */
  filed: number;
}

/** `POST /map/projects`: gather candidates; a confirmation card holds the File action. */
export function useStartProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: MapProjectRequest): Promise<ProjectProposal> => {
      const r = await api.call('POST /map/projects', { body });
      return {
        name: body.name.trim(),
        query: body.query.trim(),
        entityId: r.entity_id,
        cardId: r.card_id,
        candidateIds: r.candidate_item_ids,
        filed: r.filed,
      };
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: homeKeys.cards });
    },
  });
}

/** Result data of `project_create` when it files (the card action's tool result). */
const FiledData = z.object({ filed: z.number(), entity_id: z.string() });

/** Run the confirmation card's File action: files exactly the proposed items. */
export function useFileProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (cardId: string): Promise<{ filed: number | null; approval: boolean }> => {
      const r = await api.call('POST /home/cards/:id/action', { params: { id: cardId }, body: { action_id: 'file' } });
      if (r.status === 'error') throw new ApiRequestError(0, 'action_failed', r.error ?? 'Filing failed.');
      if (r.status === 'approval_required') return { filed: null, approval: true };
      // A tool action answers with the tool's `data` (or its text when it has none).
      const parsed = FiledData.safeParse(r.result);
      return { filed: parsed.success ? parsed.data.filed : null, approval: false };
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: homeKeys.cards });
      void qc.invalidateQueries({ queryKey: mapKeys.root });
    },
  });
}

/**
 * A mood board as a map item, for its peek before the next redraw places it on the map (the
 * map's own item, once there, has the same id, title and cover image).
 */
export function moodboardAsItem(board: Moodboard): MapItem {
  const n = board.attachment_ids.length;
  return {
    id: board.item_id,
    item_type: 'image',
    item_id: board.id,
    title: board.title,
    preview: `Mood board · ${n} image${n === 1 ? '' : 's'}${board.query ? ` · ${board.query}` : ''}`,
    thumb_id: board.attachment_ids[0] ?? null,
    occurred_at: board.updated_at,
    x: null,
    y: null,
    z: null,
    cluster_path: null,
    epoch: 0,
  };
}

/** The board id inside a mood board's map item id (`mb:<board id>`), else null. */
export function moodboardIdOf(itemId: string | null | undefined): string | null {
  return itemId?.startsWith('mb:') ? itemId.slice(3) || null : null;
}

/** Candidates to show while a project is proposed (also highlighted on the canvas). */
export function candidateTitles(items: readonly MapItem[], max = 6): { shown: MapItem[]; more: number } {
  return { shown: items.slice(0, max), more: Math.max(0, items.length - max) };
}
