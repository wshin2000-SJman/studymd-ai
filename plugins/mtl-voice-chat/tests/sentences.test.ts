import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SentenceSplitter } from '../src/sentences.ts';

test('splitter_basic', () => {
  const s = new SentenceSplitter();
  const out = [...s.push('안녕하세요. 오늘은'), ...s.push(' 맑아요! 끝'), ...s.flush()];
  assert.deepEqual(out, ['안녕하세요. 오늘은 맑아요!', '끝']);
});

test('splitter_newline_and_decimal', () => {
  const s = new SentenceSplitter();
  const out = [...s.push('값은 3.14 입니다 정말로\n다음 문장입니다'), ...s.flush()];
  assert.deepEqual(out, ['값은 3.14 입니다 정말로', '다음 문장입니다']);
});

test('splitter_caps_chunk_length', () => {
  const s = new SentenceSplitter();
  const input = '가'.repeat(1000);
  const out = [...s.push(input), ...s.flush()];
  assert.ok(out.every((c) => c.length <= 300));
  assert.equal(out.join(''), input);
});

test('splitter_caps_with_spaces', () => {
  const s = new SentenceSplitter();
  const input = 'word '.repeat(200).trim();
  const out = [...s.push(input), ...s.flush()];
  assert.ok(out.every((c) => c.length <= 300));
  assert.equal(out.map((c) => c.trim()).join(' '), input);
});
