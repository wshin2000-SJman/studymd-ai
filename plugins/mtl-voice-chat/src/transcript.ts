import { str } from './i18n.ts';
import type { Lang } from './i18n.ts';

export type Turn = { role: 'me' | 'ai'; text: string; cut?: boolean };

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
  summary: string | null | 'failed',
): string {
  const parts = [`# ${title}`];
  for (const t of turns) {
    const label = t.role === 'me' ? str(lang, 'me') : str(lang, 'ai');
    parts.push(`**${label}**: ${t.text}${t.cut ? str(lang, 'cut') : ''}`);
  }
  if (summary !== null) {
    const body = summary === 'failed' ? str(lang, 'summaryFailed') : summary.trim();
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
