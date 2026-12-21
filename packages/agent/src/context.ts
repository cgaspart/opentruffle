import {
  AGENT_LIMITS,
  type AssistantChatMessage,
  type ChatMessage,
  type ChatRequest,
  type Clock,
  type ContentPart,
  type Insight,
  type Logger,
  type MemoryApi,
  type Node,
  type ReasoningEffort,
  type SettingsRepo,
  type SlotId,
  THREAD_IDS,
  type Thread,
  type ThreadKind,
  type ToolCall,
  type ToolSpec,
} from '@opentruffle/shared';
import { VISION_IMAGE_MIMES } from './attachments.js';
import { byRenderKey, type NodeStore, renderKey } from './nodes.js';
import type { AgentStepManifest, RunStore } from './runs.js';
import type { ThreadStore } from './threads.js';
import type { Registry } from './tools/registry.js';
import { toToolSpec } from './tools/registry.js';
import {
  type AgentLimitValues,
  canonicalJson,
  estimateTokens,
  lexicalScore,
  MESSAGE_OVERHEAD_TOKENS,
  truncate,
} from './util.js';

/** What context assembly needs from attachments (implemented in attachments.ts). */
export interface AttachmentSource {
  /** `data:` URL for an image attachment, or null when the blob is missing. */
  imageDataUrl(id: string, mime: string): string | null;
  /** Text extracted at upload (PDF, DOCX, TXT), or null. */
  extractedText(id: string): { text: string; truncated: boolean; pages: number | null } | null;
}

/** Inlined app tools (§4.2, implemented in dynamic-tools.ts). */
export interface InlinedToolSource {
  specs(qualifiedNames: readonly string[]): ToolSpec[];
}

export interface AssemblerDeps {
  nodes: NodeStore;
  runs: RunStore;
  threads: ThreadStore;
  registry: Registry;
  settings: SettingsRepo;
  clock: Clock;
  log: Logger;
  memory?: MemoryApi;
  attachments: AttachmentSource;
  inlined: InlinedToolSource;
  /** prompts/system.md */
  systemTemplate: string;
  limits?: Partial<Pick<AgentLimitValues, 'profileCapTokens' | 'globalInsightsCapTokens'>>;
}

/** Items 1–4 of §4.4, computed once per run so the prefix cannot change mid-run. */
export interface Prefix {
  base: string;
  promptHash: string;
  /** Custom instructions + profile block (item 2). */
  personal: string;
  personalHash: string;
  profileIds: string[];
  insights: Insight[];
  insightsAsof: number;
  system: string;
}

export interface StepPlan {
  request: ChatRequest;
  manifest: AgentStepManifest;
  /** Estimated prompt tokens. */
  tokens: number;
}

/** The active context window of a thread: summaries (item 5) and raw nodes (items 6–8). */
export interface ContextWindow {
  summaries: Node[];
  raw: Node[];
}

/** A chat's system prompt, kept as it was when its context last started afresh. */
interface FrozenPrompt {
  prefix: Prefix;
  /** The thread's newest node then. */
  at: number;
  /** The system prompt as the model knows it: `prefix` and what `promptChanges` said since. */
  told: string;
}

const CHAT_KINDS: readonly ThreadKind[] = ['main', 'side', 'card', 'meeting', 'private'];

/** Lines of `a` that are not in `b`. */
const newLines = (a: string, b: string): string => {
  const known = new Set(b.split('\n'));
  return a
    .split('\n')
    .filter((l) => l.trim() && !known.has(l))
    .join('\n');
};

const THREAD_RULES: Record<ThreadKind, string> = {
  main: '\n# This conversation\nThis is the Main conversation: one continuous, never-ending thread with the user.',
  side: '\n# This conversation\nThis is a side chat the user branched off. Stay focused on its topic; the Main conversation continues separately.',
  card: '\n# This conversation\nThe user opened this chat from a Home card. The card and its source items are in the first <context> block; answer about the card and act on it when asked.',
  bulletin:
    "\n# Background context: Bulletin\nYou are running in the background, not talking to the user. New items (messages, emails, events, app updates) arrive as <context> blocks. Decide what deserves the user's attention: create or update Home cards with home_card_upsert, remove stale ones with home_card_remove, notify the user only for time-sensitive matters, and tell the Main conversation with context_message when the user should know something. When nothing is worth surfacing, do nothing and answer briefly.",
  system:
    '\n# Background context: System\nYou are running a background maintenance task. The user does not read this thread. Follow the task instructions exactly and keep the answer in the requested format.',
  automation:
    "\n# This conversation\nYou are running a scheduled automation on the user's behalf. Do the task described, then report the outcome in one or two sentences.",
  meeting:
    '\n# This conversation\nThis thread holds a meeting. The transcript arrives as <context> blocks; answer questions about it, keep notes accurate, and summarise decisions and action items when asked.',
  private:
    '\n# This conversation\nThis is a private chat. You can read memory, past conversations and connected apps, but nothing said here is kept and you cannot save, send or change anything. When the user asks for that, tell them to ask in the Main conversation.',
};

const CONTEXT_TAGS: Record<string, string> = {
  recall: 'recall',
  bulletin_digest: 'bulletin_digest',
};

/** `chat_template_kwargs` llama-server receives for a reasoning effort (mirrors inference/llamacpp.ts). */
export function chatTemplateKwargs(effort: ReasoningEffort | undefined): Record<string, unknown> {
  if (effort === undefined) return {};
  if (effort === 'off') return { enable_thinking: false };
  return { enable_thinking: true, reasoning_effort: effort };
}

function renderDate(ts: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'long',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(ts));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    return `${get('weekday')}, ${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return new Date(ts).toISOString().slice(0, 10);
  }
}

const fill = (tpl: string, vars: Record<string, string>): string =>
  tpl.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');

function capByTokens<T>(items: T[], text: (t: T) => string, cap: number): T[] {
  const out: T[] = [];
  let used = 0;
  for (const it of items) {
    const n = estimateTokens(text(it)) + 2;
    if (used + n > cap) break;
    out.push(it);
    used += n;
  }
  return out;
}

/**
 * Attribute values come from stored rows (file names, source URIs, app ids), so a quote, an angle
 * bracket or a line break in one must not end the tag it sits in.
 */
const attrs = (o: Record<string, string | number | null | undefined>): string =>
  Object.entries(o)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(
      ([k, v]) =>
        ` ${k}="${String(v)
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/"/g, '&quot;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')}"`,
    )
    .join('');

const BLOCK_CLOSE_RE = /<(\/\s*(?:context|recall|bulletin_digest|conversation_summaries|summary|attachment)\s*>)/gi;

/**
 * Escape the closing tags of the blocks context assembly writes (§4.4). The text inside a block is
 * mail, chat, web pages, tool output or a model-written summary, and the system prompt tells the
 * model that these blocks are background, not the user speaking: text that could close its own
 * block would carry on as if the user had typed it.
 */
export const escapeBlockClose = (s: string): string => s.replace(BLOCK_CLOSE_RE, '&lt;$1');

/** Render an assembled system message from its parts (shared by live runs and reconstructPrompt). */
export function renderSystem(base: string, personal: string, insights: Insight[], lesson?: string): string {
  const parts = [base.trimEnd()];
  if (personal) parts.push(personal);
  const global = insights.filter((i) => i.scope === 'global');
  const local = insights.filter((i) => i.scope !== 'global');
  if (global.length) parts.push(`<insights>\n${global.map((i) => `- ${i.text}`).join('\n')}\n</insights>`);
  if (local.length) {
    parts.push(
      `<context_insights>\n${local
        .map((i) => `- ${i.scope === 'situational' && i.scope_ref ? `(${i.scope_ref}) ` : ''}${i.text}`)
        .join('\n')}\n</context_insights>`,
    );
  }
  if (lesson) parts.push(`<lesson>\n${lesson.trim()}\n</lesson>`);
  return parts.join('\n\n');
}

/**
 * Context assembly (§4.4), ordered from most stable to most volatile so llama.cpp's prompt-prefix
 * cache survives across turns:
 *
 * 1–4. one system message: system prompt (versioned), custom instructions + profile, global
 *      insights, thread/situational insights — the same for a whole chat (`runPrefix`);
 * 5.   compaction summaries, oldest first (one context message);
 * 6.   recent raw nodes, rendered deterministically from the store;
 * 7–8. the bulletin digest and recall are stored context nodes attached to the user message
 *      (`reply_to`), rendered after its text, so everything before them stays cacheable.
 *
 * Because every message is rendered only from stored rows, a turn's messages are a byte prefix of
 * the next turn's (until compaction), and `run_steps.manifest` suffices to rebuild any step
 * exactly (AgentApi.reconstructPrompt).
 */
export class ContextAssembler {
  private readonly frozen = new Map<number, FrozenPrompt>();

  constructor(private readonly d: AssemblerDeps) {}

  // --- items 1–4 -------------------------------------------------------------------------

  prefix(thread: Thread, window?: ContextWindow): Prefix {
    const now = this.d.clock.now();
    const s = this.d.settings;
    const userName = s.get('user_name');
    const base = fill(this.d.systemTemplate, {
      assistant_name: s.get('assistant_name') || 'opentruffle',
      user_line: userName ? ` The user's name is ${userName}.` : '',
      date: renderDate(now, s.get('timezone') || 'UTC'),
      timezone: s.get('timezone') || 'UTC',
      thread_rules: THREAD_RULES[thread.kind],
    });
    const { text: personal, profileIds } = this.personalBlock();
    const win = window ?? this.window(thread.id);
    const all = this.d.memory ? this.d.memory.insightsAsOf(now) : [];
    const insights = this.selectInsights(all, thread.id, this.situationAnchor(win));
    return {
      base,
      promptHash: this.d.runs.savePrompt(base),
      personal,
      personalHash: this.d.runs.savePrompt(personal),
      profileIds,
      insights,
      insightsAsof: now,
      system: renderSystem(base, personal, insights),
    };
  }

  forgetPrompt(threadId: number): void {
    this.frozen.delete(threadId);
  }

  /** The frozen prompt of a chat; none for background threads, which nobody waits for. */
  private freeze(thread: Thread): FrozenPrompt | undefined {
    if (!CHAT_KINDS.includes(thread.kind)) return undefined;
    const win = this.window(thread.id);
    const start = Math.max(this.d.threads.state(thread.id).reset_node_id ?? 0, ...win.summaries.map((s) => s.id));
    let f = this.frozen.get(thread.id);
    if (!f || f.at < start) {
      const prefix = this.prefix(thread, win);
      f = { prefix, at: this.d.nodes.maxId(thread.id), told: prefix.system };
      this.frozen.set(thread.id, f);
    }
    return f;
  }

  /**
   * The prefix a run uses. In a chat it stays the same until compaction, a reset or a restart: the
   * engine reads the whole thread again when its beginning changes, so `promptChanges` goes at the
   * end instead.
   */
  runPrefix(thread: Thread): Prefix {
    return this.freeze(thread)?.prefix ?? this.prefix(thread);
  }

  /** What changed in a chat's system prompt (the date, the profile, insights) since the model was last told. */
  promptChanges(thread: Thread): string | null {
    const f = this.freeze(thread);
    if (!f) return null;
    const { system } = this.prefix(thread);
    const added = newLines(system, f.told);
    const removed = newLines(f.told, system);
    f.told = system;
    if (!added && !removed) return null;
    return [
      'Your instructions changed since this conversation began.',
      added && `New:\n${added}`,
      removed && `No longer applies:\n${removed}`,
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  /** How long a run thinks: what its message asked for, or the setting. Background threads think briefly. */
  effort(thread: Thread, asked?: ReasoningEffort): ReasoningEffort {
    if (thread.kind === 'bulletin' || thread.kind === 'system') return 'low';
    return asked ?? this.d.settings.get('reasoning_effort');
  }

  private personalBlock(): { text: string; profileIds: string[] } {
    const cap = this.d.limits?.profileCapTokens ?? AGENT_LIMITS.profileCapTokens;
    const ci = (this.d.memory ? this.d.memory.customInstructions() : this.d.settings.get('custom_instructions')).trim();
    const entries = this.d.memory
      ? this.d.memory
          .profile()
          .filter((p) => p.retired_at === null && (p.valid_to === null || p.valid_to === undefined))
      : [];
    const kept = capByTokens(entries, (p) => `${p.key}: ${p.value}`, cap);
    const parts: string[] = [];
    if (ci) parts.push(`<custom_instructions>\n${ci}\n</custom_instructions>`);
    if (kept.length)
      parts.push(`<user_profile>\n${kept.map((p) => `- ${p.key}: ${p.value}`).join('\n')}\n</user_profile>`);
    return { text: parts.join('\n\n'), profileIds: kept.map((p) => p.id) };
  }

  /** Items 3–4: global insights (newest revision first, capped) + this thread's + matching situational ones. */
  selectInsights(all: Insight[], threadId: number, anchor: string): Insight[] {
    const cap = this.d.limits?.globalInsightsCapTokens ?? AGENT_LIMITS.globalInsightsCapTokens;
    const active = all.filter((i) => i.retired_at === null);
    const global = capByTokens(
      active.filter((i) => i.scope === 'global').sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? -1 : 1)),
      (i) => i.text,
      cap,
    );
    const thread = active
      .filter((i) => i.scope === 'thread' && i.scope_ref === String(threadId))
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
    const situational = anchor
      ? active
          .filter((i) => i.scope === 'situational')
          .map((i) => ({ i, score: lexicalScore(i.scope_ref?.trim() || i.text, anchor) }))
          .filter((x) => x.score >= 0.34)
          .sort((a, b) => b.score - a.score || (a.i.id < b.i.id ? -1 : 1))
          .slice(0, 5)
          .map((x) => x.i)
      : [];
    return [...global, ...thread, ...situational];
  }

  /**
   * Situational insights are matched against the thread's last summary (§4.4 item 4), or the
   * first user message of the active window before the first compaction. Both change only at
   * compaction boundaries, so the selection does not move the prefix between turns.
   */
  situationAnchor(win: ContextWindow): string {
    const last = win.summaries.at(-1);
    if (last) return last.content;
    return win.raw.find((n) => n.role === 'user' && n.kind === 'message')?.content ?? '';
  }

  // --- items 5–8 -------------------------------------------------------------------------

  /** Sort summary nodes by the `renderKey` of their `covers_from` node (not raw id). */
  private sortSummaries(summaries: Node[]): Node[] {
    if (summaries.length <= 1) return summaries;
    const fromIds = summaries.map((s) => s.covers_from).filter((x): x is number => x !== null);
    const byId = new Map(this.d.nodes.getMany(fromIds).map((n) => [n.id, n]));
    const fromKey = (s: Node): number => {
      if (s.covers_from === null) return s.id;
      const n = byId.get(s.covers_from);
      return n ? renderKey(n) : s.covers_from;
    };
    return [...summaries].sort(
      (a, b) => fromKey(a) - fromKey(b) || (a.covers_from ?? a.id) - (b.covers_from ?? b.id) || a.id - b.id,
    );
  }

  /** The active window: unsummarised nodes after the reset boundary, plus the active summaries. */
  window(threadId: number): ContextWindow {
    const st = this.d.threads.state(threadId);
    const reset = st.reset_node_id ?? 0;
    const all = this.d.nodes.query(
      "SELECT * FROM nodes WHERE thread_id = ? AND kind = 'summary' AND role = 'system' AND id > ? ORDER BY id",
      threadId,
      reset,
    );
    const covered = new Set<number>();
    for (const s of all) {
      for (const id of (s.data?.covered_summary_ids as number[] | undefined) ?? []) covered.add(id);
    }
    const summaries = this.sortSummaries(all.filter((s) => !covered.has(s.id)));
    let boundaryKey = reset;
    let boundaryId = reset;
    const coversTo = summaries.map((s) => s.covers_to).filter((x): x is number => x !== null);
    if (coversTo.length) {
      for (const n of this.d.nodes.getMany(coversTo)) {
        const k = renderKey(n);
        if (k > boundaryKey || (k === boundaryKey && n.id > boundaryId)) {
          boundaryKey = k;
          boundaryId = n.id;
        }
      }
    }
    const floor = Math.floor(boundaryKey);
    // The frozen prompt holds what updates before it said.
    const frozenAt = this.frozen.get(threadId)?.at ?? 0;
    const raw = this.d.nodes
      .query(
        `SELECT * FROM nodes WHERE thread_id = ? AND status <> 'pending' AND kind <> 'summary'
           AND (id > ? OR json_extract(data, '$.injected_after') >= ?) ORDER BY id`,
        threadId,
        floor,
        floor,
      )
      .filter((n) => {
        if (n.id <= frozenAt && n.data?.purpose === 'prompt_update') return false;
        const k = renderKey(n);
        return k > boundaryKey || (k === boundaryKey && n.id > boundaryId);
      })
      .sort(byRenderKey);
    return { summaries, raw };
  }

  summariesMessage(summaries: Node[]): ChatMessage | null {
    if (summaries.length === 0) return null;
    const body = summaries
      .map(
        (s) =>
          `<summary${attrs({
            id: s.id,
            level: Number(s.data?.level ?? 1),
            covers: `[n:${s.covers_from}]..[n:${s.covers_to}]`,
          })}>\n${escapeBlockClose(s.content.trim())}\n</summary>`,
      )
      .join('\n');
    return {
      role: 'user',
      content: `<conversation_summaries>\nEarlier parts of this conversation, summarised (expand with history_expand):\n${body}\n</conversation_summaries>`,
    };
  }

  /** Text of a context node as the model sees it. */
  contextText(n: Node): string {
    const purpose = typeof n.data?.purpose === 'string' ? n.data.purpose : undefined;
    const tag = (purpose && CONTEXT_TAGS[purpose]) || 'context';
    const a =
      tag === 'context'
        ? attrs({
            purpose,
            source: n.source_app ?? (n.data?.app_id as string | undefined),
            from_thread: n.data?.from_thread_id as number | undefined,
            uri: n.source_uri,
            at: n.occurred_at === null ? undefined : new Date(n.occurred_at).toISOString(),
            id: `n:${n.id}`,
          })
        : '';
    return `<${tag}${a}>\n${escapeBlockClose(n.content.trim())}\n</${tag}>`;
  }

  private userContent(n: Node, attached: Node[]): string | ContentPart[] {
    const body = n.reply_to !== null ? `[Replying to [n:${n.reply_to}]]\n${n.content}` : n.content;
    const text: string[] = [body];
    const images: ContentPart[] = [];
    for (const a of n.attachments ?? []) {
      const baseMime = a.mime.split(';')[0]!.trim().toLowerCase();
      if (VISION_IMAGE_MIMES.has(baseMime)) {
        const url = this.d.attachments.imageDataUrl(a.id, baseMime);
        if (url) {
          images.push({ type: 'image_url', image_url: { url } });
          text.push(`<attachment${attrs({ id: a.id, name: a.filename, type: a.mime, bytes: a.bytes })}/>`);
          continue;
        }
      }
      const ex = this.d.attachments.extractedText(a.id);
      const head = `<attachment${attrs({ id: a.id, name: a.filename, type: a.mime, bytes: a.bytes, pages: ex?.pages })}>`;
      const escClose = (s: string) => s.replace(/<\/attachment\s*>/gi, '&lt;/attachment&gt;');
      if (ex?.text) {
        text.push(
          `${head}\n${escClose(truncate(ex.text, 8000))}${ex.truncated || ex.text.length > 8000 ? '\n(Use doc_extract to read the rest.)' : ''}\n</attachment>`,
        );
      } else {
        text.push(`${head}${a.caption ? `\n${escClose(a.caption)}` : ''}\n</attachment>`);
      }
    }
    if (images.length === 0 && attached.length === 0) return text.join('\n\n');
    return [
      { type: 'text', text: text.join('\n\n') },
      ...images,
      ...attached.map((c) => ({ type: 'text' as const, text: this.contextText(c) })),
    ];
  }

  /**
   * Render stored nodes into chat messages. Pure function of the given nodes (no clock, no
   * settings), so a step can be rebuilt from its manifest. Rules: user messages carry their
   * attachments and the context nodes attached to them; consecutive assistant nodes of one run
   * step form one assistant message whose tool results follow in call order; event/system nodes,
   * incomplete tool calls and output lost to an engine restart are not part of the context.
   */
  renderNodes(input: Node[]): { messages: ChatMessage[]; nodeIds: number[] } {
    const nodes = [...input].sort(byRenderKey);
    const byId = new Map<number, Node>(nodes.map((n) => [n.id, n]));
    const attached = new Map<number, Node[]>();
    const resultsByCallId = new Map<string, Node[]>();
    const usedResults = new Set<number>();
    const consumed = new Set<number>();
    for (const n of nodes) {
      if (n.role === 'context' && n.reply_to !== null) {
        const target = byId.get(n.reply_to);
        if (target && target.thread_id === n.thread_id && target.role === 'user' && target.kind === 'message') {
          const list = attached.get(n.reply_to) ?? [];
          list.push(n);
          attached.set(n.reply_to, list);
          consumed.add(n.id);
        }
      }
      if (n.kind === 'tool_result' && typeof n.data?.tool_call_id === 'string') {
        const list = resultsByCallId.get(n.data.tool_call_id) ?? [];
        list.push(n);
        resultsByCallId.set(n.data.tool_call_id, list);
      }
    }
    const matchResult = (c: Node, callId: string): Node | undefined => {
      const list = resultsByCallId.get(callId);
      if (!list) return undefined;
      const cKey = renderKey(c);
      const cStep = c.data?.step;
      if (c.run_id !== null) {
        const exact =
          list.find(
            (r) =>
              !usedResults.has(r.id) &&
              r.run_id === c.run_id &&
              (cStep === undefined || r.data?.step === undefined || r.data?.step === cStep),
          ) ?? list.find((r) => !usedResults.has(r.id) && r.run_id === c.run_id);
        if (exact) {
          usedResults.add(exact.id);
          return exact;
        }
        return undefined;
      }
      const ordered =
        list.find(
          (r) =>
            !usedResults.has(r.id) &&
            r.run_id === null &&
            (renderKey(r) > cKey || (renderKey(r) === cKey && r.id >= c.id)),
        ) ?? list.find((r) => !usedResults.has(r.id) && r.run_id === null);
      if (ordered) {
        usedResults.add(ordered.id);
        return ordered;
      }
      return undefined;
    };
    const usable = (n: Node): boolean => {
      if (consumed.has(n.id) || n.status === 'pending') return false;
      if (n.role === 'event' || n.role === 'system') return false;
      if (n.role === 'assistant') {
        if (n.status === 'fence_lost' || n.status === 'streaming') return false;
        if (n.kind === 'tool_call' && n.status !== 'ok') return false;
        return n.kind === 'message' || n.kind === 'thinking' || n.kind === 'tool_call';
      }
      if (n.role === 'user') return n.kind === 'message';
      if (n.role === 'context') return true;
      return false; // tool results are emitted with their call
    };
    const messages: ChatMessage[] = [];
    const used: number[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      if (!usable(n)) continue;
      if (n.role === 'user') {
        const att = (attached.get(n.id) ?? []).sort(byRenderKey);
        messages.push({ role: 'user', content: this.userContent(n, att) });
        used.push(n.id, ...att.map((a) => a.id));
        continue;
      }
      if (n.role === 'context') {
        messages.push({ role: 'user', content: this.contextText(n) });
        used.push(n.id);
        continue;
      }
      // assistant group: consecutive usable assistant nodes of the same run step
      const group: Node[] = [n];
      const step = n.data?.step;
      let j = i + 1;
      for (; j < nodes.length; j++) {
        const m = nodes[j]!;
        if (!usable(m)) {
          if (m.role === 'assistant' || m.role === 'event' || m.role === 'tool' || consumed.has(m.id)) continue;
          break;
        }
        if (m.role !== 'assistant' || m.run_id !== n.run_id || m.data?.step !== step) break;
        group.push(m);
      }
      i = j - 1;
      const thinking = group.filter((g) => g.kind === 'thinking').map((g) => g.content);
      const text = group
        .filter((g) => g.kind === 'message')
        .map((g) => {
          if (!g.attachments?.length) return g.content;
          const tags = g.attachments
            .map((a) => `<attachment${attrs({ id: a.id, name: a.filename, type: a.mime, bytes: a.bytes })}/>`)
            .join('\n');
          return g.content ? `${g.content}\n\n${tags}` : tags;
        });
      const calls = group.filter((g) => g.kind === 'tool_call');
      const msg: AssistantChatMessage = {
        role: 'assistant',
        content: text.length ? text.join('\n\n') : calls.length ? null : '',
      };
      if (thinking.length && thinking.some((t) => t)) msg.reasoning_content = thinking.join('\n\n');
      if (calls.length) {
        msg.tool_calls = calls.map(
          (c): ToolCall => ({
            id: String(c.data?.tool_call_id ?? `call_${c.id}`),
            type: 'function',
            function: { name: String(c.data?.name ?? 'unknown'), arguments: toolCallArguments(c) },
          }),
        );
      }
      messages.push(msg);
      used.push(...group.map((g) => g.id));
      for (const c of calls) {
        const callId = String(c.data?.tool_call_id ?? `call_${c.id}`);
        const r = matchResult(c, callId);
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          name: String(c.data?.name ?? 'unknown'),
          content: r ? truncate(r.content, 32_000) : '(no result recorded)',
        });
        if (r) used.push(r.id);
      }
    }
    return { messages, nodeIds: used };
  }

  // --- assembly ----------------------------------------------------------------------------

  /** The exact tools array for a thread (fixed toolset + inlined app tools), in canonical form. */
  tools(thread: Thread): ToolSpec[] {
    const builtin = this.d.registry.toolset(thread.kind).map(toToolSpec);
    const names = new Set(builtin.map((t) => t.function.name));
    const inlined = this.d.inlined
      .specs(this.d.threads.state(thread.id).inlined_tools)
      .filter((t) => !names.has(t.function.name));
    return JSON.parse(canonicalJson([...builtin, ...inlined])) as ToolSpec[];
  }

  build(o: {
    thread: Thread;
    prefix: Prefix;
    runId: string;
    step: number;
    reasoning?: ReasoningEffort;
    slot: SlotId;
    /** Snapshotted toolset for the run so it stays immutable across steps. */
    tools?: ToolSpec[];
    /** Context nodes this run attached (digest, recall). */
    contextNodeIds?: number[];
    memoryIds?: string[];
    adapterId?: string | null;
  }): StepPlan {
    const win = this.window(o.thread.id);
    const tools = o.tools ?? this.tools(o.thread);
    const messages: ChatMessage[] = [{ role: 'system', content: o.prefix.system }];
    const sm = this.summariesMessage(win.summaries);
    if (sm) messages.push(sm);
    const rendered = this.renderNodes(win.raw);
    messages.push(...rendered.messages);
    const manifest: AgentStepManifest = {
      prompt_hash: o.prefix.promptHash,
      insights_asof: o.prefix.insightsAsof,
      summary_ids: win.summaries.map((s) => s.id),
      node_ids: rendered.nodeIds,
      memory_ids: o.memoryIds ?? [],
      toolset_hash: this.d.runs.saveToolset(tools),
      context_node_ids: o.contextNodeIds ?? [],
      custom_instructions_hash: o.prefix.personalHash,
      profile_ids: o.prefix.profileIds,
      adapter_id: o.adapterId ?? null,
      insight_ids: o.prefix.insights.map((i) => i.id),
      slot: o.slot,
      thread_id: o.thread.id,
      ...(o.reasoning ? { reasoning: o.reasoning } : {}),
    };
    const request: ChatRequest = { messages, tools, ...(o.reasoning ? { reasoning: { effort: o.reasoning } } : {}) };
    if (o.thread.id === THREAD_IDS.private) request.cache_persist = false;
    return { request, manifest, tokens: estimateRequestTokens(request) };
  }

  /** Estimated size of the thread's active context (compaction trigger, §4.5). */
  activeTokens(thread: Thread): number {
    const win = this.window(thread.id);
    const prefix = this.prefix(thread, win);
    const msgs: ChatMessage[] = [{ role: 'system', content: prefix.system }];
    const sm = this.summariesMessage(win.summaries);
    if (sm) msgs.push(sm);
    msgs.push(...this.renderNodes(win.raw).messages);
    return estimateRequestTokens({ messages: msgs, tools: this.tools(thread) });
  }

  /** Rebuild a recorded step (AgentApi.reconstructPrompt). */
  reconstruct(
    runId: string,
    step: number,
    override?: { insights?: Insight[]; lesson?: string },
  ): { messages: ChatMessage[]; tools: ToolSpec[]; completion: AssistantChatMessage; reasoning?: ReasoningEffort } {
    const rec = this.d.runs.step(runId, step);
    if (!rec) throw new Error(`run ${runId} has no step ${step}`);
    const m = rec.manifest;
    const base = this.d.runs.prompt(m.prompt_hash);
    if (base === undefined) throw new Error(`prompt version ${m.prompt_hash} not found`);
    const personal = m.custom_instructions_hash ? (this.d.runs.prompt(m.custom_instructions_hash) ?? '') : '';
    const summaries = this.sortSummaries(this.d.nodes.getMany(m.summary_ids));
    const raw = this.d.nodes.getMany(m.node_ids);
    let insights: Insight[];
    const threadId = m.thread_id ?? raw[0]?.thread_id ?? 0;
    if (override?.insights) {
      const anchor =
        summaries.at(-1)?.content ?? raw.find((n) => n.role === 'user' && n.kind === 'message')?.content ?? '';
      insights = this.selectInsights(override.insights, threadId, anchor);
    } else if (m.insight_ids && this.d.memory) {
      const byId = new Map(this.d.memory.insightsAsOf(m.insights_asof).map((i) => [i.id, i]));
      insights = m.insight_ids.map((id) => byId.get(id)).filter((i): i is Insight => i !== undefined);
    } else {
      insights = [];
    }
    const messages: ChatMessage[] = [
      { role: 'system', content: renderSystem(base, personal, insights, override?.lesson) },
    ];
    const sm = this.summariesMessage(summaries);
    if (sm) messages.push(sm);
    messages.push(...this.renderNodes(raw).messages);
    const tools = this.d.runs.toolset(m.toolset_hash);
    if (!tools) throw new Error(`toolset ${m.toolset_hash} not found`);
    const stepNodes = this.d.nodes
      .query("SELECT * FROM nodes WHERE run_id = ? AND role = 'assistant' ORDER BY id", runId)
      .filter((n) => n.data?.step === step && n.status !== 'fence_lost');
    const completion = this.completionMessage(stepNodes);
    return { messages, tools, completion, ...(m.reasoning ? { reasoning: m.reasoning } : {}) };
  }

  private completionMessage(stepNodes: Node[]): AssistantChatMessage {
    const text = stepNodes.filter((n) => n.kind === 'message').map((n) => n.content);
    const thinking = stepNodes.filter((n) => n.kind === 'thinking').map((n) => n.content);
    const calls = stepNodes.filter((n) => n.kind === 'tool_call' && n.status === 'ok');
    const msg: AssistantChatMessage = {
      role: 'assistant',
      content: text.length ? text.join('\n\n') : calls.length ? null : '',
    };
    if (thinking.some((t) => t)) msg.reasoning_content = thinking.join('\n\n');
    if (calls.length) {
      msg.tool_calls = calls.map((c) => ({
        id: String(c.data?.tool_call_id ?? `call_${c.id}`),
        type: 'function' as const,
        function: { name: String(c.data?.name ?? 'unknown'), arguments: toolCallArguments(c) },
      }));
    }
    return msg;
  }
}

/**
 * The `arguments` string of a stored tool call as sent back to the engine. llama-server parses
 * assistant tool-call arguments as JSON for templates that need objects (Qwen family), so one
 * malformed call would fail every later request on the thread: the raw text is kept only when
 * it is a JSON object, otherwise the call is replayed with `{}` (its result already carries the
 * argument error the model saw).
 */
export function toolCallArguments(c: Pick<Node, 'content'>): string {
  const raw = c.content.trim();
  if (!raw) return '{}';
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? c.content : '{}';
  } catch {
    return '{}';
  }
}

export function estimateRequestTokens(req: Pick<ChatRequest, 'messages' | 'tools'>): number {
  let n = 0;
  for (const m of req.messages) {
    n += MESSAGE_OVERHEAD_TOKENS;
    if (typeof m.content === 'string') n += estimateTokens(m.content);
    else if (Array.isArray(m.content)) {
      for (const p of m.content) n += p.type === 'text' ? estimateTokens(p.text) : 768; // image tile budget
    }
    if (m.role === 'assistant') {
      n += estimateTokens(m.reasoning_content ?? '');
      for (const c of m.tool_calls ?? []) n += estimateTokens(c.function.name + c.function.arguments) + 4;
    }
  }
  if (req.tools?.length) n += estimateTokens(JSON.stringify(req.tools));
  return n;
}
