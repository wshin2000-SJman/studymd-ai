import { computeFenceMask } from './markdown.ts';

export const DROP_SPOT_MARK = '<!-- mtl-drop-spot -->';

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

const MARK_LINE_RE = /^\s*<!-- mtl-drop-spot -->\s*$/;

function eol(md: string): string {
  return md.includes('\r\n') ? '\r\n' : '\n';
}

function isMarkerLine(line: string): boolean {
  return MARK_LINE_RE.test(line);
}

/** First marker line outside code fences: offsets of the line (without its line break). */
export function findDropSpot(md: string): { from: number; to: number } | null {
  const lines = md.split(/\r?\n/);
  const mask = computeFenceMask(md);
  let offset = 0;
  const nlLen = eol(md).length;
  for (let i = 0; i < lines.length; i++) {
    if (!mask[i] && isMarkerLine(lines[i])) return { from: offset, to: offset + lines[i].length };
    offset += lines[i].length + nlLen;
  }
  return null;
}

export function hasDropSpot(md: string): boolean {
  return findDropSpot(md) !== null;
}

function withoutMarkers(md: string): string[] {
  const mask = computeFenceMask(md);
  return md.split(/\r?\n/).filter((l, i) => mask[i] || !isMarkerLine(l));
}

/** Every marker line removed (fenced ones kept). For text sent to the AI. */
export function stripDropSpots(md: string): string {
  return withoutMarkers(md).join(eol(md));
}

/** One minimal change turning `before` into `after` (empty when equal). */
function diffChange(before: string, after: string): TextChange[] {
  if (before === after) return [];
  let p = 0;
  const max = Math.min(before.length, after.length);
  while (p < max && before[p] === after[p]) p++;
  let s = 0;
  while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  return [{ from: p, to: before.length - s, insert: after.slice(p, after.length - s) }];
}

/** Changes that remove all marker lines (with their line break) and add one new marker line
 *  right after the line containing `cursor`; if that line is inside a fence, after the fence's closing line. */
export function placeDropSpotChanges(md: string, cursor: number): TextChange[] {
  const nl = eol(md);
  const lines = md.split(/\r?\n/);
  const mask = computeFenceMask(md);
  let idx = 0;
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    idx = i;
    if (cursor <= offset + lines[i].length) break;
    offset += lines[i].length + nl.length;
  }
  while (mask[idx] && idx + 1 < lines.length && mask[idx + 1]) idx++;
  const out: string[] = [];
  lines.forEach((l, i) => {
    if (!mask[i] && isMarkerLine(l)) return;
    out.push(l);
    if (i === idx) out.push(DROP_SPOT_MARK);
  });
  return diffChange(md, out.join(nl));
}

/** Changes that remove every marker line outside fences. */
export function removeDropSpotChanges(md: string): TextChange[] {
  return diffChange(md, stripDropSpots(md));
}

/** Puts `snippet.trim()` just above the drop spot with exactly one blank line before and after;
 *  without a drop spot, appends exactly like today's handleAppendToNote. */
export function insertAtDropSpot(md: string, snippet: string): { markdown: string; usedSpot: boolean } {
  const nl = eol(md);
  const text = snippet.trim();
  const spot = findDropSpot(md);
  if (!spot) {
    const base = md.replace(/\s+$/, '');
    return { markdown: base ? `${base}\n\n${text}\n` : `${text}\n`, usedSpot: false };
  }
  const before = md.slice(0, spot.from).replace(/\s+$/, '');
  const rest = md.slice(spot.from);
  const head = before ? `${before}${nl}${nl}` : '';
  return { markdown: `${head}${text}${nl}${nl}${rest}`, usedSpot: true };
}

export function applyChanges(md: string, changes: TextChange[]): string {
  let out = md;
  for (const c of [...changes].sort((a, b) => b.from - a.from)) {
    out = out.slice(0, c.from) + c.insert + out.slice(c.to);
  }
  return out;
}
