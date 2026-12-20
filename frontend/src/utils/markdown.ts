import type { InsertMode, TocItem } from '../types';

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

    const match = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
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

export function findSurroundingContext(markdown: string, selectedText: string, radius = 700): string {
  const idx = markdown.indexOf(selectedText);
  if (idx === -1) {
    return markdown.slice(0, radius * 2);
  }
  const start = Math.max(0, idx - radius);
  const end = Math.min(markdown.length, idx + selectedText.length + radius);
  return markdown.slice(start, end);
}

/**
 * Inserts a follow-up answer into the Markdown document either:
 * - immediately below the paragraph containing `selectedText` (as `<details>` or blockquote callout)
 * - or as a standard Markdown footnote (`[^N]` after the selected phrase + `[^N]: ...` at the bottom)
 */
export function applyFollowUpToMarkdown(
  markdown: string,
  selectedText: string,
  question: string,
  answer: string,
  mode: InsertMode
): { updatedMarkdown: string; footnoteNumber?: number } {
  const cleanAnswer = answer.trim();
  const cleanSelected = selectedText.trim();

  if (mode === 'footnote') {
    const num = getNextFootnoteNumber(markdown);
    const refTag = `[^${num}]`;
    const singleLineOrIndented = cleanAnswer
      .split(/\r?\n/)
      .map((line, i) => (i === 0 ? line : `    ${line}`))
      .join('\n');
    const footnoteDef = `[^${num}]: **${cleanSelected}** — ${singleLineOrIndented}`;

    let updated = markdown;
    const idx = cleanSelected ? updated.indexOf(cleanSelected) : -1;
    if (idx !== -1) {
      const insertPos = idx + cleanSelected.length;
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

  // Insert below the paragraph containing selectedText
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
    block = `\n> **[추가 질문] ${summaryTitle}**\n>\n${quoted}\n`;
  }

  const idx = cleanSelected ? markdown.indexOf(cleanSelected) : -1;
  if (idx === -1) {
    return { updatedMarkdown: `${markdown.trimEnd()}\n${block}\n` };
  }

  // Find end of current paragraph (double newline or end of line)
  const afterIdx = idx + cleanSelected.length;
  const nextBlankLine = markdown.indexOf('\n\n', afterIdx);
  const nextLineEnd = markdown.indexOf('\n', afterIdx);
  const insertPos =
    nextBlankLine !== -1
      ? nextBlankLine
      : nextLineEnd !== -1
        ? nextLineEnd
        : markdown.length;

  const updated = `${markdown.slice(0, insertPos)}\n${block}${markdown.slice(insertPos)}`;
  return { updatedMarkdown: updated };
}
