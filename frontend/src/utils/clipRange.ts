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
