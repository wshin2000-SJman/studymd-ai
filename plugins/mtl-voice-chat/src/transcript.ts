import { str } from './i18n.ts';
import type { Lang } from './i18n.ts';

export type Turn = { role: 'me' | 'ai'; text: string; cut?: boolean };

/** The summary could not be made (a distinct value, so a model answer of "failed" is still text). */
export type SummaryFailed = { readonly failed: true };
export const SUMMARY_FAILED: SummaryFailed = Object.freeze({ failed: true as const });
/** Summary section: text, failed, or none yet. */
export type Summary = string | SummaryFailed | null;

const p2 = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

export function noteTitle(d: Date, lang: Lang): string {
  return `${ymd(d)} ${p2(d.getHours())}:${p2(d.getMinutes())} ${str(lang, 'title')}`;
}

export function noteFileName(d: Date, lang: Lang, n: number): string {
  const suffix = n > 1 ? `_${n}` : '';
  return `${ymd(d)}_${p2(d.getHours())}${p2(d.getMinutes())}_${str(lang, 'titleFile')}${suffix}.md`;
}

export function defaultFolder(lang: Lang): string {
  return str(lang, 'folder');
}

export function renderNote(
  title: string,
  turns: Turn[],
  lang: Lang,
  summary: Summary,
): string {
  const parts = [`# ${title}`];
  for (const t of turns) {
    const label = t.role === 'me' ? str(lang, 'me') : str(lang, 'ai');
    parts.push(`**${label}**: ${t.text}${t.cut ? str(lang, 'cut') : ''}`);
  }
  if (summary !== null) {
    const body = typeof summary === 'string' ? summary.trim() : str(lang, 'summaryFailed');
    parts.push(`## ${str(lang, 'summary')}\n\n${body}`);
  }
  return parts.join('\n\n') + '\n';
}

export function summaryPrompt(lang: Lang): string {
  if (lang === 'ko') {
    return [
      '위 대화를 정리해 주세요. 아래 두 섹션만, 정확히 이 제목으로, 한국어로 쓰세요. 다른 말은 덧붙이지 마세요.',
      '',
      '### 핵심 아이디어',
      '- (핵심 내용을 글머리 기호로)',
      '',
      '### 할 일',
      '- (해야 할 일을 글머리 기호로. 없으면 "- 없음")',
    ].join('\n');
  }
  return [
    'Summarize the conversation above. Write only the two sections below, with exactly these headings, in English. Add nothing else.',
    '',
    '### Key ideas',
    '- (the main points as bullets)',
    '',
    '### To-dos',
    '- (action items as bullets; if none, "- None")',
  ].join('\n');
}

/** The server keeps the last 100 messages; above this many, the summary input is sent as one transcript. */
export const SUMMARY_MAX_MESSAGES = 98;
/** The server's per-message size limit (llm.rs MAX_MESSAGE_BYTES). */
export const MAX_MESSAGE_BYTES = 50_000;

const utf8Len = (s: string) => new TextEncoder().encode(s).length;

/** The end of `text` that fits in `maxBytes` (UTF-8), never splitting a character. */
function keepEnd(text: string, maxBytes: number): string {
  const chars = Array.from(text);
  let bytes = 0;
  let i = chars.length;
  while (i > 0) {
    const b = utf8Len(chars[i - 1]);
    if (bytes + b > maxBytes) break;
    bytes += b;
    i--;
  }
  return chars.slice(i).join('');
}

/**
 * The whole conversation as one message for the summary, at most `maxBytes` (UTF-8).
 * When too long, the end is kept and a marker says the beginning was left out.
 */
export function transcriptMessage(turns: Turn[], lang: Lang, maxBytes = MAX_MESSAGE_BYTES): string {
  const full = turns
    .map((t) => `${t.role === 'me' ? str(lang, 'me') : str(lang, 'ai')}: ${t.text}${t.cut ? str(lang, 'cut') : ''}`)
    .join('\n\n');
  if (utf8Len(full) <= maxBytes) return full;
  const marker = `${str(lang, 'omitted')}\n\n`;
  return marker + keepEnd(full, maxBytes - utf8Len(marker)).trimStart();
}
