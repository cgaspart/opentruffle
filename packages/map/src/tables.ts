/**
 * Table-shaped documents on the Map (M3: "tables" among the leaf items). A CSV/TSV file, a pasted
 * spreadsheet or a Markdown document that leads with a pipe table gets a preview that *is* a
 * small Markdown table (header, separator, the first rows), so the constellation card and the
 * peek can draw it as a table — a shot list with its Select/Hero/Hold/Alt tags reads as one —
 * instead of a run of commas. Anything else keeps its plain-text preview.
 */

export interface TablePreviewOptions {
  /** Data rows kept at most. */
  maxRows?: number;
  /** Columns kept at most. */
  maxCols?: number;
  /** Characters per cell at most. */
  maxCell?: number;
  /** Characters of the whole preview at most (rows are dropped to fit). */
  maxChars?: number;
}

export interface ParsedTable {
  header: string[];
  rows: string[][];
}

const CSV_MIMES = new Set(['text/csv', 'application/csv', 'text/comma-separated-values']);
const TSV_MIMES = new Set(['text/tab-separated-values', 'text/tsv']);
const SEPARATOR_CELL = /^:?-{2,}:?$/;

/** Split one CSV/TSV record set (RFC 4180 quoting), stopping after `maxRecords`. */
export function parseDelimited(text: string, delimiter: string, maxRecords = 200): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const pushRow = () => {
    row.push(cell);
    cell = '';
    if (row.some((c) => c.trim() !== '')) out.push(row.map((c) => c.trim()));
    row = [];
  };
  while (i < text.length && out.length < maxRecords) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      pushRow();
    } else cell += ch;
    i++;
  }
  if (out.length < maxRecords && (cell !== '' || row.length > 0)) pushRow();
  return out;
}

/** Cells of one Markdown table row (`| a | b |`), honouring `\|` escapes. */
export function splitPipeRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** The first Markdown pipe table in a text (header, separator row, body rows). */
export function findPipeTable(text: string, maxRows = 200): ParsedTable | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i++) {
    const head = lines[i]!;
    if (!head.includes('|')) continue;
    const sep = splitPipeRow(lines[i + 1]!);
    if (sep.length < 2 || !sep.every((c) => SEPARATOR_CELL.test(c))) continue;
    const header = splitPipeRow(head);
    if (header.length < 2) continue;
    const rows: string[][] = [];
    for (let j = i + 2; j < lines.length && rows.length < maxRows; j++) {
      const l = lines[j]!;
      if (!l.trim() || !l.includes('|')) break;
      rows.push(splitPipeRow(l));
    }
    if (rows.length === 0) continue;
    return { header, rows };
  }
  return null;
}

/** Which delimiter a text uses, when it is consistently delimited (TSV, CSV or `;`-CSV). */
export function sniffDelimiter(text: string, hint: string | null): string | null {
  if (hint) return hint;
  const lines = text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(0, 6);
  if (lines.length < 2) return null;
  for (const d of ['\t', ';', ',']) {
    const counts = lines.map((l) => l.split(d).length - 1);
    // Plain prose has commas too: require the same (non-zero) count on every sampled line.
    if (counts[0]! > 0 && counts.every((n) => n === counts[0])) return d;
  }
  return null;
}

const escapeCell = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
  return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
};

/** A table as compact Markdown: header, separator, rows, and a "…and N more rows" line. */
export function tableMarkdown(t: ParsedTable, o: TablePreviewOptions = {}): string {
  const maxCols = o.maxCols ?? 6;
  const maxCell = o.maxCell ?? 40;
  const maxChars = o.maxChars ?? 1500;
  const cols = Math.min(maxCols, Math.max(t.header.length, ...t.rows.map((r) => r.length)));
  const fmt = (cells: readonly string[]) =>
    `| ${Array.from({ length: cols }, (_, k) => escapeCell(cells[k] ?? '', maxCell)).join(' | ')} |`;
  const head = [fmt(t.header), `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`];
  const rows = t.rows.slice(0, o.maxRows ?? 12).map(fmt);
  const total = t.rows.length;
  for (;;) {
    const hidden = total - rows.length;
    const lines = [...head, ...rows, ...(hidden > 0 ? [`…and ${hidden} more row${hidden === 1 ? '' : 's'}`] : [])];
    const md = lines.join('\n');
    if (md.length <= maxChars || rows.length <= 1) return md;
    rows.pop();
  }
}

/**
 * A Markdown table preview for a table-shaped document, or null. `text` is the document's
 * extracted text (its start is enough); `mime` and `filename` say whether it is CSV/TSV.
 */
export function tablePreview(
  text: string,
  mime: string,
  filename: string | null,
  o: TablePreviewOptions = {},
): string | null {
  const base = mime.split(';')[0]!.trim().toLowerCase();
  const ext = filename?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  const hint = TSV_MIMES.has(base) || ext === 'tsv' ? '\t' : CSV_MIMES.has(base) || ext === 'csv' ? null : undefined;
  let table: ParsedTable | null = null;
  if (hint !== undefined) {
    // Declared CSV/TSV: parse it (sniffing `,` vs `;` for CSV).
    const d = sniffDelimiter(text, hint) ?? (hint === '\t' ? '\t' : ',');
    const recs = parseDelimited(text, d, (o.maxRows ?? 12) + 400);
    if (recs.length >= 2 && recs[0]!.length >= 2) table = { header: recs[0]!, rows: recs.slice(1) };
  } else {
    table = findPipeTable(text);
    if (!table && (base === 'text/plain' || base === 'text/markdown')) {
      // A pasted spreadsheet: consistently tab-separated lines.
      const d = sniffDelimiter(text, null);
      if (d === '\t') {
        const recs = parseDelimited(text, d, (o.maxRows ?? 12) + 400);
        if (recs.length >= 2 && recs[0]!.length >= 2) table = { header: recs[0]!, rows: recs.slice(1) };
      }
    }
  }
  if (!table || table.rows.length === 0) return null;
  return tableMarkdown(table, o);
}
