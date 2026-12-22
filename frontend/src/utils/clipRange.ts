function indentWidth(line: string): number {
  let w = 0;
  for (const ch of line) {
    if (ch === ' ') w += 1;
    else if (ch === '\t') w += 4;
    else break;
  }
  return w;
}

/** `line` with up to `width` columns of leading space removed (a tab counts as 4). */
function dropIndent(line: string, width: number): string {
  let w = 0;
  let i = 0;
  while (i < line.length && w < width && (line[i] === ' ' || line[i] === '\t')) {
    w += line[i] === '\t' ? 4 : 1;
    i++;
  }
  return line.slice(i);
}

/** Source text from the start of the line holding `start` to `end`, trailing space trimmed,
 *  dedented by `dedentByFirstLine`. */
export function clipSource(md: string, start: number, end: number): string {
  const lineStart = md.lastIndexOf('\n', Math.max(0, start) - 1) + 1;
  return dedentByFirstLine(md.slice(lineStart, Math.max(lineStart, end)).replace(/\s+$/, ''));
}

/** The first non-blank line's indent is removed from every line (a line with less loses all of
 *  its own), so text that starts on a nested item and ends on a shallower one keeps its levels.
 *  Lines are joined with '\n'. */
export function dedentByFirstLine(text: string): string {
  const lines = text.split(/\r?\n/);
  const first = lines.find((l) => l.trim());
  const base = first === undefined ? 0 : indentWidth(first);
  if (base === 0) return lines.join('\n');
  return lines.map((l) => (l.trim() ? dropIndent(l, base) : '')).join('\n');
}

/** Where a list item's own text ends: before its first child block that is picked on its own
 *  (a nested list, code block, table, quote or details), if it has one. */
export function ownEnd(start: number, end: number, childStarts: ReadonlyArray<number | null | undefined>): number {
  let cut = end;
  for (const s of childStarts) {
    if (typeof s === 'number' && s > start && s < cut) cut = s;
  }
  return cut;
}
