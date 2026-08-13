/**
 * Output helpers.
 *
 * Rule: structured results go to stdout, diagnostics go to stderr (see shared/logger.ts). When
 * `--json` is set, stdout contains exactly one JSON document and nothing else.
 */

export interface OutputOptions {
  json: boolean;
}

export function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

export function println(line = ''): void {
  process.stdout.write(`${line}\n`);
}

const useColor = (): boolean => process.stdout.isTTY === true && process.env.NO_COLOR === undefined;

const ESC = '\u001b[';

const wrap = (code: string, text: string): string =>
  useColor() ? `${ESC}${code}m${text}${ESC}0m` : text;

export const bold = (text: string): string => wrap('1', text);
export const dim = (text: string): string => wrap('2', text);
export const green = (text: string): string => wrap('32', text);
export const yellow = (text: string): string => wrap('33', text);
export const red = (text: string): string => wrap('31', text);
export const cyan = (text: string): string => wrap('36', text);

export function heading(text: string): void {
  println(bold(text));
}

/** Aligned key/value block. Keys are padded to the longest key. */
export function keyValues(entries: Array<[string, string | undefined]>): void {
  const width = entries.reduce((max, [key]) => Math.max(max, key.length), 0);
  for (const [key, value] of entries) {
    println(`  ${dim(`${key.padEnd(width)}`)}  ${value ?? dim('—')}`);
  }
}

/** Minimal left-aligned table. Columns are sized to content; no wrapping. */
export function table(headers: string[], rows: Array<Array<string | undefined>>): void {
  if (rows.length === 0) {
    println(dim('  (none)'));
    return;
  }
  const cells = rows.map((row) => row.map((cell) => cell ?? '—'));
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...cells.map((row) => (row[index] ?? '').length)),
  );
  println(`  ${headers.map((h, i) => dim(h.padEnd(widths[i] ?? h.length))).join('  ')}`);
  for (const row of cells) {
    println(`  ${row.map((cell, i) => cell.padEnd(widths[i] ?? cell.length)).join('  ')}`);
  }
}

/** Padded so status columns line up regardless of which marks appear. */
export const STATUS_MARK = {
  ok: () => green('ok  '),
  warn: () => yellow('warn'),
  fail: () => red('fail'),
} as const;

/** Truncates on a word boundary where possible; used for evidence excerpts. */
export function excerpt(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  const cut = collapsed.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > maxChars * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}
