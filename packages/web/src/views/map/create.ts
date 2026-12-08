import type { MapItem, MapProjectRequest, Moodboard, MoodboardCreate } from '@opentruffle/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { ApiRequestError, api } from '../../lib/api';
import { homeKeys } from '../home/data';
import { mapKeys } from './data';

/**
 * M8 from the Map: start a project (`POST /map/projects`, then the confirmation card's File action
 * `POST /home/cards/:id/action`) and mood boards (`/map/moodboards`).
 */

export type { Moodboard } from '@opentruffle/shared';
export type MoodboardRequest = MoodboardCreate;

export const moodboardKeys = {
  one: (id: string) => ['map', 'moodboard', id] as const,
};

/** One mood board (its images for the collage). Null id: nothing to load. */
export function useMoodboard(id: string | null) {
  return useQuery({
    queryKey: moodboardKeys.one(id ?? ''),
    queryFn: ({ signal }) =>
      api.call('GET /map/moodboards/:id', { params: { id: id! }, signal }).then((r) => r.moodboard),
    enabled: id !== null,
    staleTime: 60_000,
    retry: (n, e) => !(e instanceof ApiRequestError && e.status === 404) && n < 2,
  });
}

export function useCreateMoodboard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: MoodboardRequest) => api.call('POST /map/moodboards', { body }),
    onSuccess: (r) => {
      qc.setQueryData(moodboardKeys.one(r.moodboard.id), r.moodboard);
      void qc.invalidateQueries({ queryKey: homeKeys.cards });
    },
  });
}

export function useDeleteMoodboard() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.call('DELETE /map/moodboards/:id', { params: { id } }),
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
    item_type: 'moodboard',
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
    mime: null,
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
