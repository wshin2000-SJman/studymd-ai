import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  noteFileName,
  noteTitle,
  defaultFolder,
  renderNote,
  summaryPrompt,
  transcriptMessage,
  SUMMARY_FAILED,
} from '../src/transcript.ts';

const turns = [
  { role: 'me' as const, text: 'q' },
  { role: 'ai' as const, text: 'a' },
];

test('renderNote_ko', () => {
  const s = '### 핵심 아이디어\n- a\n\n### 할 일\n- 없음';
  assert.equal(
    renderNote('T', turns, 'ko', s),
    '# T\n\n**나**: q\n\n**AI**: a\n\n## 요약 정리\n\n### 핵심 아이디어\n- a\n\n### 할 일\n- 없음\n',
  );
});

test('renderNote_cut_and_failed', () => {
  const cut = [{ role: 'ai' as const, text: 'a', cut: true }];
  assert.equal(renderNote('T', cut, 'ko', null), '# T\n\n**AI**: a (중간에 끊음)\n');
  assert.equal(renderNote('T', cut, 'en', null), '# T\n\n**AI**: a (cut off)\n');
  assert.equal(renderNote('T', turns, 'ko', SUMMARY_FAILED), '# T\n\n**나**: q\n\n**AI**: a\n\n## 요약 정리\n\n요약을 만들지 못했습니다.\n');
  assert.ok(renderNote('T', turns, 'en', null).indexOf('Summary') < 0);
});

test('noteFileName_pads_and_suffixes', () => {
  const d = new Date(2026, 0, 2, 3, 4);
  assert.equal(noteFileName(d, 'en', 1), '2026-01-02_0304_VoiceChat.md');
  assert.equal(noteFileName(d, 'en', 3), '2026-01-02_0304_VoiceChat_3.md');
  assert.equal(noteFileName(new Date(2026, 11, 23, 14, 5), 'ko', 2), '2026-12-23_1405_음성대화_2.md');
});

test('title_folder_prompt', () => {
  const d = new Date(2026, 11, 23, 14, 5);
  assert.equal(noteTitle(d, 'ko'), '2026-12-23 14:05 음성 대화');
  assert.equal(noteTitle(d, 'en'), '2026-12-23 14:05 Voice chat');
  assert.equal(defaultFolder('ko'), '음성대화');
  assert.equal(defaultFolder('en'), 'VoiceLogs');
  assert.ok(summaryPrompt('ko').includes('### 핵심 아이디어') && summaryPrompt('ko').includes('### 할 일'));
  assert.ok(summaryPrompt('en').includes('### Key ideas') && summaryPrompt('en').includes('### To-dos'));
});

test('renderNote_summary_text_failed_is_text_not_the_failure', () => {
  // A model answer that is literally "failed" is a summary, not the failure marker.
  assert.ok(renderNote('T', turns, 'en', 'failed').endsWith('## Summary\n\nfailed\n'));
});

const utf8 = (s: string) => new TextEncoder().encode(s).length;

test('transcriptMessage_whole_conversation_when_it_fits', () => {
  const cut = [...turns, { role: 'ai' as const, text: 'b', cut: true }];
  assert.equal(transcriptMessage(cut, 'ko'), '나: q\n\nAI: a\n\nAI: b (중간에 끊음)');
  assert.equal(transcriptMessage(turns, 'en'), 'Me: q\n\nAI: a');
});

test('transcriptMessage_keeps_the_end_under_the_byte_cap', () => {
  const long = Array.from({ length: 400 }, (_, i) => ({ role: (i % 2 ? 'ai' : 'me') as 'me' | 'ai', text: `${i}번 ${'가'.repeat(60)}` }));
  for (const lang of ['ko', 'en'] as const) {
    const m = transcriptMessage(long, lang, 5000);
    assert.ok(utf8(m) <= 5000, String(utf8(m)));
    assert.ok(m.startsWith(lang === 'ko' ? '(앞부분 생략)\n\n' : '(earlier part omitted)\n\n'), m.slice(0, 30));
    assert.ok(m.endsWith(`399번 ${'가'.repeat(60)}`));
    assert.ok(!m.includes('\uFFFD'));
  }
  // default cap: the server's 50,000 bytes
  assert.ok(utf8(transcriptMessage(long, 'ko')) <= 50_000);
});
