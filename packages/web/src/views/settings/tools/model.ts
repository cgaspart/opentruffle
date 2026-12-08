/** Settings → Tools helpers (pure, unit-tested). */

/** Enabled tools first, then by name. */
export function sortTools<T extends { name: string; enabled: boolean }>(tools: readonly T[]): T[] {
  return [...tools].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
}

/** "No arguments" / "Arguments: repo, since (optional)" from a tool's JSON Schema. */
export function argumentSummary(schema: unknown): string {
  const s = (schema && typeof schema === 'object' ? schema : {}) as {
    properties?: Record<string, unknown>;
    required?: unknown;
  };
  const names = Object.keys(s.properties ?? {});
  if (names.length === 0) return 'No arguments';
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r) => typeof r === 'string') : []);
  const shown = names.slice(0, 6).map((n) => (required.has(n) ? n : `${n} (optional)`));
  return `Arguments: ${shown.join(', ')}${names.length > shown.length ? `, +${names.length - shown.length}` : ''}`;
}

/** Where a skill comes from, for its badge. */
export function skillSourceLabel(s: { source: string; app_id?: string | null | undefined }): string {
  if (s.source === 'bundled') return 'Site skill';
  if (s.source === 'installed') return s.app_id ? `From ${s.app_id}` : 'Installed';
  return 'Added on this box';
}
