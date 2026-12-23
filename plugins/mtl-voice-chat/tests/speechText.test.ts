import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripForSpeech } from '../src/speechText.ts';

test('stripForSpeech_removes_markdown_marks', () => {
  assert.equal(stripForSpeech('**굵게** 그리고 __밑줄__'), '굵게 그리고 밑줄');
  assert.equal(stripForSpeech('Use `npm test` now.'), 'Use npm test now.');
  assert.equal(stripForSpeech('## 제목'), '제목');
  assert.equal(stripForSpeech('- 첫째'), '첫째');
  assert.equal(stripForSpeech('* second'), 'second');
  assert.equal(stripForSpeech('> quoted'), 'quoted');
  assert.equal(stripForSpeech('1. 하나'), '하나');
  assert.equal(stripForSpeech('See [the docs](https://x.y/z) here.'), 'See the docs here.');
  assert.equal(stripForSpeech('- a\n- **b**\n2. c'), 'a\nb\nc');
});

test('stripForSpeech_keeps_plain_text', () => {
  for (const t of ['값은 3.14 입니다.', '2024년에 시작했어요.', 'A - B is fine.', 'x*y = 3'])
    assert.equal(stripForSpeech(t), t);
  assert.equal(stripForSpeech('**'), '');
});
