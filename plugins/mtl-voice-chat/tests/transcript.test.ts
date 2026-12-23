import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noteFileName, noteTitle, defaultFolder, renderNote, summaryPrompt } from '../src/transcript.ts';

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
  assert.equal(renderNote('T', turns, 'ko', 'failed'), '# T\n\n**나**: q\n\n**AI**: a\n\n## 요약 정리\n\n요약을 만들지 못했습니다.\n');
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
