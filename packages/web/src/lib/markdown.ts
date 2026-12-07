import DOMPurify from 'dompurify';
import { Marked } from 'marked';

/**
 * Markdown for assistant messages. Model output is untrusted: it is rendered with marked and
 * sanitised with DOMPurify before it reaches the DOM. Links open outside the PWA.
 */

const marked = new Marked({ gfm: true, breaks: true, async: false });

let hooked = false;
function ensureHooks() {
  if (hooked) return;
  hooked = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? '';
      if (/^https?:/i.test(href) || href.startsWith('mailto:')) {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    }
    if (node.tagName === 'IMG') {
      node.setAttribute('loading', 'lazy');
      node.setAttribute('decoding', 'async');
    }
  });
}

const PURIFY = {
  ALLOWED_TAGS: [
    'p',
    'br',
    'strong',
    'em',
    'del',
    's',
    'code',
    'pre',
    'blockquote',
    'ul',
    'ol',
    'li',
    'a',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'hr',
    'table',
    'thead',
    'tbody',
    'tr',
    'th',
    'td',
    'img',
    'input',
    'span',
    'mark',
    'sup',
    'sub',
  ],
  ALLOWED_ATTR: ['href', 'title', 'src', 'alt', 'type', 'checked', 'disabled', 'align', 'start', 'class'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|\/api\/attachments\/|#)/i,
};

export function renderMarkdown(src: string): string {
  ensureHooks();
  const html = marked.parse(src) as string;
  return DOMPurify.sanitize(html, PURIFY) as unknown as string;
}

/**
 * Close a dangling code fence while streaming so half-written code renders as code rather than
 * flashing as prose.
 */
export function closeOpenFence(src: string): string {
  const fences = src.match(/^ {0,3}(```|~~~)/gm)?.length ?? 0;
  return fences % 2 === 1 ? `${src}\n\`\`\`` : src;
}

/** FTS snippets: only `<mark>` survives (§1.2 C13: "everything else is escaped"). */
export function sanitizeSnippet(snippet: string): string {
  return DOMPurify.sanitize(snippet, { ALLOWED_TAGS: ['mark'], ALLOWED_ATTR: [] }) as unknown as string;
}
