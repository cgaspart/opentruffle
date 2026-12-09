import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { squash, toMs } from './kit.js';

// ---------------------------------------------------------------------------
// Readability fetcher core (§1.5 A18): page metadata (OpenGraph for link unfurls, C6) and the
// main article text as lightly structured plain text (headings, lists, code blocks).
// ---------------------------------------------------------------------------

/** The slice of the DOM this module walks (linkedom implements it; the lib has no DOM types). */
interface DomNode {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<DomNode>;
  getAttribute?(name: string): string | null;
  remove?(): void;
}
interface DomDocument {
  title: string;
  documentElement: DomNode & { getAttribute(name: string): string | null };
  head: DomNode | null;
  body: DomNode | null;
  querySelector(sel: string): (DomNode & { getAttribute(name: string): string | null }) | null;
  querySelectorAll(sel: string): ArrayLike<DomNode & { getAttribute(name: string): string | null; remove(): void }>;
}

export interface PageMeta {
  title?: string;
  description?: string;
  siteName?: string;
  /** Absolute og:image URL. */
  image?: string;
  /** Unix ms. */
  published?: number;
  author?: string;
  lang?: string;
  canonical?: string;
}

export interface ExtractedPage {
  meta: PageMeta;
  title: string;
  byline?: string;
  /** Readable text of the main content. */
  text: string;
  /** Readability found an article (false: the whole body was flattened). */
  article: boolean;
}

const SKIP = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'canvas',
  'iframe',
  'object',
  'embed',
  'button',
  'select',
  'input',
  'textarea',
  'head',
]);
const BLOCK = new Set([
  'p',
  'div',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'blockquote',
  'figure',
  'figcaption',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'dl',
  'dt',
  'dd',
  'address',
  'details',
  'summary',
  'form',
  'fieldset',
  'center',
]);
/** Page chrome removed when Readability finds no article and the whole body is flattened. */
const CHROME =
  'nav, footer, aside, header, form, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"]';

const MAX_WALK_DEPTH = 128;
const MAX_WALK_NODES = 100_000;
const MAX_LIST_INDENT = 12;
const MAX_READABILITY_HTML_BYTES = 512 * 1024;

function abs(url: string | null | undefined, base: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url.trim(), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

type WalkFrame = { kind: 'node'; node: DomNode; depth: number; listDepth: number } | { kind: 'text'; text: string };

/**
 * Iteratively flatten an element tree to text with paragraph breaks, `#` headings, `-` list items
 * and fenced code. Bounded in depth, total visited nodes, and list indentation to prevent stack
 * overflow or O(N^2) nested-list DoS on adversarial HTML (HI-2).
 */
export function nodeToText(root: DomNode): string {
  const out: string[] = [];
  const stack: WalkFrame[] = [{ kind: 'node', node: root, depth: 0, listDepth: 0 }];
  let visited = 0;

  const pushChildren = (node: DomNode, depth: number, listDepth: number) => {
    if (depth > MAX_WALK_DEPTH) return;
    const kids = node.childNodes;
    for (let i = kids.length - 1; i >= 0; i--) {
      stack.push({ kind: 'node', node: kids[i]!, depth, listDepth });
    }
  };

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'text') {
      out.push(frame.text);
      continue;
    }
    if (++visited > MAX_WALK_NODES) break;
    const { node, depth, listDepth } = frame;
    if (node.nodeType === 3) {
      out.push((node.textContent ?? '').replace(/\s+/g, ' '));
      continue;
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) continue;
    const tag = node.nodeName.toLowerCase();
    if (SKIP.has(tag)) continue;
    if (tag === 'br') {
      out.push('\n');
      continue;
    }
    if (tag === 'hr') {
      out.push('\n\n---\n\n');
      continue;
    }
    if (/^h[1-6]$/.test(tag)) {
      out.push(`\n\n${'#'.repeat(Number(tag[1]))} `);
      stack.push({ kind: 'text', text: '\n\n' });
      pushChildren(node, depth + 1, listDepth);
      continue;
    }
    if (tag === 'pre') {
      out.push(`\n\n\`\`\`\n${(node.textContent ?? '').replace(/\n+$/, '')}\n\`\`\`\n\n`);
      continue;
    }
    if (tag === 'code') {
      const t = (node.textContent ?? '').trim();
      if (t) out.push(`\`${t}\``);
      continue;
    }
    if (tag === 'img') {
      const alt = squash(node.getAttribute?.('alt'));
      if (alt) out.push(` [image: ${alt}] `);
      continue;
    }
    if (tag === 'ul' || tag === 'ol') {
      out.push('\n');
      stack.push({ kind: 'text', text: '\n\n' });
      if (depth + 1 <= MAX_WALK_DEPTH) {
        const nextListDepth = Math.min(listDepth + 1, MAX_LIST_INDENT);
        const indent = '  '.repeat(Math.min(listDepth, MAX_LIST_INDENT));
        const kids = node.childNodes;
        const itemNums = new Array<number>(kids.length).fill(0);
        let n = 0;
        for (let i = 0; i < kids.length; i++) {
          const ch = kids[i]!;
          if (ch.nodeType === 1 && ch.nodeName.toLowerCase() === 'li') itemNums[i] = ++n;
        }
        for (let i = kids.length - 1; i >= 0; i--) {
          const child = kids[i]!;
          if (itemNums[i]! > 0) {
            pushChildren(child, depth + 2, nextListDepth);
            stack.push({
              kind: 'text',
              text: `\n${indent}${tag === 'ol' ? `${itemNums[i]}.` : '-'} `,
            });
          } else {
            stack.push({ kind: 'node', node: child, depth: depth + 1, listDepth: nextListDepth });
          }
        }
      }
      continue;
    }
    if (tag === 'tr') {
      out.push('\n');
      pushChildren(node, depth + 1, listDepth);
      continue;
    }
    if (tag === 'td' || tag === 'th') {
      out.push(' | ');
      pushChildren(node, depth + 1, listDepth);
      continue;
    }
    if (tag === 'li' || BLOCK.has(tag)) {
      out.push('\n\n');
      stack.push({ kind: 'text', text: '\n\n' });
      pushChildren(node, depth + 1, listDepth);
      continue;
    }
    pushChildren(node, depth + 1, listDepth);
  }
  return out
    .join('')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n(\| )/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function readMeta(doc: DomDocument, url: string): PageMeta {
  const metas = new Map<string, string>();
  const list = doc.querySelectorAll('meta');
  for (let i = 0; i < list.length; i++) {
    const m = list[i]!;
    const key = (m.getAttribute('property') ?? m.getAttribute('name') ?? m.getAttribute('itemprop') ?? '')
      .trim()
      .toLowerCase();
    const content = m.getAttribute('content');
    if (key && content && !metas.has(key)) metas.set(key, content.trim());
  }
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = metas.get(k);
      if (v) return squash(v);
    }
    return undefined;
  };
  const meta: PageMeta = {};
  const title = pick('og:title', 'twitter:title') ?? (squash(doc.title) || undefined);
  if (title) meta.title = title;
  const description = pick('og:description', 'description', 'twitter:description');
  if (description) meta.description = description;
  const siteName = pick('og:site_name', 'application-name');
  if (siteName) meta.siteName = siteName;
  const image = abs(pick('og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'), url);
  if (image) meta.image = image;
  const timeEl = doc.querySelector('time[datetime]');
  const published = toMs(
    pick('article:published_time', 'og:published_time', 'datepublished', 'date', 'dc.date', 'pubdate') ??
      timeEl?.getAttribute('datetime'),
  );
  if (published !== undefined) meta.published = published;
  const author = pick('author', 'article:author', 'twitter:creator');
  if (author && !/^https?:/.test(author)) meta.author = author;
  const lang = doc.documentElement.getAttribute('lang');
  if (lang) meta.lang = lang.trim();
  const canonical = abs(doc.querySelector('link[rel="canonical"]')?.getAttribute('href'), url);
  if (canonical) meta.canonical = canonical;
  return meta;
}

/** Extract metadata and readable text from an HTML document fetched from `url`. */
export function extractPage(html: string, url: string): ExtractedPage {
  const { document } = parseHTML(html) as unknown as { document: DomDocument };
  const meta = readMeta(document, url);

  let text = '';
  let article = false;
  let title = meta.title ?? '';
  let byline: string | undefined;
  if (html.length <= MAX_READABILITY_HTML_BYTES) {
    try {
      // Readability mutates the document it reads, so it gets its own copy (skipped for very large HTML, HI-2).
      const { document: copy } = parseHTML(html) as unknown as { document: DomDocument };
      const parsed = new Readability<DomNode>(copy as never, {
        serializer: (n: unknown) => n as DomNode,
        charThreshold: 300,
      }).parse();
      if (parsed?.content) {
        const t = nodeToText(parsed.content);
        if (t.length >= 200) {
          text = t;
          article = true;
          if (parsed.title) title = squash(parsed.title);
          if (parsed.byline) byline = squash(parsed.byline);
          if (meta.published === undefined) {
            const p = toMs(parsed.publishedTime);
            if (p !== undefined) meta.published = p;
          }
          if (!meta.siteName && parsed.siteName) meta.siteName = squash(parsed.siteName);
        }
      }
    } catch {
      // Readability rejects some documents (frameset pages, huge DOMs): fall back below.
    }
  }
  if (!article && document.body) {
    const chrome = document.querySelectorAll(CHROME);
    for (let i = chrome.length - 1; i >= 0; i--) chrome[i]!.remove();
    text = nodeToText(document.body);
  }
  const out: ExtractedPage = { meta, title: title || url, text, article };
  if (byline ?? meta.author) out.byline = (byline ?? meta.author)!;
  return out;
}
