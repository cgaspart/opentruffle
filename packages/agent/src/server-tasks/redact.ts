import { stripVTControlCharacters } from 'node:util';

/** Best-effort masking for local terminal output, previews and model responses. */
export function redactText(input: string): string {
  return stripVTControlCharacters(input)
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[private key]')
    .replace(/(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s"']+/gi, '$1[redacted]')
    .replace(/(https?:\/\/[^/\s:@]+:)[^@\s/]+@/gi, '$1[redacted]@')
    .replace(/\b(?:ot_(?:app|key|ses|tok)_|hf_|tskey-|sk-|gh[pousr]_|github_pat_)[a-zA-Z0-9._-]{8,}/g, '[redacted]')
    .replace(
      /((?:password|passwd|secret|api[_-]?key|token|private_key)["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
      '$1[redacted]',
    );
}

export function preview(input: string, limit = 4000): string {
  const clean = redactText(input);
  if (clean.length <= limit) return clean;
  const head = Math.floor(limit / 3);
  return `${clean.slice(0, head)}\n… [truncated] …\n${clean.slice(head - limit)}`;
}
