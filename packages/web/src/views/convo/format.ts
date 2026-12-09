import type { Node } from '@opentruffle/shared';

/** Display helpers for tool names, arguments and quoted messages. */

/**
 * One line of plain text from a markdown reply, for places that quote it without rendering it
 * (reply previews, "Branched from"): the markers a rendered message never shows (`**bold**`,
 * `# heading`, `[text](url)`, list bullets, code ticks) are dropped.
 */
export function plainExcerpt(markdown: string): string {
  return markdown
    .replace(/^\s*```[^\n]*$/gm, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?=\S)([^_\n]+?)(?<=\S)_(?!\w)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The text to quote for a message: replies are markdown, what the person typed is literal. */
export function quoteText(node: Pick<Node, 'role' | 'content'>): string {
  return node.role === 'assistant' ? plainExcerpt(node.content) : node.content;
}

/** `gmail.work.send_email` → "Send email"; `web_search` → "Web search". */
export function humanizeTool(name: string): string {
  const last = name.split('.').pop() ?? name;
  const words = last
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

/** App part of a qualified tool name (`gmail.work.send_email` → "gmail"), if any. */
export function toolApp(name: string): string | null {
  const parts = name.split('.');
  return parts.length > 1 ? (parts[0] ?? null) : null;
}

/** "A", "A and B", "A, B and C", "A, B and 2 more". */
export function listPhrase(items: readonly string[], max = 3): string {
  const uniq = [...new Set(items)];
  if (uniq.length === 0) return '';
  if (uniq.length === 1) return uniq[0]!;
  if (uniq.length <= max) return `${uniq.slice(0, -1).join(', ')} and ${uniq[uniq.length - 1]}`;
  return `${uniq.slice(0, max - 1).join(', ')} and ${uniq.length - (max - 1)} more`;
}

export function prettyJson(v: unknown, max = 4000): string {
  let s: string;
  try {
    s = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  } catch {
    s = String(v);
  }
  if (s === undefined) s = '';
  return s.length > max ? `${s.slice(0, max)}\n…` : s;
}

/** Flat `key: value` pairs for approval summaries (nested values are shown as JSON). */
export function argPairs(args: unknown, limit = 8): [string, string][] {
  if (!args || typeof args !== 'object' || Array.isArray(args))
    return args === undefined ? [] : [['value', prettyJson(args, 300)]];
  return Object.entries(args as Record<string, unknown>)
    .slice(0, limit)
    .map(([k, v]) => [
      k.replace(/_/g, ' '),
      typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : prettyJson(v, 300),
    ]);
}
