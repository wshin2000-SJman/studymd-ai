import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collapseSame, lineDiff, MAX_DIFF_LINES } from '../src/utils/lineDiff.ts';

const show = (r: ReturnType<typeof lineDiff>) =>
  r === null ? null : r.lines.map((l) => `${l.kind === 'same' ? ' ' : l.kind === 'add' ? '+' : '-'}${l.text}`);

test('the same text has no changes', () => {
  const r = lineDiff('a\nb', 'a\nb');
  assert.deepEqual(show(r), [' a', ' b']);
  assert.equal(r?.added, 0);
  assert.equal(r?.removed, 0);
});

test('a changed line in the middle is one removed and one added line', () => {
  const r = lineDiff('a\nb\nc', 'a\nX\nc');
  assert.deepEqual(show(r), [' a', '-b', '+X', ' c']);
  assert.equal(r?.added, 1);
  assert.equal(r?.removed, 1);
});

test('additions and deletions keep the common lines (a shortest diff)', () => {
  assert.deepEqual(show(lineDiff('a\nb\nc\nd', 'b\nc\ne\nd\nf')), ['-a', ' b', ' c', '+e', ' d', '+f']);
  assert.deepEqual(show(lineDiff('', 'x')), ['-', '+x']);
  assert.deepEqual(show(lineDiff('x\n', 'x\ny\n')), [' x', '+y', ' ']);
});

test('old is the earlier version, new is the current text', () => {
  const r = lineDiff('old line', 'new line');
  assert.deepEqual(show(r), ['-old line', '+new line']);
});

test('too big to compare gives null', () => {
  const big = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, i) => `l${i}`).join('\n');
  assert.equal(lineDiff(big, 'x'), null);
  assert.equal(lineDiff('x', big), null);
});

test('a large middle with many differences stays correct (falls back to remove + add)', () => {
  const a = Array.from({ length: 4000 }, (_, i) => `a${i}`).join('\n');
  const b = Array.from({ length: 4000 }, (_, i) => `b${i}`).join('\n');
  const r = lineDiff(`top\n${a}\nend`, `top\n${b}\nend`);
  assert.ok(r);
  assert.equal(r.removed, 4000);
  assert.equal(r.added, 4000);
  assert.equal(r.lines[0].text, 'top');
  assert.equal(r.lines[r.lines.length - 1].text, 'end');
});

test('collapseSame keeps a few lines around each change and folds the rest', () => {
  const old = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
  const cur = old.replace('l10', 'changed');
  const r = lineDiff(old, cur)!;
  const items = collapseSame(r.lines, 2);
  assert.deepEqual(
    items.map((i) => (i.kind === 'skip' ? `…${i.count}` : `${i.kind[0]}${i.text}`)),
    ['…8', 'sl8', 'sl9', 'dl10', 'achanged', 'sl11', 'sl12', '…7']
  );
  // Nothing changed: everything folds into one skip.
  const same = collapseSame(lineDiff('a\nb', 'a\nb')!.lines, 2);
  assert.deepEqual(same, [{ kind: 'skip', count: 2 }]);
});
