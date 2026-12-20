import type { FollowUpSelection, InsertMode, TocItem } from '../types';

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

export function extractToc(markdown: string): TocItem[] {
  const lines = markdown.split(/\r?\n/);
  const items: TocItem[] = [];
  let inCodeFence = false;
  const slugCount: Record<string, number> = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (match) {
      const level = match[1].length;
      const rawText = match[2].replace(/\[\^\d+\]/g, '').trim();
      const baseSlug = slugifyHeading(rawText) || `heading-${i + 1}`;
      const count = slugCount[baseSlug] || 0;
      slugCount[baseSlug] = count + 1;
      const id = count === 0 ? baseSlug : `${baseSlug}-${count}`;
      items.push({ id, level, text: rawText, line: i + 1 });
    }
  }
  return items;
}

export function extractFootnotes(markdown: string): Record<string, string> {
  if (!markdown.includes('[^')) return {};
  const map: Record<string, string> = {};
  const lines = markdown.split(/\r?\n/);
  let currentKey: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentKey !== null) {
      map[currentKey] = currentLines.join('\n').trim();
      currentKey = null;
      currentLines = [];
    }
  };

  for (const line of lines) {
    const defMatch = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/);
    if (defMatch) {
      flush();
      currentKey = defMatch[1].trim();
      currentLines = [defMatch[2]];
    } else if (currentKey !== null) {
      if (line.startsWith('  ') || line.startsWith('\t') || line.trim() === '') {
        currentLines.push(line.replace(/^ {1,4}|\t/, ''));
      } else {
        flush();
      }
    }
  }
  flush();
  return map;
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
 * Locates the exact [start, end] range of a user's selection in raw Markdown,
 * using surrounding prefix/suffix context to disambiguate repeated terms
 * and tolerating inline Markdown markers (**bold**, `code`, ==mark==).
 */
export function findSelectionRange(
  markdown: string,
  selection: FollowUpSelection
): { start: number; end: number } | null {
  const cleanSelected = selection.text.trim();
  if (!cleanSelected) return null;

  const candidates: { start: number; end: number }[] = [];

  // 1. Collect all exact matches
  let searchFrom = 0;
  while (searchFrom < markdown.length) {
    const idx = markdown.indexOf(cleanSelected, searchFrom);
    if (idx === -1) break;
    candidates.push({ start: idx, end: idx + cleanSelected.length });
    searchFrom = idx + 1;
  }

  // 2. If no exact match (e.g. selection spans **bold** or `code`), build a Markdown-tolerant regex
  if (candidates.length === 0 && cleanSelected.length <= 240) {
    const tokens = cleanSelected.split(/\s+/).filter(Boolean).map(escapeRegExp);
    if (tokens.length > 0) {
      const pattern = tokens.join('[*_`~=\\s]{1,8}');
      try {
        const re = new RegExp(pattern, 'g');
        let m: RegExpExecArray | null;
        while ((m = re.exec(markdown)) !== null) {
          candidates.push({ start: m.index, end: m.index + m[0].length });
          if (candidates.length >= 20) break;
        }
      } catch {
        // ignore regex issues
      }
    }
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  // Disambiguate using prefix/suffix context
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

export function findSurroundingContext(
  markdown: string,
  selection: FollowUpSelection,
  radius = 700
): string {
  const range = findSelectionRange(markdown, selection);
  if (!range) {
    return markdown.slice(0, radius * 2);
  }
  const start = Math.max(0, range.start - radius);
  const end = Math.min(markdown.length, range.end + radius);
  return markdown.slice(start, end);
}

/**
 * Inserts a follow-up answer into the Markdown document either:
 * - immediately below the paragraph containing the selection (as `<details>` or blockquote callout)
 * - or as a standard Markdown footnote (`[^N]` after the selected phrase + `[^N]: ...` at the bottom)
 */
export function applyFollowUpToMarkdown(
  markdown: string,
  selection: FollowUpSelection,
  question: string,
  answer: string,
  mode: InsertMode
): { updatedMarkdown: string; footnoteNumber?: number } {
  const cleanAnswer = answer.trim();
  const cleanSelected = selection.text.trim();
  const range = findSelectionRange(markdown, selection);

  if (mode === 'footnote') {
    const num = getNextFootnoteNumber(markdown);
    const refTag = `[^${num}]`;
    const singleLineOrIndented = cleanAnswer
      .split(/\r?\n/)
      .map((line, i) => (i === 0 ? line : `    ${line}`))
      .join('\n');
    const footnoteDef = `[^${num}]: **${cleanSelected}** — ${singleLineOrIndented}`;

    let updated = markdown;
    if (range) {
      // Advance past closing inline formatting markers (**, *, `, ==) if right after range.end
      let insertPos = range.end;
      while (insertPos < updated.length && /[*_`~=]/.test(updated[insertPos])) {
        insertPos += 1;
      }
      updated = `${updated.slice(0, insertPos)}${refTag}${updated.slice(insertPos)}`;
    } else {
      updated = `${updated.trimEnd()} ${refTag}`;
    }

    const trimmed = updated.trimEnd();
    const hasDivider = /\n---\s*\n(?:\[\^\d+\]:[\s\S]*)$/.test(trimmed);
    const hasAnyFootnoteDef = /\n\[\^\d+\]:/.test(trimmed);

    if (hasDivider || hasAnyFootnoteDef) {
      updated = `${trimmed}\n\n${footnoteDef}\n`;
    } else {
      updated = `${trimmed}\n\n---\n\n${footnoteDef}\n`;
    }
    return { updatedMarkdown: updated, footnoteNumber: num };
  }

  const escapeHtml = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  let block = '';
  const summaryTitle = question.trim()
    ? `${cleanSelected.slice(0, 40)}${cleanSelected.length > 40 ? '...' : ''} — ${question.trim()}`
    : `${cleanSelected.slice(0, 50)} 추가 설명`;

  if (mode === 'below_details') {
    block = `\n<details open>\n<summary><strong>💡 ${escapeHtml(summaryTitle)}</strong></summary>\n\n${cleanAnswer}\n\n</details>\n`;
  } else {
    const quoted = cleanAnswer
      .split(/\r?\n/)
      .map((line) => `> ${line}`)
      .join('\n');
    block = `\n> [!note] ${summaryTitle}\n${quoted}\n`;
  }

  if (!range) {
    return { updatedMarkdown: `${markdown.trimEnd()}\n${block}\n` };
  }

  const afterIdx = range.end;
  const tail = markdown.slice(afterIdx);
  const blankMatch = /\r?\n\r?\n/.exec(tail);
  const lineMatch = /\r?\n/.exec(tail);
  const insertPos =
    blankMatch !== null
      ? afterIdx + blankMatch.index
      : lineMatch !== null
        ? afterIdx + lineMatch.index
        : markdown.length;

  const updated = `${markdown.slice(0, insertPos)}\n${block}${markdown.slice(insertPos)}`;
  return { updatedMarkdown: updated };
}
