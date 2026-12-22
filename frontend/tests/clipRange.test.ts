import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clipSource, ownEnd } from '../src/utils/clipRange.ts';

test('clipSource: nested list dedents', () => {
  assert.equal(clipSource('- a\n  - b\n  - c\n', 6, 15), '- b\n- c');
});

test('clipSource: ordered item', () => {
  assert.equal(clipSource('1. x\n2. y\n', 5, 9), '2. y');
});

test('clipSource: heading and paragraph keep marks', () => {
  const md = '# T\n\n## Sec\n\ntext here\n';
  assert.equal(clipSource(md, 7, md.length), '## Sec\n\ntext here');
});

test('clipSource: code block keeps fences and relative indent', () => {
  const md = '  ```js\n    a()\n  ```\n';
  assert.equal(clipSource(md, 2, md.length), '```js\n  a()\n```');
});

test('ownEnd: list item stops before its nested list', () => {
  const md = '- a\n  - b\n- c\n';
  // item "a" spans 0..9 ("- a\n  - b"), its nested list starts at 6
  assert.equal(md.slice(0, 9), '- a\n  - b');
  assert.equal(md.slice(6, 9), '- b');
  assert.equal(ownEnd(0, 9, 6), 6);
  assert.equal(clipSource(md, 0, ownEnd(0, 9, 6)), '- a');
});

test('ownEnd: no nested list or out-of-range start keeps the end', () => {
  assert.equal(ownEnd(0, 10, null), 10);
  assert.equal(ownEnd(4, 10, 2), 10);
  assert.equal(ownEnd(4, 10, 12), 10);
});
