/**
 * Map tools (§4.2): `map_query(q)` (read-only: highlights and the focus cluster, as text with item
 * ids), `project_create(name, query)` (M8: gathers items, asks for confirmation, files them) and
 * `moodboard_create(query?, title?, project?, attachment_ids?)` (M8: a mood board from saved images).
 */
import {
  BUILTIN_TOOL_ARGS,
  type Citation,
  type MapItem,
  type MapItemType,
  type Tool,
  type ToolProvider,
  type ToolResult,
} from '@opentruffle/shared';
import { z } from 'zod';
import { errorMessage, truncate } from './context.js';
import type { Moodboards } from './moodboards.js';
import type { Projects } from './projects.js';
import { describeItem, type QueryEngine } from './query.js';
import type { Repo } from './repo.js';

export interface MapToolDeps {
  query: QueryEngine;
  projects: Projects;
  repo: Repo;
  moodboards: Moodboards;
}

/**
 * `moodboard_create` arguments. The shared stable toolset (BUILTIN_TOOL_ARGS) has no mood board
 * tool, so the schema lives here.
 */
export const MoodboardCreateArgs = z
  .object({
    query: z
      .string()
      .max(500)
      .optional()
      .describe('What the board is about, in the user’s words (e.g. "autumn shoot, warm film tones").'),
    title: z.string().max(120).optional().describe('Board title; defaults to "<subject> mood board".'),
    project: z
      .string()
      .max(200)
      .optional()
      .describe('A project name or entity id: its filed images join the board, which becomes its board.'),
    attachment_ids: z
      .array(z.string().regex(/^[a-f0-9]{64}$/))
      .max(48)
      .optional()
      .describe('Exact saved images (attachment ids) to put on the board.'),
    layout: z.enum(['grid', 'collage']).optional(),
  })
  .refine((a) => !!a.query?.trim() || !!a.project?.trim() || (a.attachment_ids?.length ?? 0) > 0, {
    message: 'give a query, a project or attachment_ids',
  });

const schema = (s: z.ZodType) => z.toJSONSchema(s, { io: 'input' }) as Record<string, unknown>;

/** `project_create` also accepts the confirmed `item_ids` (the confirmation card's action). */
export const ProjectCreateArgs = BUILTIN_TOOL_ARGS.project_create.extend({
  item_ids: z
    .array(z.string().min(1))
    .max(500)
    .optional()
    .describe('Map item ids to file (from a previous project_create proposal); omit to propose candidates.'),
  entity_id: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe('Project entity id reserved by the proposal (pass it back unchanged with item_ids).'),
});

function parse<S extends z.ZodType>(
  s: S,
  args: unknown,
): { ok: true; data: z.infer<S> } | { ok: false; res: ToolResult } {
  const r = s.safeParse(args);
  if (r.success) return { ok: true, data: r.data };
  return { ok: false, res: { content: `invalid arguments: ${z.prettifyError(r.error)}`, isError: true } };
}

/** Chunk owner type for citations of an item. */
const OWNER_TYPE: Partial<Record<MapItemType, string>> = {
  document: 'attachment',
  attachment: 'attachment',
  image: 'attachment',
  memory: 'memory',
  person: 'entity',
  project: 'entity',
  entity: 'entity',
  calendar_event: 'context_item',
  context_thread: 'context_item',
  conversation: 'node',
};

function citation(item: MapItem, repo: Repo): Citation {
  const owners = repo.ownersOf(item.id);
  const owner = owners[0];
  const ownerType = owner?.type === 'caption' || owner?.type === 'document' ? 'attachment' : owner?.type;
  return {
    owner_type: ownerType ?? OWNER_TYPE[item.item_type] ?? item.item_type,
    owner_id: owner?.id ?? item.item_id,
    title: item.title,
    ...(item.preview ? { quote: truncate(item.preview, 200) } : {}),
    ...(item.occurred_at ? { occurred_at: item.occurred_at } : {}),
    ...(item.item_type === 'conversation' && /^\d+$/.test(item.item_id) && item.id.startsWith('thr:')
      ? { thread_id: Number(item.item_id) }
      : {}),
  };
}

export function mapTools(d: MapToolDeps): Tool[] {
  const mapQuery: Tool = {
    name: 'map_query',
    description:
      "Ask the knowledge Map: finds the user's items (documents, images, conversations, email and chat threads, " +
      'memories, people, projects, calendar events) closest to a question and the cluster they sit in. Returns ' +
      'item ids, titles, dates and previews; use history_search for message-level detail.',
    inputSchema: schema(BUILTIN_TOOL_ARGS.map_query),
    annotations: { readOnlyHint: true },
    async execute(args, ctx) {
      const p = parse(BUILTIN_TOOL_ARGS.map_query, args);
      if (!p.ok) return p.res;
      const q = p.data.q.trim();
      if (!q) return { content: 'q must not be empty', isError: true };
      ctx.progress('Searching the Map');
      const h = await d.query.highlight(q, 'all', ctx.signal);
      if (ctx.signal.aborted) return { content: 'aborted', isError: true };
      const focus = h.focus_cluster_id ? d.repo.cluster(h.focus_cluster_id) : null;
      const data = {
        highlight_ids: h.highlights.map((x) => x.item.id),
        focus_cluster_id: h.focus_cluster_id,
        answer_run_id: null,
        focus_label: focus?.label ?? null,
        items: h.highlights.map((x) => ({ ...x.item, score: Math.round(x.score * 1000) / 1000 })),
      };
      if (h.highlights.length === 0) return { content: 'The Map has no items matching that.', data };
      const breadcrumb = focus ? d.repo.breadcrumb(focus.id).map((c) => c.label) : [];
      const lines = [
        breadcrumb.length ? `Focus cluster: ${breadcrumb.join(' › ')}` : 'No single cluster dominates.',
        ...h.highlights.map((x) => `- ${describeItem(x.item)}`),
      ];
      return {
        content: lines.join('\n'),
        data,
        citations: h.highlights.slice(0, 8).map((x) => citation(x.item, d.repo)),
      };
    },
  };

  const projectCreate: Tool = {
    name: 'project_create',
    description:
      'Start a project from one sentence: gathers the related Map items for a new (or existing) project entity. ' +
      'Without item_ids it proposes the candidates and puts a confirmation card on Home; call again with ' +
      'item_ids (and the proposed entity_id) after the user agrees to create the project and file exactly those items.',
    inputSchema: schema(ProjectCreateArgs),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(ProjectCreateArgs, args);
      if (!p.ok) return p.res;
      if (!p.data.name.trim() || !p.data.query.trim()) {
        return { content: 'name and query must not be empty', isError: true };
      }
      ctx.progress(p.data.item_ids ? `Filing items into ${p.data.name}` : `Gathering items for ${p.data.name}`);
      try {
        const r = await d.projects.create({
          name: p.data.name,
          query: p.data.query,
          ...(p.data.item_ids ? { item_ids: p.data.item_ids } : {}),
          ...(p.data.entity_id ? { entity_id: p.data.entity_id } : {}),
          ...(ctx.cardId ? { card_id: ctx.cardId } : {}),
        });
        const data = {
          entity_id: r.entity_id,
          candidate_item_ids: r.candidate_item_ids,
          card_id: r.card_id,
          filed: r.filed,
        };
        const name = p.data.name.trim();
        const head = r.pending
          ? `Proposed project "${name}" [entity:${r.entity_id}]; it is created once the items are filed.`
          : `${r.created ? 'Created' : 'Using'} project "${name}" [entity:${r.entity_id}].`;
        if (p.data.item_ids) {
          return { content: `${head} Filed ${r.filed} of ${p.data.item_ids.length} items into it.`, data };
        }
        if (r.candidates.length === 0) {
          return { content: `${head} No related items were found on the Map yet.`, data };
        }
        const list = r.candidates.slice(0, 20).map((c) => `- ${describeItem(c)}`);
        const tail = r.card_id
          ? `A confirmation card is on Home. If the user agrees here, call project_create again with these item_ids${r.pending ? ` and entity_id "${r.entity_id}"` : ''}.`
          : `Filed ${r.filed} items.`;
        return { content: [head, `Candidates (${r.candidates.length}):`, ...list, tail].join('\n'), data };
      } catch (err) {
        return { content: `project_create failed: ${errorMessage(err)}`, isError: true };
      }
    },
  };

  const moodboardCreate: Tool = {
    name: 'moodboard_create',
    description:
      "Build a mood board from the user's saved images (uploads, screenshots, pictures saved from apps): " +
      'gathers the images that fit a description (or a project, or exact attachment ids), saves the board ' +
      'on the Map and shows it as a card on Home. Asking again with the same title or project refreshes it.',
    inputSchema: schema(MoodboardCreateArgs),
    annotations: { readOnlyHint: false, destructiveHint: false },
    async execute(args, ctx) {
      const p = parse(MoodboardCreateArgs, args);
      if (!p.ok) return p.res;
      ctx.progress(p.data.project ? `Collecting images for ${p.data.project}` : 'Collecting saved images');
      try {
        const r = await d.moodboards.build({
          ...(p.data.query ? { query: p.data.query } : {}),
          ...(p.data.title ? { title: p.data.title } : {}),
          ...(p.data.project ? { project: p.data.project } : {}),
          ...(p.data.attachment_ids ? { attachment_ids: p.data.attachment_ids } : {}),
          ...(p.data.layout ? { layout: p.data.layout } : {}),
        });
        if (!r.ok) {
          return { content: r.message, data: { moodboard: null, reason: r.reason, attachment_ids: r.attachment_ids } };
        }
        const b = r.board;
        return {
          content:
            `${r.created ? 'Made' : 'Updated'} the mood board "${b.title}" [moodboard:${b.id}] with ` +
            `${b.attachment_ids.length} saved images${b.card_id ? '; it is on Home' : ''} and on the Map.`,
          data: { moodboard: b, card_id: b.card_id },
        };
      } catch (err) {
        return { content: `moodboard_create failed: ${errorMessage(err)}`, isError: true };
      }
    },
  };

  return [mapQuery, projectCreate, moodboardCreate];
}

export function mapToolProvider(d: MapToolDeps): ToolProvider {
  const list = mapTools(d);
  return { id: 'map', tools: () => list };
}
