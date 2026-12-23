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

/** Deterministic random numbers (fixed seed). */
function rng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

const run = (deltas: string[]) => {
  const s = new SentenceSplitter();
  return [...deltas.flatMap((d) => s.push(d)), ...s.flush()];
};

test('splitter_same_chunks_for_any_delta_split', () => {
  const text = [
    '안녕하세요. 오늘은 날씨가 맑아요! 정말요? 네…',
    '값은 3.14 입니다\n다음 줄입니다.',
    'word '.repeat(90),
    '가'.repeat(450),
    ' 이모지 😀'.repeat(60),
    'Short. A. B. Another longer sentence here! End',
  ].join(' ');
  const whole = run([text]);
  const noSpace = (s: string) => s.replace(/\s+/g, '');
  const next = rng(42);
  for (let round = 0; round < 200; round++) {
    const deltas: string[] = [];
    for (let i = 0; i < text.length; ) {
      const n = 1 + Math.floor(next() * 12);
      deltas.push(text.slice(i, i + n));
      i += n;
    }
    const out = run(deltas);
    assert.deepEqual(out, whole, `round ${round}`);
  }
  assert.ok(whole.every((c) => c.length <= 300 && c === c.trim() && c.length > 0));
  assert.equal(noSpace(whole.join('')), noSpace(text));
});

test('splitter_forced_cut_never_splits_a_surrogate_pair', () => {
  // 299 letters then an emoji: a cut at 300 would fall between its two halves.
  const out = run(['가'.repeat(299) + '😀'.repeat(5)]);
  for (const c of out) {
    assert.ok(c.length <= 300);
    assert.ok(!/[\uD800-\uDBFF]$/.test(c) && !/^[\uDC00-\uDFFF]/.test(c), JSON.stringify(c.slice(-2)));
  }
  assert.equal(out.join(''), '가'.repeat(299) + '😀'.repeat(5));
});

test('splitter_pieces_trimmed_and_merged_with_one_space', () => {
  const out = run(['Hi.   ', '  Ok.  \n  ', 'word '.repeat(70)]);
  for (const c of out) {
    assert.equal(c, c.trim());
    assert.ok(!c.includes('  '), JSON.stringify(c));
  }
  assert.equal(out[0].slice(0, 7), 'Hi. Ok.');
});
