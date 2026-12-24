import {
  appendFootnoteDefinitions,
  computeFenceIds,
  findBlockEnd,
  getNextFootnoteNumber,
  renumberAnswerFootnotes,
} from './markdown.ts';
import { dedentByFirstLine } from './clipRange.ts';

export type DropSpotMode = 'child' | 'same';

export const DROP_SPOT_MARK = '<!-- mtl-drop-spot -->';
export const DROP_SPOT_SAME_MARK = '<!-- mtl-drop-spot:same -->';

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

const MARK_LINE_RE = /^ {0,3}<!-- mtl-drop-spot(?::(same))? -->\s*$/;

export function dropSpotMark(mode: DropSpotMode = 'child'): string {
  return mode === 'same' ? DROP_SPOT_SAME_MARK : DROP_SPOT_MARK;
}

export function parseMarkerMode(line: string): DropSpotMode | null {
  const m = MARK_LINE_RE.exec(line);
  if (!m) return null;
  return m[1] === 'same' ? 'same' : 'child';
}

function eol(md: string): string {
  return md.includes('\r\n') ? '\r\n' : '\n';
}

export function isMarkerLine(line: string): boolean {
  return parseMarkerMode(line) !== null;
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

/**
 * The one rule for which lines are marker lines, shared by insertion, the editor pin and the
 * preview pin (`remarkDropSpot`): the marker alone on its line, indented at most 3 spaces (4+ is
 * code or list content), and not inside a code fence or a `$$` math block.
 *
 * `forRemoval`: the lines placing, removing and stripping take out. Markers inside a `$$` block
 * count there too (an unclosed `$$` hides every later marker from finding, and that stale marker
 * must not stay in the note or reach the AI); fenced ones are code and are kept.
 */
function markerLineFlags(segs: Seg[], forRemoval = false): boolean[] {
  const lines = segs.map((s) => s.text);
  if (!lines.some((l) => l.includes('mtl-drop-spot'))) return lines.map(() => false);
  const fenceIds = computeFenceIds(lines);
  if (forRemoval) return lines.map((l, i) => fenceIds[i] === -1 && isMarkerLine(l));
  const mathIds = computeMathIds(lines, fenceIds);
  return lines.map((l, i) => fenceIds[i] === -1 && mathIds[i] === -1 && isMarkerLine(l));
}

/** remark-math's lone `$$` opener or closer line (not `$$x$$` on one line). */
export function isMathDelimiterLine(line: string): boolean {
  return MATH_OPEN_RE.test(line) || MATH_CLOSE_RE.test(line);
}

/** First marker line (see markerLineFlags): offsets of the line (without its line break). */
export function findDropSpot(md: string): { from: number; to: number } | null {
  const found = findDropSpotWithMode(md);
  return found ? { from: found.from, to: found.to } : null;
}

export function findDropSpotWithMode(md: string): { from: number; to: number; mode: DropSpotMode } | null {
  if (!md.includes('mtl-drop-spot')) return null;
  const segs = segments(md);
  const flags = markerLineFlags(segs);
  for (let i = 0; i < segs.length; i++) {
    if (!flags[i]) continue;
    const mode = parseMarkerMode(segs[i].text);
    if (mode !== null) return { from: segs[i].start, to: segs[i].start + segs[i].text.length, mode };
  }
  return null;
}

export function getDropSpotMode(md: string): DropSpotMode | null {
  return findDropSpotWithMode(md)?.mode ?? null;
}

/** 1-based line number of the first marker line, or null (for the preview's remarkDropSpot). */
export function dropSpotLineNumber(md: string): number | null {
  const spot = findDropSpot(md);
  if (!spot) return null;
  let line = 1;
  for (let i = md.indexOf('\n'); i !== -1 && i < spot.from; i = md.indexOf('\n', i + 1)) line++;
  return line;
}

export function hasDropSpot(md: string): boolean {
  return findDropSpot(md) !== null;
}

function withoutMarkers(md: string): Seg[] {
  const segs = segments(md);
  const flags = markerLineFlags(segs, true);
  return segs.filter((_s, i) => !flags[i]);
}

/** Every marker line removed, ones in `$$` too (see markerLineFlags; fenced ones are kept). For text sent to the AI. */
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

const LIST_ITEM_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
/** remark-math: a `$$` line opens a math block unless its meta holds another `$`. */
const MATH_OPEN_RE = /^ {0,3}\$\$[^$]*$/;
const MATH_CLOSE_RE = /^ {0,3}\$\$[ \t]*$/;

function isBlank(line: string): boolean {
  return line.trim() === '';
}

function indentWidth(line: string): number {
  let w = 0;
  for (const ch of line) {
    if (ch === ' ') w += 1;
    else if (ch === '\t') w += 4;
    else break;
  }
  return w;
}

/** Like computeFenceIds, for `$$` math blocks outside code fences; an unclosed one runs to the end. */
function computeMathIds(lines: string[], fenceIds: number[]): number[] {
  const ids: number[] = new Array(lines.length).fill(-1);
  let id = -1;
  let open = false;
  for (let i = 0; i < lines.length; i++) {
    if (open) {
      ids[i] = id;
      if (MATH_CLOSE_RE.test(lines[i])) open = false;
      continue;
    }
    if (fenceIds[i] === -1 && MATH_OPEN_RE.test(lines[i])) {
      id += 1;
      open = true;
      ids[i] = id;
    }
  }
  return ids;
}

/** First and last line of the block `ids[i]` belongs to, and whether it has a closing line. */
function blockRange(lines: string[], ids: number[], i: number, isClose: (first: number, last: number) => boolean) {
  let first = i;
  while (first > 0 && ids[first - 1] === ids[i]) first--;
  let last = i;
  while (last + 1 < lines.length && ids[last + 1] === ids[i]) last++;
  return { first, last, closed: last > first && isClose(first, last) };
}

function fenceCloses(lines: string[]) {
  return (first: number, last: number) => {
    const open = lines[first].match(FENCE_OPEN_RE);
    const close = lines[last].match(FENCE_CLOSE_RE);
    return Boolean(open && close && close[1][0] === open[1][0] && close[1].length >= open[1].length);
  };
}

function mathCloses(lines: string[]) {
  return (_first: number, last: number) => MATH_CLOSE_RE.test(lines[last]);
}

/** Whether line `i` belongs to a list: a list item line is reached going up without leaving the list. */
function inList(lines: string[], fenceIds: number[], i: number): boolean {
  for (let j = i; j >= 0; j--) {
    if (fenceIds[j] !== -1) {
      // Lines inside code are never list items; a fence indented under an item is stepped over.
      const r = blockRange(lines, fenceIds, j, () => true);
      if (indentWidth(lines[r.first]) < 2) return false;
      j = r.first;
      continue;
    }
    if (isBlank(lines[j])) {
      // A blank line stays inside the list only when the next line is indented or another item.
      const next = lines[j + 1];
      if (next === undefined || !(LIST_ITEM_RE.test(next) || indentWidth(next) >= 2)) return false;
      continue;
    }
    if (LIST_ITEM_RE.test(lines[j])) return true;
    if (ATX_HEADING_RE.test(lines[j]) || HR_RE.test(lines[j]) || isMarkerLine(lines[j])) return false;
  }
  return false;
}

/** Last line of the list that line `i` is in: nested items, continuation lines and loose items included. */
function listEnd(lines: string[], fenceIds: number[], i: number): number {
  let j = i;
  while (j + 1 < lines.length) {
    const next = lines[j + 1];
    if (fenceIds[j + 1] !== -1 && fenceIds[j + 1] === fenceIds[j]) {
      j++;
      continue;
    }
    if (isBlank(next)) {
      let k = j + 1;
      while (k < lines.length && isBlank(lines[k])) k++;
      if (k < lines.length && (LIST_ITEM_RE.test(lines[k]) || indentWidth(lines[k]) >= 2)) {
        j = k;
        continue;
      }
      break;
    }
    if (LIST_ITEM_RE.test(next) || indentWidth(next) >= 2) {
      j++;
      continue;
    }
    // Unindented text right below an item is a lazy continuation, unless it starts another block.
    if (
      fenceIds[j + 1] !== -1 ||
      ATX_HEADING_RE.test(next) ||
      HR_RE.test(next) ||
      BLOCKQUOTE_RE.test(next) ||
      MATH_OPEN_RE.test(next) ||
      isMarkerLine(next) ||
      /^ {0,3}</.test(next) ||
      next.includes('|')
    ) {
      break;
    }
    j++;
  }
  return j;
}

/**
 * Where a new marker line goes for a cursor on line `idx`: right below a plain paragraph line or a
 * heading, or after the end of the block holding it when a marker inside would split it (a whole
 * list, table, quote, HTML block, setext heading, fenced code or `$$` math block). A fence or math block that is never closed runs to the end
 * of the note, so the marker goes on its own line above the block's opening line instead.
 */
function dropSpotSlot(lines: string[], idx: number): { line: number; above: boolean; blankBefore?: boolean } {
  const fenceIds = computeFenceIds(lines);
  const mathIds = computeMathIds(lines, fenceIds);
  const settle = (end: number): { line: number; above: boolean } => {
    if (fenceIds[end] !== -1) {
      const r = blockRange(lines, fenceIds, end, fenceCloses(lines));
      return r.closed ? { line: r.last, above: false } : { line: r.first, above: true };
    }
    if (mathIds[end] !== -1) {
      const r = blockRange(lines, mathIds, end, mathCloses(lines));
      return r.closed ? { line: r.last, above: false } : { line: r.first, above: true };
    }
    return { line: end, above: false };
  };
  if (fenceIds[idx] !== -1 || mathIds[idx] !== -1) return settle(idx);
  if (inList(lines, fenceIds, idx)) return settle(listEnd(lines, fenceIds, idx));
  const line = lines[idx];
  if (isBlank(line) || ATX_HEADING_RE.test(line) || HR_RE.test(line)) return { line: idx, above: false };
  let top = idx;
  while (top > 0 && !isBlank(lines[top - 1]) && fenceIds[top - 1] === -1 && mathIds[top - 1] === -1) top--;
  if (/^ {0,3}</.test(lines[top])) {
    // An HTML block (e.g. <details>) runs to the next blank line and swallows a marker right below
    // it, so the marker goes after that blank line (one is added when the note ends there).
    let end = idx;
    while (end + 1 < lines.length && !isBlank(lines[end + 1])) end++;
    return end + 1 < lines.length ? { line: end + 1, above: false } : { line: end, above: false, blankBefore: true };
  }
  const isTableRow = line.includes('|') && ((idx > 0 && lines[idx - 1].includes('|')) || (idx + 1 < lines.length && lines[idx + 1].includes('|')));
  if (!isTableRow && !BLOCKQUOTE_RE.test(line)) {
    // A plain paragraph line: the marker goes right below it (the note's lines are kept as written),
    // unless the next line underlines it into a setext heading.
    const next = lines[idx + 1];
    const setext = next !== undefined && /^ {0,3}(?:=+|-+)[ \t]*$/.test(next);
    return settle(setext ? idx + 1 : idx);
  }
  let lineStart = 0;
  for (let i = 0; i < idx; i++) lineStart += lines[i].length + 1;
  const flat = lines.join('\n');
  const endOffset = findBlockEnd(flat, lineStart);
  let end = idx;
  let pos = lineStart;
  while (end + 1 < lines.length && pos + lines[end].length < endOffset) {
    pos += lines[end].length + 1;
    end++;
  }
  return settle(end);
}

interface DropSpotPlan {
  segs: Seg[];
  /** Indexes into `segs` of the lines kept (every line but the old marker lines, see markerLineFlags). */
  kept: number[];
  /** Line (an index into `kept`) the new marker goes next to; -1 when no line is kept. */
  slot: { line: number; above: boolean; blankBefore?: boolean };
}

function planDropSpot(md: string, cursor: number): DropSpotPlan {
  const segs = segments(md);
  const flags = markerLineFlags(segs, true);
  let idx = 0;
  for (let i = 0; i < segs.length; i++) {
    idx = i;
    if (cursor <= segs[i].start + segs[i].text.length) break;
  }
  // The slot is found on the note without its old marker, so an old marker never ends a block early.
  const kept: number[] = [];
  segs.forEach((_s, i) => {
    if (!flags[i]) kept.push(i);
  });
  let keptIdx = kept.findIndex((i) => i >= idx);
  if (keptIdx === -1) keptIdx = kept.length - 1;
  const lines = kept.map((i) => segs[i].text);
  const slot = keptIdx === -1 ? { line: -1, above: false } : dropSpotSlot(lines, keptIdx);
  return { segs, kept, slot };
}

/** Changes that remove all marker lines (with their line break) and add one new marker line
 *  right after the block holding `cursor` (see dropSpotSlot). */
export function placeDropSpotChanges(md: string, cursor: number, mode: DropSpotMode = 'child'): TextChange[] {
  const nl = eol(md);
  const { segs, kept, slot } = planDropSpot(md, cursor);
  const out: Seg[] = [];
  const mark: Seg = { text: dropSpotMark(mode), brk: nl, start: 0 };
  if (slot.line === -1) out.push(mark);
  kept.forEach((segIdx, k) => {
    if (k === slot.line && slot.above) out.push(mark);
    out.push(segs[segIdx]);
    if (k === slot.line && !slot.above) {
      if (slot.blankBefore) out.push({ text: '', brk: nl, start: 0 });
      out.push(mark);
    }
  });
  return diffChange(md, joinSegs(out, nl));
}

/**
 * Where `placeDropSpotChanges(md, cursor)` puts the marker line: `offset` in `md` is the start of
 * the line the marker will sit above, or `md.length` when it goes after the last line.
 * `blankBefore`: a blank line is added first (an HTML block ending the note), so the marker sits one
 * line lower. Used to draw the drop line while the pin is dragged, so it shows the snapped place
 * (after a whole list, table, fence...) rather than the line under the pointer.
 */
export function dropSpotLanding(md: string, cursor: number): { offset: number; blankBefore: boolean } {
  const { segs, kept, slot } = planDropSpot(md, cursor);
  if (slot.line === -1) return { offset: 0, blankBefore: false };
  const seg = segs[kept[slot.line]];
  const blankBefore = Boolean(slot.blankBefore);
  if (slot.above) return { offset: seg.start, blankBefore };
  return { offset: seg.brk ? seg.start + seg.text.length + seg.brk.length : md.length, blankBefore };
}

/** Changes that remove all marker lines and put one marker line at the very top of the note
 *  (offset 0), followed by the note's line break. */
export function placeDropSpotAtTopChanges(md: string, mode: DropSpotMode = 'child'): TextChange[] {
  return diffChange(md, `${dropSpotMark(mode)}${eol(md)}${stripDropSpots(md)}`);
}

function nonBlank(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) n++;
  }
  return n;
}

/**
 * Non-blank characters before `end` in `md`, not counting the marker lines placing takes out
 * (markerLineFlags' removal variant, so a stale marker inside `$$` is not counted either: it is
 * gone after the move, and counting it could make a real move look like the same place).
 */
function contentBefore(md: string, end: number): number {
  if (!md.includes('mtl-drop-spot')) return nonBlank(md.slice(0, end));
  const segs = segments(md);
  const flags = markerLineFlags(segs, true);
  let n = 0;
  for (let i = 0; i < segs.length && segs[i].start < end; i++) {
    if (!flags[i]) n += nonBlank(segs[i].text.slice(0, end - segs[i].start));
  }
  return n;
}

/**
 * Changes for dragging the pin to `target` (a document offset, or 'top'), or none when that is
 * where the pin already is: a drop onto the marker line itself, or one whose marker would only
 * swap blank lines with the current one (the same place on screen). Without a marker the pin
 * waits at the end of the note, so a drop that would put the marker after all the text is none
 * too: a tiny wobble while pressing the pin never edits the note.
 */
export function moveDropSpotChanges(md: string, target: number | 'top'): TextChange[] {
  const spot = findDropSpotWithMode(md);
  if (spot && target !== 'top' && target >= spot.from && target <= spot.to) return [];
  const mode = spot?.mode ?? 'child';
  const changes = target === 'top' ? placeDropSpotAtTopChanges(md, mode) : placeDropSpotChanges(md, target, mode);
  if (!changes.length) return changes;
  const next = applyChanges(md, changes);
  const nextSpot = findDropSpot(next);
  if (!nextSpot) return changes;
  const before = spot ? contentBefore(md, spot.from) : contentBefore(md, md.length);
  return contentBefore(next, nextSpot.from) === before ? [] : changes;
}

/** Changes that flip the first marker line between child and same heading mode. */
export function toggleDropSpotModeChanges(md: string): TextChange[] {
  const spot = findDropSpotWithMode(md);
  if (!spot) return [];
  const nextMode: DropSpotMode = spot.mode === 'same' ? 'child' : 'same';
  return [{ from: spot.from, to: spot.to, insert: dropSpotMark(nextMode) }];
}

/** Changes that remove every marker line (see markerLineFlags). */
export function removeDropSpotChanges(md: string): TextChange[] {
  return diffChange(md, stripDropSpots(md));
}

const ATX_HEADING_PARSE_RE = /^( {0,3})(#{1,6})([ \t]+.*|[ \t]*)$/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;

function isSetextTextLine(line: string): boolean {
  return (
    !isBlank(line) &&
    !ATX_HEADING_RE.test(line) &&
    !HR_RE.test(line) &&
    !BLOCKQUOTE_RE.test(line) &&
    !LIST_ITEM_RE.test(line) &&
    !isMarkerLine(line)
  );
}

/** Level (1-6) of the nearest heading above the drop spot, ignoring code fences and `$$` math blocks. */
function parentHeadingLevel(before: string): number | null {
  if (!before) return null;
  const lines = before.split(/\r?\n/);
  const fenceIds = computeFenceIds(lines);
  const mathIds = computeMathIds(lines, fenceIds);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (fenceIds[i] !== -1 || mathIds[i] !== -1) continue;
    const atx = ATX_HEADING_PARSE_RE.exec(lines[i]);
    if (atx) return atx[2].length;
    const setext = SETEXT_UNDERLINE_RE.exec(lines[i]);
    if (setext && i > 0 && fenceIds[i - 1] === -1 && mathIds[i - 1] === -1 && isSetextTextLine(lines[i - 1])) {
      return setext[1][0] === '=' ? 1 : 2;
    }
  }
  return null;
}

function headingToBold(indent: string, rawTitle: string): string {
  const title = rawTitle.trim().replace(/[ \t]+#+[ \t]*$/, '');
  if (!title) return `${indent}${rawTitle}`;
  if (/^\*\*.*\*\*$/.test(title)) return `${indent}${title}`;
  return `${indent}**${title}**`;
}

/**
 * Shifts all headings outside fences/math so the shallowest heading in `snippet` lands on
 * `targetMinLevel`. Headings pushed past H6 become bold lines so deep pastes don't flatten the TOC.
 */
export function shiftSnippetHeadings(snippet: string, targetMinLevel: number): string {
  if (!snippet) return snippet;
  const lines = snippet.split(/\r?\n/);
  const fenceIds = computeFenceIds(lines);
  const mathIds = computeMathIds(lines, fenceIds);
  type Entry =
    | { kind: 'atx'; line: number; level: number; indent: string; rest: string }
    | { kind: 'setext'; line: number; level: number; text: string };
  const headings: Entry[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (fenceIds[i] !== -1 || mathIds[i] !== -1) continue;
    const atx = ATX_HEADING_PARSE_RE.exec(lines[i]);
    if (atx) {
      headings.push({ kind: 'atx', line: i, level: atx[2].length, indent: atx[1], rest: atx[3] });
      continue;
    }
    const setext = SETEXT_UNDERLINE_RE.exec(lines[i]);
    if (setext && i > 0 && fenceIds[i - 1] === -1 && mathIds[i - 1] === -1 && isSetextTextLine(lines[i - 1])) {
      headings.push({ kind: 'setext', line: i - 1, level: setext[1][0] === '=' ? 1 : 2, text: lines[i - 1] });
    }
  }
  if (headings.length === 0) return snippet;
  const minLevel = Math.min(...headings.map((h) => h.level));
  const delta = targetMinLevel - minLevel;
  if (delta === 0) return snippet;

  const dropLines = new Set<number>();
  const out = [...lines];
  for (const h of headings) {
    const nextLevel = Math.max(1, h.level + delta);
    if (h.kind === 'atx') {
      out[h.line] =
        nextLevel <= 6
          ? `${h.indent}${'#'.repeat(nextLevel)}${h.rest}`
          : headingToBold(h.indent, h.rest);
    } else {
      const title = h.text.trim();
      out[h.line] = nextLevel <= 6 ? `${'#'.repeat(nextLevel)} ${title}` : headingToBold('', title);
      dropLines.add(h.line + 1);
    }
  }
  return out.filter((_, i) => !dropLines.has(i)).join('\n');
}

/**
 * A snippet ready to drop into a note: markers removed, leading blank lines and trailing space
 * trimmed, dedented by the first line's indent (so a nested list keeps its levels), and a code fence or
 * `$$` math block left open at the end (an answer cut off mid-way) closed, so it can't swallow the
 * rest of the note.
 */
export function tidySnippet(snippet: string): string {
  const text = dedentByFirstLine(
    stripDropSpots(snippet)
      .replace(/^(?:[ \t]*\r?\n)+/, '')
      .replace(/\s+$/, ''),
  );
  if (!text) return text;
  const lines = text.split(/\r?\n/);
  const last = lines.length - 1;
  const fenceIds = computeFenceIds(lines);
  if (fenceIds[last] !== -1) {
    const r = blockRange(lines, fenceIds, last, fenceCloses(lines));
    const open = lines[r.first].match(FENCE_OPEN_RE);
    return r.closed || !open ? text : `${text}\n${open[1]}`;
  }
  const mathIds = computeMathIds(lines, fenceIds);
  if (mathIds[last] !== -1) {
    const r = blockRange(lines, mathIds, last, mathCloses(lines));
    return r.closed ? text : `${text}\n$$`;
  }
  return text;
}

/** Puts the tidied snippet just above the drop spot with exactly one blank line before and after;
 *  shifts snippet headings relative to the nearest heading above the spot (child by default, same
 *  when marked `:same`). Without a drop spot, appends like today's handleAppendToNote. */
export function insertAtDropSpot(md: string, snippet: string): { markdown: string; usedSpot: boolean } {
  const nl = eol(md);
  const text = tidySnippet(snippet);
  const spot = findDropSpotWithMode(md);
  if (!spot) {
    const base = md.replace(/\s+$/, '');
    return { markdown: base ? `${base}${nl}${nl}${text}${nl}` : `${text}${nl}`, usedSpot: false };
  }
  // Only blank lines around the spot are trimmed; the line before keeps its own trailing spaces.
  const before = md.slice(0, spot.from).replace(/(?:\r?\n[ \t]*)+$/, '');
  const parent = parentHeadingLevel(before);
  const shifted =
    parent !== null ? shiftSnippetHeadings(text, spot.mode === 'same' ? parent : parent + 1) : text;
  const body = shifted.replace(/\r?\n/g, nl);
  const rest = md.slice(spot.from);
  const head = before ? `${before}${nl}${nl}` : '';
  return { markdown: `${head}${body}${nl}${nl}${rest}`, usedSpot: true };
}

/** A follow-up answer dropped at the spot as-is: footnotes renumbered after the note's own, definitions at the note end. */
export function applyDropSpotAnswer(md: string, answer: string): { markdown: string; usedSpot: boolean } {
  const { body, definitions } = renumberAnswerFootnotes(tidySnippet(answer),getNextFootnoteNumber(md));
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
