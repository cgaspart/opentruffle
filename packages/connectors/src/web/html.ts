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

function abs(url: string | null | undefined, base: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url.trim(), base).toString();
  } catch {
    return undefined;
  }
}

/** Flatten an element tree to text with paragraph breaks, `#` headings, `-` list items and fenced code. */
export function nodeToText(root: DomNode): string {
  const out: string[] = [];
  const walk = (node: DomNode, listDepth: number): void => {
    if (node.nodeType === 3) {
      out.push((node.textContent ?? '').replace(/\s+/g, ' '));
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return;
    const tag = node.nodeName.toLowerCase();
    if (SKIP.has(tag)) return;
    const kids = () => {
      for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i]!, listDepth);
    };
    if (tag === 'br') {
      out.push('\n');
      return;
    }
    if (tag === 'hr') {
      out.push('\n\n---\n\n');
      return;
    }
    if (/^h[1-6]$/.test(tag)) {
      out.push(`\n\n${'#'.repeat(Number(tag[1]))} `);
      kids();
      out.push('\n\n');
      return;
    }
    if (tag === 'pre') {
      out.push(`\n\n\`\`\`\n${(node.textContent ?? '').replace(/\n+$/, '')}\n\`\`\`\n\n`);
      return;
    }
    if (tag === 'code') {
      const t = (node.textContent ?? '').trim();
      if (t) out.push(`\`${t}\``);
      return;
    }
    if (tag === 'img') {
      const alt = squash(node.getAttribute?.('alt'));
      if (alt) out.push(` [image: ${alt}] `);
      return;
    }
    if (tag === 'ul' || tag === 'ol') {
      out.push('\n');
      let n = 0;
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i]!;
        if (child.nodeType === 1 && child.nodeName.toLowerCase() === 'li') {
          n++;
          out.push(`\n${'  '.repeat(listDepth)}${tag === 'ol' ? `${n}.` : '-'} `);
          for (let j = 0; j < child.childNodes.length; j++) walk(child.childNodes[j]!, listDepth + 1);
        } else walk(child, listDepth + 1);
      }
      out.push('\n\n');
      return;
    }
    if (tag === 'tr') {
      out.push('\n');
      kids();
      return;
    }
    if (tag === 'td' || tag === 'th') {
      out.push(' | ');
      kids();
      return;
    }
    if (tag === 'li' || BLOCK.has(tag)) {
      out.push('\n\n');
      kids();
      out.push('\n\n');
      return;
    }
    kids();
  };
  walk(root, 0);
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
  try {
    // Readability mutates the document it reads, so it gets its own copy.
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
  if (!article && document.body) {
    const chrome = document.querySelectorAll(CHROME);
    for (let i = chrome.length - 1; i >= 0; i--) chrome[i]!.remove();
    text = nodeToText(document.body);
  }
  const out: ExtractedPage = { meta, title: title || url, text, article };
  if (byline ?? meta.author) out.byline = (byline ?? meta.author)!;
  return out;
}
