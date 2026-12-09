import { z } from 'zod';
import { Duration, Id, JsonObject, Sha256, ThreadId, Timestamp, Urgency } from './common.js';

// ---------------------------------------------------------------------------
// Home cards (§1.1 H3–H6, §3.3 cards, §4.8)
// ---------------------------------------------------------------------------

export const CardKind = z.enum([
  'text',
  'media',
  'player',
  'tracker',
  'table',
  'event',
  'tiles',
  'action',
  'approval',
  'link',
  'moodboard',
]);
export type CardKind = z.infer<typeof CardKind>;

export const CardState = z.enum(['active', 'dismissed', 'expired', 'done']);
export type CardState = z.infer<typeof CardState>;

const CardActionBase = {
  id: z.string().min(1),
  label: z.string().min(1),
  style: z.enum(['primary', 'secondary']).default('secondary'),
  /** Phosphor icon name. */
  icon: z.string().optional(),
};

/**
 * A card button (§4.8), discriminated on `type`:
 * - `tool`: `POST /home/cards/:id/action` runs `tool` through AgentApi.callTool (registry plus
 *   permission gate, trigger 'card'); `confirm` shows a confirmation first.
 * - `navigate`: handled by the PWA without a server call. `href` is an app-relative path such as
 *   `/convo?node=123` (approval node), `/api/browser/vnc?profile=x` (A5 sign-in), or
 *   `/settings/system#updates` (O6 "Update ready"), `/?meeting=start&…` (meeting prep "Join to
 *   take notes", built with `meetingStartHref` in system.ts), or an absolute https URL.
 */
/** Safe card href: app-relative path (`/...`, never `//` or `/\`) or `http(s)://` URL without control chars. */
export function isSafeCardHref(s: string): boolean {
  if (!s) return false;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (s.startsWith('/')) return !s.startsWith('//') && !s.startsWith('/\\');
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Safe external or same-origin URL for card media/links (`http(s)://` or relative `/api/...`, never `javascript:`/`data:`). */
export function isSafeCardUrl(s: string): boolean {
  return isSafeCardHref(s);
}

const SafeCardHref = z.string().min(1).max(4096).refine(isSafeCardHref, { message: 'unsafe card href' });
const SafeCardUrl = z.string().min(1).max(4096).refine(isSafeCardUrl, { message: 'unsafe card url' });

export const CardAction = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tool'),
    ...CardActionBase,
    /** Built-in name or qualified `<app>.<connection>.<tool>`; runs through the permission gate. */
    tool: z.string().min(1),
    args: JsonObject.default({}),
    confirm: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('navigate'),
    ...CardActionBase,
    href: SafeCardHref,
  }),
]);
export type CardAction = z.infer<typeof CardAction>;
export type CardActionInput = z.input<typeof CardAction>;

export const CardLive = z.object({
  tool: z.string(),
  args: JsonObject.default({}),
  every: Duration,
  until: Timestamp.optional(),
});
export type CardLive = z.infer<typeof CardLive>;

// --- per-kind data -----------------------------------------------------------

export const TextCardData = z.object({ markdown: z.string().optional(), icon: z.string().optional() });
export const MediaCardData = z.object({
  items: z.array(
    z.object({
      attachment_id: Sha256.optional(),
      url: SafeCardUrl.optional(),
      mime: z.string().optional(),
      alt: z.string().optional(),
      caption: z.string().optional(),
    }),
  ),
});
export const PlayerCardData = z.object({
  provider: z.string(),
  track: z.string(),
  artist: z.string().optional(),
  album: z.string().optional(),
  art_url: SafeCardUrl.optional(),
  is_playing: z.boolean(),
  progress_ms: z.number().int().optional(),
  duration_ms: z.number().int().optional(),
  device: z.string().optional(),
  uri: z.string().optional(),
});
export const TrackerCardData = z.object({
  provider: z.string().optional(),
  status: z.string(),
  eta: Timestamp.optional(),
  /** 0..1 */
  progress: z.number().min(0).max(1).optional(),
  steps: z.array(z.object({ label: z.string(), done: z.boolean(), at: Timestamp.optional() })).optional(),
  map_url: SafeCardUrl.optional(),
});
export const TableCardData = z.object({
  columns: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      align: z.enum(['left', 'right', 'center']).optional(),
      /**
       * How numeric cells show (strings are shown as written). `percent` and `delta` take
       * fractions: 0.034 shows as 3.4% (`delta` adds the sign, +3.4%), so 3.4 would show as 340%.
       * `currency` uses the row's `currency` (ISO 4217, default USD); `date` takes Unix ms.
       */
      format: z
        .enum(['text', 'number', 'currency', 'percent', 'delta', 'date'])
        .optional()
        .describe(
          'Numeric cell format. percent and delta take fractions (0.034 = 3.4%, delta shows +3.4%); currency uses the row currency (default USD); date takes Unix ms.',
        ),
    }),
  ),
  rows: z.array(z.record(z.string(), z.unknown())),
  caption: z.string().optional(),
});
export const EventCardData = z.object({
  title: z.string(),
  starts_at: Timestamp,
  ends_at: Timestamp.optional(),
  location: z.string().optional(),
  url: SafeCardUrl.optional(),
  change: z.string().optional(),
  attendees: z
    .array(
      z.object({
        name: z.string(),
        email: z.string().optional(),
        entity_id: Id.optional(),
        status: z.enum(['accepted', 'declined', 'tentative', 'needs_action']).optional(),
        avatar_url: SafeCardUrl.optional(),
      }),
    )
    .optional(),
});
export const TilesCardData = z.object({
  tiles: z.array(
    z.object({
      label: z.string(),
      value: z.string(),
      delta: z.string().optional(),
      trend: z.enum(['up', 'down', 'flat']).optional(),
      sublabel: z.string().optional(),
    }),
  ),
});
export const ActionCardData = z.object({
  prompt: z.string().optional(),
  image_url: SafeCardUrl.optional(),
  price: z.string().optional(),
});
export const ApprovalCardData = z.object({ approval_id: Id });
export const LinkCardData = z.object({
  url: SafeCardUrl,
  title: z.string().optional(),
  description: z.string().optional(),
  image_url: SafeCardUrl.optional(),
  site_name: z.string().optional(),
  attachments: z
    .array(z.object({ name: z.string(), url: SafeCardUrl.optional(), attachment_id: Sha256.optional() }))
    .optional(),
});
export const MoodboardCardData = z.object({
  attachment_ids: z.array(Sha256),
  project_entity_id: Id.optional(),
  layout: z.enum(['grid', 'collage']).optional(),
});

export const CARD_DATA_BY_KIND = {
  text: TextCardData,
  media: MediaCardData,
  player: PlayerCardData,
  tracker: TrackerCardData,
  table: TableCardData,
  event: EventCardData,
  tiles: TilesCardData,
  action: ActionCardData,
  approval: ApprovalCardData,
  link: LinkCardData,
  moodboard: MoodboardCardData,
} as const satisfies Record<CardKind, z.ZodType>;

export type CardDataByKind = { [K in CardKind]: z.infer<(typeof CARD_DATA_BY_KIND)[K]> };

// --- card draft / card ---------------------------------------------------------

const CardDraftBase = z.object({
  app_id: z.string().nullable().optional(),
  connection_id: Id.nullable().optional(),
  title: z.string().min(1),
  body: z.string().nullable().optional(),
  actions: z.array(CardAction).default([]),
  live: CardLive.nullable().optional(),
  priority: z.number().int().min(0).max(100).default(50),
  dedupe_key: z.string().min(1),
  expires_at: Timestamp.nullable().optional(),
  source_context_ids: z.array(Id).default([]),
  thread_id: ThreadId.nullable().optional(),
});

const draftVariant = <K extends CardKind>(kind: K) =>
  CardDraftBase.extend({ kind: z.literal(kind), data: CARD_DATA_BY_KIND[kind] as (typeof CARD_DATA_BY_KIND)[K] });

/** `home_card_upsert` input (§4.8 card schema), discriminated on kind. */
export const CardDraft = z.discriminatedUnion('kind', [
  draftVariant('text'),
  draftVariant('media'),
  draftVariant('player'),
  draftVariant('tracker'),
  draftVariant('table'),
  draftVariant('event'),
  draftVariant('tiles'),
  draftVariant('action'),
  draftVariant('approval'),
  draftVariant('link'),
  draftVariant('moodboard'),
]);
export type CardDraft = z.input<typeof CardDraft>;
export type CardDraftParsed = z.infer<typeof CardDraft>;

/** A stored card as served to the PWA. `data` is validated per kind by CardDraft on write. */
export const Card = z.object({
  id: Id,
  kind: CardKind,
  app_id: z.string().nullable(),
  connection_id: Id.nullable(),
  title: z.string(),
  body: z.string().nullable(),
  data: JsonObject,
  actions: z.array(CardAction),
  live: CardLive.nullable(),
  priority: z.number().int().min(0).max(100),
  score: z.number(),
  dedupe_key: z.string().nullable(),
  thread_id: ThreadId.nullable(),
  source_context_ids: z.array(Id),
  state: CardState,
  engaged_at: Timestamp.nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
  expires_at: Timestamp.nullable(),
});
export type Card = z.infer<typeof Card>;

export const CardRemoveReason = z.enum(['dismissed', 'expired', 'done', 'removed']);
export type CardRemoveReason = z.infer<typeof CardRemoveReason>;

// ---------------------------------------------------------------------------
// Context items, ingest and triage (§1.5 A2, §3.3 context_items, §4.8)
// ---------------------------------------------------------------------------

export const ContextPriority = z.enum(['low', 'normal', 'high', 'urgent']);
export type ContextPriority = z.infer<typeof ContextPriority>;

export const TriageLabel = z.enum(['pending', 'noise', 'memory', 'card', 'act', 'notify']);
export type TriageLabel = z.infer<typeof TriageLabel>;

export const ContextItem = z.object({
  id: Id,
  app_id: z.string(),
  connection_id: Id.nullable(),
  external_id: z.string().nullable(),
  content: z.string(),
  uris: z.array(z.string()),
  priority: ContextPriority,
  occurred_at: Timestamp.nullable(),
  ingested_at: Timestamp,
  triage: TriageLabel,
  triaged_at: Timestamp.nullable(),
  node_id: z.number().int().nullable(),
});
export type ContextItem = z.infer<typeof ContextItem>;

/** `submit_text(content, uris, priority)` equivalent (A2). */
export const ContextItemDraft = z.object({
  app_id: z.string(),
  connection_id: Id.nullable().optional(),
  external_id: z.string().optional(),
  content: z.string().min(1),
  uris: z.array(z.string()).default([]),
  priority: ContextPriority.default('normal'),
  occurred_at: Timestamp.optional(),
});
export type ContextItemDraft = z.input<typeof ContextItemDraft>;

/** Triage LLM output per item (§4.8). */
export const TriageDecision = z.object({
  id: Id,
  label: TriageLabel.exclude(['pending']),
  why: z.string(),
  urgency: Urgency,
});
export type TriageDecision = z.infer<typeof TriageDecision>;
export const TriageBatchOutput = z.object({ items: z.array(TriageDecision) });
export type TriageBatchOutput = z.infer<typeof TriageBatchOutput>;

// ---------------------------------------------------------------------------
// Home HTTP bodies (§3.4 Home)
// ---------------------------------------------------------------------------

export const CardActionRequest = z.object({ action_id: z.string() });
export const CardAskRequest = z.object({ text: z.string().min(1) });
export const CardAskResponse = z.object({ thread_id: ThreadId, node_id: z.number().int(), run_id: Id });
export type CardActionRequest = z.infer<typeof CardActionRequest>;
export type CardAskRequest = z.infer<typeof CardAskRequest>;
export type CardAskResponse = z.infer<typeof CardAskResponse>;
