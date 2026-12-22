import { t } from '../i18n/index.ts';
import type { FollowUpSelection, InsertMode, TocItem } from '../types';

/* ------------------------------------------------------------------ */
/* Line helpers                                                        */
/* ------------------------------------------------------------------ */

interface LineIndex {
  lines: string[];
  /** Offset of the first character of each line. */
  starts: number[];
}

function buildLineIndex(markdown: string): LineIndex {
  const lines: string[] = [];
  const starts: number[] = [];
  const re = /\r?\n/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    lines.push(markdown.slice(last, m.index));
    starts.push(last);
    last = m.index + m[0].length;
  }
  lines.push(markdown.slice(last));
  starts.push(last);
  return { lines, starts };
}

function lineIndexAt(index: LineIndex, pos: number): number {
  let lo = 0;
  let hi = index.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (index.starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function detectEol(markdown: string): string {
  return markdown.includes('\r\n') ? '\r\n' : '\n';
}

/* ------------------------------------------------------------------ */
/* Fenced code blocks (CommonMark rules)                               */
/* ------------------------------------------------------------------ */

const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const BACKTICK = 96;
const TILDE = 126;
const HASH = 35;

/** Char code after up to 3 leading spaces (a cheap pre-check before the line regexes). */
function leadChar(line: string): number {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === 32) i++;
  return line.charCodeAt(i);
}

/**
 * For every line returns the id of the fenced code block it belongs to
 * (including the opening/closing fence lines), or -1 when outside a fence.
 * Rules: up to 3 spaces of indent, closing fence uses the same character and
 * is at least as long as the opening one, backtick fences can't have a
 * backtick in the info string, an unclosed fence runs to the end.
 */
export function computeFenceIds(lines: string[]): number[] {
  const ids: number[] = new Array(lines.length).fill(-1);
  let blockId = -1;
  let open: { char: string; len: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lead = leadChar(line);
    const fenceLike = lead === BACKTICK || lead === TILDE;
    if (open) {
      ids[i] = blockId;
      if (!fenceLike) continue;
      const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (close && close[1][0] === open.char && close[1].length >= open.len) {
        open = null;
      }
      continue;
    }
    if (!fenceLike) continue;
    const m = line.match(FENCE_OPEN_RE);
    if (m) {
      const char = m[2][0];
      if (char === '`' && m[3].includes('`')) continue;
      blockId += 1;
      open = { char, len: m[2].length };
      ids[i] = blockId;
    }
  }
  return ids;
}

export function computeFenceMask(markdown: string): boolean[] {
  return computeFenceIds(markdown.split(/\r?\n/)).map((id) => id !== -1);
}

/* ------------------------------------------------------------------ */
/* Headings / TOC                                                      */
/* ------------------------------------------------------------------ */

/** Turns heading Markdown source into the plain text a reader sees. */
export function headingPlainText(raw: string): string {
  return raw
    .replace(/\[\^[^\]]+\]/g, '') // footnote refs
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // images -> alt
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // links -> text
    .replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1') // reference links
    .replace(/<[^>]+>/g, '') // inline html tags
    .replace(/\\([\\`*_{}[\]()#+\-.!$=~|])/g, '$1') // escapes
    .replace(/[`*_~=$]/g, '') // inline markers (code, emphasis, math, highlight)
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;

// The TOC is worked out again after every pause in typing; most headings are
// unchanged, so their text and slug are remembered (bounded, cleared when full).
const headingCache = new Map<string, { text: string; slug: string }>();
const HEADING_CACHE_MAX = 5000;

function headingTextAndSlug(raw: string): { text: string; slug: string } {
  let hit = headingCache.get(raw);
  if (!hit) {
    const text = headingPlainText(raw);
    hit = { text, slug: slugifyHeading(text) };
    if (headingCache.size >= HEADING_CACHE_MAX) headingCache.clear();
    headingCache.set(raw, hit);
  }
  return hit;
}

/**
 * Top-level ATX headings only (headings inside lists/blockquotes are skipped).
 * The preview looks up heading ids by source line from this same list, so the
 * TOC and the rendered page always agree.
 */
export function extractToc(markdown: string): TocItem[] {
  const lines = markdown.split(/\r?\n/);
  const fenceIds = computeFenceIds(lines);
  const items: TocItem[] = [];
  const slugCount: Record<string, number> = {};

  for (let i = 0; i < lines.length; i++) {
    if (fenceIds[i] !== -1 || leadChar(lines[i]) !== HASH) continue;
    const match = lines[i].match(ATX_HEADING_RE);
    if (!match) continue;
    const level = match[1].length;
    const { text, slug } = headingTextAndSlug(match[2] || '');
    const baseSlug = slug || `heading-${i + 1}`;
    const count = slugCount[baseSlug] || 0;
    slugCount[baseSlug] = count + 1;
    const id = count === 0 ? baseSlug : `${baseSlug}-${count}`;
    items.push({ id, level, text, line: i + 1 });
  }
  return items;
}

/**
 * Returns `prev` when `next` lists the same headings (id, level, text, line),
 * so screens that get the TOC don't redraw while typing inside a paragraph.
 */
export function stableToc(prev: TocItem[] | null, next: TocItem[]): TocItem[] {
  if (!prev || prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (a.line !== b.line || a.level !== b.level || a.id !== b.id || a.text !== b.text) return next;
  }
  return prev;
}

/** Same characters as the regex class `\s` (and what `String.prototype.trim` removes). */
function isJsWhitespace(c: number): boolean {
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  if (c < 160) return false;
  return (
    c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 ||
    c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
  );
}

/**
 * Status-bar numbers in one pass (no copies of the note): characters without
 * whitespace and whitespace-separated words. Same results as
 * `text.replace(/\s/g, '').length` and `text.trim().split(/\s+/).length`.
 */
export function countTextStats(text: string): { charsNoSpaces: number; words: number } {
  let charsNoSpaces = 0;
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    if (isJsWhitespace(text.charCodeAt(i))) {
      inWord = false;
    } else {
      charsNoSpaces++;
      if (!inWord) {
        words++;
        inWord = true;
      }
    }
  }
  return { charsNoSpaces, words };
}

/* ------------------------------------------------------------------ */
/* Footnotes                                                           */
/* ------------------------------------------------------------------ */

export function extractFootnotes(markdown: string): Record<string, string> {
  if (!markdown.includes('[^')) return {};
  const map: Record<string, string> = {};
  const lines = markdown.split(/\r?\n/);
  const fenceIds = computeFenceIds(lines);
  let currentKey: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentKey !== null) {
      map[currentKey] = currentLines.join('\n').trim();
      currentKey = null;
      currentLines = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceIds[i] !== -1) {
      // A top-level fence ends any running footnote definition.
      flush();
      continue;
    }
    const defMatch = line.match(/^ {0,3}\[\^([^\]]+)\]:\s*(.*)$/);
    if (defMatch) {
      flush();
      currentKey = defMatch[1].trim();
      currentLines = [defMatch[2]];
    } else if (currentKey !== null) {
      if (line.startsWith('  ') || line.startsWith('\t') || line.trim() === '') {
        currentLines.push(line.replace(/^(?: {1,4}|\t)/, ''));
      } else {
        flush();
      }
    }
  }
  flush();
  return map;
}

/** Same normalisation remark-gfm uses for footnote identifiers. */
function normalizeFootnoteKey(key: string): string {
  return key.replace(/[\t\n\r ]+/g, ' ').trim().toLowerCase();
}

/**
 * Finds a footnote by the key taken from a rendered link (`#user-content-fn-<key>`),
 * which is lower-cased and URL-encoded, e.g. `[^설명]` -> `%EC%84%A4%EB%AA%85`.
 */
export function findFootnote(
  map: Record<string, string>,
  hrefKey: string
): { key: string; body: string } | null {
  let decoded = hrefKey;
  try {
    decoded = decodeURIComponent(hrefKey);
  } catch {
    // keep raw
  }
  const wanted = normalizeFootnoteKey(decoded);
  for (const [key, body] of Object.entries(map)) {
    if (normalizeFootnoteKey(key) === wanted) return { key, body };
  }
  return null;
}

export function getNextFootnoteNumber(markdown: string): number {
  const regex = /\[\^(\d+)\]/g;
  let maxNum = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    const num = parseInt(match[1], 10);
    if (!Number.isNaN(num) && num > maxNum) {
      maxNum = num;
    }
  }
  return maxNum + 1;
}

/* ------------------------------------------------------------------ */
/* Task list checkbox                                                  */
/* ------------------------------------------------------------------ */

const TASK_RE = /^((?:[ \t]*>)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+)\[([ xX])\]/;

/** Toggles the task checkbox on the given 1-based source line. Keeps CRLF. */
export function toggleTaskAtLine(markdown: string, line: number): string | null {
  const parts = markdown.split(/(\r?\n)/);
  const idx = (line - 1) * 2;
  if (line < 1 || idx >= parts.length) return null;
  const m = parts[idx].match(TASK_RE);
  if (!m) return null;
  const nextMark = m[2].toLowerCase() === 'x' ? ' ' : 'x';
  parts[idx] = `${m[1]}[${nextMark}]${parts[idx].slice(m[0].length)}`;
  return parts.join('');
}

/* ------------------------------------------------------------------ */
/* Selection -> source range                                           */
/* ------------------------------------------------------------------ */

function stripInlineMd(s: string): string {
  return s
    .replace(/[*_`~=]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Locates the [start, end] range of a selected (rendered) text in raw Markdown,
 * using surrounding prefix/suffix context to disambiguate repeated terms
 * and tolerating inline Markdown markers (**bold**, `code`, ==mark==).
 * Ignores the explicit offsets in `selection`.
 */
export function findSelectionRange(
  markdown: string,
  selection: FollowUpSelection
): { start: number; end: number } | null {
  const cleanSelected = selection.text.trim();
  if (!cleanSelected) return null;

  const candidates: { start: number; end: number }[] = [];

  let searchFrom = 0;
  while (searchFrom < markdown.length) {
    const idx = markdown.indexOf(cleanSelected, searchFrom);
    if (idx === -1) break;
    candidates.push({ start: idx, end: idx + cleanSelected.length });
    searchFrom = idx + 1;
  }

  // Markdown-tolerant search (selection spans **bold**, `code`, links, line breaks...)
  if (candidates.length === 0 && cleanSelected.length <= 400) {
    const tokens = cleanSelected.split(/\s+/).filter(Boolean).map(escapeRegExp);
    if (tokens.length > 0) {
      const pattern = tokens.join('[*_`~=\\s>\\-]{1,12}');
      try {
        const re = new RegExp(pattern, 'g');
        let m: RegExpExecArray | null;
        while ((m = re.exec(markdown)) !== null) {
          candidates.push({ start: m.index, end: m.index + m[0].length });
          if (candidates.length >= 20) break;
          if (m[0].length === 0) re.lastIndex += 1;
        }
      } catch {
        // ignore regex issues
      }
    }
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  const normPrefix = stripInlineMd(selection.prefix || '');
  const normSuffix = stripInlineMd(selection.suffix || '');

  let best = candidates[0];
  let bestScore = -1;

  for (const cand of candidates) {
    let score = 0;
    const before = stripInlineMd(markdown.slice(Math.max(0, cand.start - 80), cand.start));
    const after = stripInlineMd(markdown.slice(cand.end, Math.min(markdown.length, cand.end + 80)));

    if (normPrefix) {
      const tail = normPrefix.slice(-24);
      if (tail && before.endsWith(tail)) score += 10;
      else if (tail && before.includes(tail.slice(-12))) score += 4;
    }
    if (normSuffix) {
      const head = normSuffix.slice(0, 24);
      if (head && after.startsWith(head)) score += 10;
      else if (head && after.includes(head.slice(0, 12))) score += 4;
    }

    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  return best;
}

export interface SourceBlock {
  start: number;
  end: number;
}

/**
 * Maps a rendered selection to source offsets using the source ranges of the
 * block(s) where the selection starts and ends (taken from the preview's
 * data-src-start/end attributes). Searches only inside those blocks, so a
 * repeated word elsewhere in the note can never be picked.
 */
export function resolveSelectionInBlocks(
  markdown: string,
  startBlock: SourceBlock,
  endBlock: SourceBlock,
  selection: FollowUpSelection
): { start: number; end: number } {
  const clamp = (n: number) => Math.max(0, Math.min(markdown.length, n));
  const sb = { start: clamp(startBlock.start), end: clamp(startBlock.end) };
  const eb = { start: clamp(endBlock.start), end: clamp(endBlock.end) };
  const text = selection.text.trim();

  if (sb.start === eb.start && sb.end === eb.end) {
    const local = findSelectionRange(markdown.slice(sb.start, sb.end), selection);
    if (local) return { start: sb.start + local.start, end: sb.start + local.end };
    return { start: sb.start, end: sb.end };
  }

  const textLines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const firstLine = textLines[0] || text;
  const lastLine = textLines[textLines.length - 1] || text;

  let start = sb.start;
  const first = findSelectionRange(markdown.slice(sb.start, sb.end), {
    text: firstLine,
    prefix: selection.prefix,
  });
  if (first) start = sb.start + first.start;

  let end = eb.end;
  const last = findSelectionRange(markdown.slice(eb.start, eb.end), {
    text: lastLine,
    suffix: selection.suffix,
  });
  if (last) end = eb.start + last.end;

  if (end < start) end = Math.max(start, eb.end);
  return { start, end };
}

/** Uses the explicit offsets when they still match the note, otherwise searches. */
export function locateSelection(
  markdown: string,
  selection: FollowUpSelection
): { start: number; end: number } | null {
  const { start, end, sourceSlice } = selection;
  if (
    typeof start === 'number' &&
    typeof end === 'number' &&
    start >= 0 &&
    end >= start &&
    end <= markdown.length &&
    (sourceSlice === undefined || markdown.slice(start, end) === sourceSlice)
  ) {
    return { start, end };
  }
  return findSelectionRange(markdown, selection);
}

export function findSurroundingContext(
  markdown: string,
  selection: FollowUpSelection,
  radius = 700
): string {
  const range = locateSelection(markdown, selection);
  if (!range) {
    return markdown.slice(0, radius * 2);
  }
  const start = Math.max(0, range.start - radius);
  const end = Math.min(markdown.length, range.end + radius);
  return markdown.slice(start, end);
}

/* ------------------------------------------------------------------ */
/* Block boundaries                                                    */
/* ------------------------------------------------------------------ */

const LIST_ITEM_RE = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
const BLOCKQUOTE_RE = /^ {0,3}>/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

function isBlank(line: string): boolean {
  return line.trim() === '';
}

function indentWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += ch === '\t' ? 4 : 1;
  return w;
}

/**
 * Returns the offset at the end (before the line break) of the block that
 * contains `pos`: a paragraph stops at a blank line, heading, fence, list item,
 * blockquote or rule; a list item stops before the next sibling item; a table,
 * blockquote or fenced code block is kept whole. Never returns a point inside
 * a fenced code block.
 */
export function findBlockEnd(markdown: string, pos: number): number {
  const index = buildLineIndex(markdown);
  const { lines, starts } = index;
  const fenceIds = computeFenceIds(lines);
  const clampPos = Math.max(0, Math.min(markdown.length, pos));
  let i = lineIndexAt(index, clampPos);
  const lineEnd = (n: number) => starts[n] + lines[n].length;

  if (fenceIds[i] !== -1) {
    const id = fenceIds[i];
    while (i + 1 < lines.length && fenceIds[i + 1] === id) i += 1;
    return lineEnd(i);
  }

  const line = lines[i];
  if (isBlank(line) || ATX_HEADING_RE.test(line) || HR_RE.test(line)) {
    return lineEnd(i);
  }

  const stopsParagraph = (n: number) =>
    isBlank(lines[n]) ||
    fenceIds[n] !== -1 ||
    ATX_HEADING_RE.test(lines[n]) ||
    HR_RE.test(lines[n]) ||
    LIST_ITEM_RE.test(lines[n]) ||
    BLOCKQUOTE_RE.test(lines[n]) ||
    /^ {0,3}<\/?(details|summary|div)\b/i.test(lines[n]);

  if (BLOCKQUOTE_RE.test(line)) {
    while (i + 1 < lines.length && BLOCKQUOTE_RE.test(lines[i + 1]) && fenceIds[i + 1] === -1) {
      i += 1;
    }
    return lineEnd(i);
  }

  if (line.includes('|')) {
    const isRow = (n: number) =>
      !isBlank(lines[n]) && fenceIds[n] === -1 && lines[n].includes('|');
    const prevIsRow = i > 0 && isRow(i - 1);
    const nextIsRow = i + 1 < lines.length && isRow(i + 1);
    if (prevIsRow || nextIsRow) {
      while (i + 1 < lines.length && isRow(i + 1)) i += 1;
      return lineEnd(i);
    }
  }

  const listMatch = line.match(LIST_ITEM_RE);
  if (listMatch) {
    const itemIndent = indentWidth(listMatch[1]);
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (isBlank(next) || fenceIds[i + 1] !== -1 || ATX_HEADING_RE.test(next)) break;
      const nm = next.match(LIST_ITEM_RE);
      if (nm && indentWidth(nm[1]) <= itemIndent) break;
      if (nm) break; // nested item: stop before it, keeps insertion right below the selected item
      i += 1;
    }
    return lineEnd(i);
  }

  while (i + 1 < lines.length && !stopsParagraph(i + 1)) i += 1;
  return lineEnd(i);
}

/**
 * Inserts `text` as its own block at `pos` (which should be a line end),
 * making sure there is exactly one blank line before and after it.
 */
export function insertBlockAt(markdown: string, pos: number, text: string): string {
  const eol = detectEol(markdown);
  const body = text.replace(/\r?\n/g, eol).replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, '');
  const before = markdown.slice(0, pos).replace(/(?:[ \t]*\r?\n)+$/, '');
  const after = markdown.slice(pos).replace(/^(?:[ \t]*\r?\n)+/, '');
  const head = before ? `${before}${eol}${eol}` : '';
  const tail = after ? `${eol}${eol}${after}` : eol;
  return `${head}${body}${tail}`;
}

/* ------------------------------------------------------------------ */
/* Follow-up answer formatting                                         */
/* ------------------------------------------------------------------ */

/**
 * Renames footnotes the AI wrote inside its answer to fresh numbers starting at
 * `firstNumber`, and pulls their definitions out so they can be placed at the
 * end of the note (nested definitions don't render).
 */
export function renumberAnswerFootnotes(
  answer: string,
  firstNumber: number
): { body: string; definitions: string[]; nextNumber: number } {
  if (!answer.includes('[^')) return { body: answer, definitions: [], nextNumber: firstNumber };
  const mapping = new Map<string, number>();
  let next = firstNumber;
  const numberFor = (label: string) => {
    const key = normalizeFootnoteKey(label);
    let n = mapping.get(key);
    if (n === undefined) {
      n = next++;
      mapping.set(key, n);
    }
    return n;
  };

  const lines = answer.split(/\r?\n/);
  const fenceIds = computeFenceIds(lines);
  const bodyLines: string[] = [];
  const defs: { num: number; lines: string[] }[] = [];
  let current: { num: number; lines: string[] } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceIds[i] !== -1) {
      current = null;
      bodyLines.push(line);
      continue;
    }
    const def = line.match(/^ {0,3}\[\^([^\]]+)\]:[ \t]*(.*)$/);
    if (def) {
      current = { num: numberFor(def[1]), lines: [def[2]] };
      defs.push(current);
      continue;
    }
    if (current && (isBlank(line) || /^( {2,}|\t)/.test(line))) {
      current.lines.push(line.replace(/^(?: {1,4}|\t)/, ''));
      continue;
    }
    current = null;
    bodyLines.push(line);
  }

  const renameRefs = (s: string) =>
    s.replace(/\[\^([^\]]+)\](?!:)/g, (_m, label: string) => `[^${numberFor(label)}]`);

  const bodyFence = computeFenceIds(bodyLines);
  const body = bodyLines
    .map((l, i) => (bodyFence[i] !== -1 ? l : renameRefs(l)))
    .join('\n')
    .trim();
  const definitions = defs.map((d) => {
    const text = d.lines.join('\n').trim();
    return formatFootnoteDefinition(String(d.num), renameRefs(text));
  });
  return { body, definitions, nextNumber: next };
}

const BLOCK_START_RE = /^(?: {0,3}(?:#{1,6}[ \t]|>|```|~~~|\|)|[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]|\s*\$\$)/;

/**
 * Builds `[^label]: lead body` where every continuation line is indented by 4
 * spaces. If the body starts with a block (list, heading, fence, quote, table)
 * it starts on the next line so the block isn't broken.
 */
export function formatFootnoteDefinition(label: string, body: string, lead = ''): string {
  const lines = body.trim().split(/\r?\n/);
  const indent = (l: string) => (l.trim() === '' ? '' : `    ${l}`);
  const startsWithBlock = BLOCK_START_RE.test(lines[0] || '');
  if (startsWithBlock || (lead && !lines[0])) {
    const head = lead ? `[^${label}]: ${lead}` : `[^${label}]:`;
    return [head, '', ...lines.map(indent)].join('\n').replace(/\n{3,}/g, '\n\n');
  }
  const first = lead ? `${lead} ${lines[0]}` : lines[0];
  return [`[^${label}]: ${first}`, ...lines.slice(1).map(indent)].join('\n');
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

export function appendFootnoteDefinitions(markdown: string, defs: string[]): string {
  if (defs.length === 0) return markdown;
  const eol = detectEol(markdown);
  const trimmed = markdown.replace(/\s+$/, '');
  const hasAnyFootnoteDef = /(^|\n) {0,3}\[\^[^\]]+\]:/.test(trimmed);
  const joined = defs.join('\n\n').replace(/\n/g, eol);
  if (hasAnyFootnoteDef) return `${trimmed}${eol}${eol}${joined}${eol}`;
  const sep = trimmed ? `${trimmed}${eol}${eol}---${eol}${eol}` : '';
  return `${sep}${joined}${eol}`;
}

/** Moves a footnote insertion point out of inline code, inline math and link text/URL. */
function adjustFootnoteInsertPos(markdown: string, pos: number): number {
  const index = buildLineIndex(markdown);
  const li = lineIndexAt(index, pos);
  const lineStart = index.starts[li];
  const lineEnd = lineStart + index.lines[li].length;
  let p = pos;

  const countUnescaped = (s: string, ch: string) => {
    let n = 0;
    for (let k = 0; k < s.length; k++) if (s[k] === ch && s[k - 1] !== '\\') n += 1;
    return n;
  };
  for (const ch of ['`', '$']) {
    const before = markdown.slice(lineStart, p);
    if (countUnescaped(before, ch) % 2 === 1) {
      const close = markdown.indexOf(ch, p);
      if (close !== -1 && close < lineEnd) {
        p = close;
        while (p < lineEnd && markdown[p] === ch) p += 1;
      }
    }
  }

  // Inside link text: "[some te|xt](url)" -> after ")"
  const rest = markdown.slice(p, lineEnd);
  const before = markdown.slice(lineStart, p);
  if (before.lastIndexOf('[') > before.lastIndexOf(']')) {
    const m = rest.match(/^[^\[\]]*\]\([^)]*\)/);
    if (m) p += m[0].length;
  }

  while (p < lineEnd && /[*_~=]/.test(markdown[p])) p += 1;
  return p;
}

interface ApplyFollowUpResult {
  updatedMarkdown: string;
  footnoteNumber?: number;
  /** false when the selected text couldn't be found (nothing changed unless appendIfNotFound). */
  located: boolean;
}

/**
 * Inserts a follow-up answer into the note either:
 * - right below the block containing the selection (`<details>` or callout)
 * - or as a footnote (`[^N]` after the selected phrase + `[^N]: ...` at the end)
 * When the selection can't be found the note is returned unchanged with
 * `located: false`, unless `appendIfNotFound` is set (explicit user choice).
 */
export function applyFollowUpToMarkdown(
  markdown: string,
  selection: FollowUpSelection,
  question: string,
  answer: string,
  mode: InsertMode,
  options: { appendIfNotFound?: boolean } = {}
): ApplyFollowUpResult {
  const cleanSelected = oneLine(selection.text);
  const range = locateSelection(markdown, selection);
  if (!range && !options.appendIfNotFound) {
    return { updatedMarkdown: markdown, located: false };
  }
  if (mode === 'footnote') {
    const num = getNextFootnoteNumber(markdown);
    const refTag = `[^${num}]`;
    const { body, definitions } = renumberAnswerFootnotes(answer.trim(), num + 1);
    const footnoteDef = formatFootnoteDefinition(String(num), body, `**${cleanSelected}** —`);

    let updated: string;
    if (range) {
      const lines = markdown.split(/\r?\n/);
      const fenceIds = computeFenceIds(lines);
      const index = buildLineIndex(markdown);
      const li = lineIndexAt(index, range.end);
      if (fenceIds[li] !== -1) {
        // Never inside a code block: put the reference right after the block.
        const blockEnd = findBlockEnd(markdown, range.end);
        updated = insertBlockAt(markdown, blockEnd, refTag);
      } else {
        const insertPos = adjustFootnoteInsertPos(markdown, range.end);
        updated = `${markdown.slice(0, insertPos)}${refTag}${markdown.slice(insertPos)}`;
      }
    } else {
      // Text not found: add the reference as its own paragraph at the end, so it
      // can never break a closing code fence or a table row.
      updated = insertBlockAt(markdown, markdown.length, refTag);
    }
    updated = appendFootnoteDefinitions(updated, [footnoteDef, ...definitions]);
    return { updatedMarkdown: updated, footnoteNumber: num, located: Boolean(range) };
  }

  const { body, definitions } = renumberAnswerFootnotes(
    answer.trim(),
    getNextFootnoteNumber(markdown)
  );
  const q = oneLine(question);
  const summaryTitle = q
    ? `${cleanSelected.slice(0, 40)}${cleanSelected.length > 40 ? '...' : ''} — ${q}`
    : `${cleanSelected.slice(0, 50)}${t().followUpSummarySuffix}`;

  let block: string;
  if (mode === 'below_details') {
    block = `<details open>\n<summary><strong>💡 ${escapeHtml(summaryTitle)}</strong></summary>\n\n${body}\n\n</details>`;
  } else {
    const quoted = body
      .split(/\r?\n/)
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
    block = `> [!note] ${summaryTitle}\n${quoted}`;
  }

  let updated: string;
  if (!range) {
    updated = insertBlockAt(markdown, markdown.length, block);
  } else {
    const blockEnd = findBlockEnd(markdown, range.end);
    updated = insertBlockAt(markdown, blockEnd, block);
  }
  updated = appendFootnoteDefinitions(updated, definitions);
  return { updatedMarkdown: updated, located: Boolean(range) };
}

/* ------------------------------------------------------------------ */
/* Remote images                                                       */
/* ------------------------------------------------------------------ */

/**
 * Which heavy rendering add-ons a note needs, so they load only then:
 * KaTeX for `$…$` / `$$…$$` math, highlight.js for fenced code that names a language
 * (highlighting runs with `detect: false`, so unlabeled code is never colored).
 * Errs toward loading: a stray `$` costs only a download, never a wrong render.
 */
export function markdownExtrasNeeded(markdown: string): { math: boolean; code: boolean } {
  return {
    math: markdown.includes('$'),
    // Any indent, and fences inside quotes (`> ```js`) or list items (`- ```bash`) count too.
    code: /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?[ \t>]*(?:`{3,}|~{3,})[ \t]*[^\s`~]/m.test(markdown),
  };
}

/** True for images that would be loaded from another computer on the internet. */
export function isRemoteUrl(src: string | undefined | null): boolean {
  if (!src) return false;
  return /^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(src.trim()) && !/^(?:blob|data):/i.test(src.trim());
}

export function remoteHost(src: string): string {
  try {
    return new URL(src, 'http://localhost').host || src;
  } catch {
    return src;
  }
}
