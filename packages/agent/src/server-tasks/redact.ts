import { createHash } from 'node:crypto';
import type { JsonObject, ServerTaskOperationKind } from '@opentruffle/shared';
import { canonicalJson } from '../util.js';

/**
 * Secret/credential redaction and bounded output helpers for the host boundary executor.
 * Raw command logs and credentials must never leak into chat memory, Dream, SSE, or notifications.
 */

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  // PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  // Authorization headers
  [/(authorization\s*:\s*(?:bearer|basic|token)\s+)[^\s\r\n"']+/gi, '$1[REDACTED]'],
  // URL embedded credentials https://user:pass@host
  [/(https?:\/\/[^/\s:@]+:)[^@\s/]+(@)/gi, '$1[REDACTED]$2'],
  // Well-known token prefixes (OpenTruffle, Hugging Face, Tailscale, OpenAI/Anthropic, GitHub)
  [/\b(ot_(?:app|key|ses|tok)_[A-Za-z0-9._-]{6,})\b/g, '[REDACTED_TOKEN]'],
  [/\b(hf_[A-Za-z0-9]{12,})\b/g, '[REDACTED_HF_TOKEN]'],
  [/\b(tskey-[a-z]+-[A-Za-z0-9_-]{8,})\b/gi, '[REDACTED_TS_KEY]'],
  [/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_API_KEY]'],
  [/\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g, '[REDACTED_GH_TOKEN]'],
  // Key-value secret assignments (PASSWORD=..., token: ..., api_key=...)
  [
    /\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|PRIVATE_KEY|HF_TOKEN)\s*[=:]\s*)([^\s"',;]+)/gi,
    '$1[REDACTED]',
  ],
];

/** Scrub secrets and tokens from host output before storing, showing, or returning it. */
export function redactText(input: string): string {
  let out = input;
  for (const [re, replacement] of SECRET_PATTERNS) {
    out = out.replace(re, replacement);
  }
  return out;
}

/** Cap verbose command output keeping head + tail context so diagnostics remain useful. */
export function capOutput(input: string, maxChars = 4000): { text: string; truncated: boolean } {
  const clean = redactText(input);
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  const head = Math.floor(maxChars * 0.35);
  const tail = Math.max(0, maxChars - head - 48);
  return {
    text: `${clean.slice(0, head)}\n… [truncated ${clean.length - head - tail} chars] …\n${clean.slice(clean.length - tail)}`,
    truncated: true,
  };
}

/** Recursively redact strings inside a JSON value. */
export function redactJson(value: unknown, maxStringChars = 4000): unknown {
  if (typeof value === 'string') return capOutput(value, maxStringChars).text;
  if (Array.isArray(value)) return value.map((v) => redactJson(v, maxStringChars));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(?:password|passwd|secret|token|api_key|private_key|credential)/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactJson(v, maxStringChars);
      }
    }
    return out;
  }
  return value;
}

/**
 * Cryptographic fingerprint locking an approved operation's exact kind, target and parameters.
 * Any mutation between approval and execution changes the fingerprint and is refused at the host boundary.
 */
export function opFingerprint(kind: ServerTaskOperationKind, target: string, details: JsonObject): string {
  const h = createHash('sha256');
  h.update(canonicalJson({ kind, target, details }));
  return h.digest('hex');
}
