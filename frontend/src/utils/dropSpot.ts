import {
  appendFootnoteDefinitions,
  computeFenceIds,
  computeFenceMask,
  getNextFootnoteNumber,
  renumberAnswerFootnotes,
} from './markdown.ts';

export const DROP_SPOT_MARK = '<!-- mtl-drop-spot -->';

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

const MARK_LINE_RE = /^ {0,3}<!-- mtl-drop-spot -->\s*$/;

function eol(md: string): string {
  return md.includes('\r\n') ? '\r\n' : '\n';
}

export function isMarkerLine(line: string): boolean {
  return MARK_LINE_RE.test(line);
}

interface Seg {
  text: string;
  /** The line's own break ('' for the last line). */
  brk: string;
  start: number;
}

function segments(md: string): Seg[] {
  const segs: Seg[] = [];
  const re = /\r?\n/g;
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md))) {
    segs.push({ text: md.slice(pos, m.index), brk: m[0], start: pos });
    pos = m.index + m[0].length;
  }
  segs.push({ text: md.slice(pos), brk: '', start: pos });
  return segs;
}

function joinSegs(segs: Seg[], nl: string): string {
  return segs.map((s, i) => (i < segs.length - 1 ? s.text + (s.brk || nl) : s.text)).join('');
}

/** First marker line outside code fences: offsets of the line (without its line break). */
export function findDropSpot(md: string): { from: number; to: number } | null {
  if (!md.includes('mtl-drop-spot')) return null;
  const segs = segments(md);
  const mask = computeFenceMask(md);
  for (let i = 0; i < segs.length; i++) {
    if (!mask[i] && isMarkerLine(segs[i].text)) return { from: segs[i].start, to: segs[i].start + segs[i].text.length };
  }
  return null;
}

export function hasDropSpot(md: string): boolean {
  return findDropSpot(md) !== null;
}

function withoutMarkers(md: string): Seg[] {
  const mask = computeFenceMask(md);
  return segments(md).filter((s, i) => mask[i] || !isMarkerLine(s.text));
}

/** Every marker line removed (fenced ones kept). For text sent to the AI. */
export function stripDropSpots(md: string): string {
  if (!md.includes('mtl-drop-spot')) return md;
  return joinSegs(withoutMarkers(md), eol(md));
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
  const segs = segments(md);
  const mask = computeFenceMask(md);
  const ids = computeFenceIds(md.split(/\r?\n/));
  let idx = 0;
  for (let i = 0; i < segs.length; i++) {
    idx = i;
    if (cursor <= segs[i].start + segs[i].text.length) break;
  }
  if (mask[idx]) {
    while (idx + 1 < segs.length && ids[idx + 1] === ids[idx]) idx++;
  }
  const out: Seg[] = [];
  segs.forEach((s, i) => {
    if (!mask[i] && isMarkerLine(s.text)) return;
    out.push(s);
    if (i === idx) out.push({ text: DROP_SPOT_MARK, brk: nl, start: 0 });
  });
  return diffChange(md, joinSegs(out, nl));
}

/** Changes that remove every marker line outside fences. */
export function removeDropSpotChanges(md: string): TextChange[] {
  return diffChange(md, stripDropSpots(md));
}

/** Puts `snippet.trim()` just above the drop spot with exactly one blank line before and after;
 *  without a drop spot, appends exactly like today's handleAppendToNote. */
export function insertAtDropSpot(md: string, snippet: string): { markdown: string; usedSpot: boolean } {
  const nl = eol(md);
  const text = stripDropSpots(snippet).trim();
  const spot = findDropSpot(md);
  if (!spot) {
    const base = md.replace(/\s+$/, '');
    return { markdown: base ? `${base}${nl}${nl}${text}${nl}` : `${text}${nl}`, usedSpot: false };
  }
  // Only blank lines around the spot are trimmed; the line before keeps its own trailing spaces.
  const body = text.replace(/\r?\n/g, nl);
  const before = md.slice(0, spot.from).replace(/(?:\r?\n[ \t]*)+$/, '');
  const rest = md.slice(spot.from);
  const head = before ? `${before}${nl}${nl}` : '';
  return { markdown: `${head}${body}${nl}${nl}${rest}`, usedSpot: true };
}

/** A follow-up answer dropped at the spot as-is: footnotes renumbered after the note's own, definitions at the note end. */
export function applyDropSpotAnswer(md: string, answer: string): { markdown: string; usedSpot: boolean } {
  const { body, definitions } = renumberAnswerFootnotes(stripDropSpots(answer).trim(), getNextFootnoteNumber(md));
  const res = insertAtDropSpot(md, body);
  return { markdown: appendFootnoteDefinitions(res.markdown, definitions), usedSpot: res.usedSpot };
}

export function applyChanges(md: string, changes: TextChange[]): string {
  let out = md;
  for (const c of [...changes].sort((a, b) => b.from - a.from)) {
    out = out.slice(0, c.from) + c.insert + out.slice(c.to);
  }
  return out;
}
