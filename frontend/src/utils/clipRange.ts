/** Source text from the start of the line holding `start` to `end`, trailing space trimmed,
 *  common leading indent removed from all lines. */
export function clipSource(md: string, start: number, end: number): string {
  const lineStart = md.lastIndexOf('\n', Math.max(0, start) - 1) + 1;
  const lines = md.slice(lineStart, Math.max(lineStart, end)).replace(/\s+$/, '').split(/\r?\n/);
  let min = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    min = Math.min(min, line.length - line.replace(/^[ \t]+/, '').length);
  }
  if (!Number.isFinite(min) || min === 0) return lines.join('\n');
  return lines.map((l) => (l.trim() ? l.slice(min) : '')).join('\n');
}

/** Where a list item's own text ends: before its first nested list, if it has one. */
export function ownEnd(start: number, end: number, nestedListStart: number | null | undefined): number {
  if (typeof nestedListStart !== 'number' || nestedListStart <= start || nestedListStart >= end) return end;
  return nestedListStart;
}
