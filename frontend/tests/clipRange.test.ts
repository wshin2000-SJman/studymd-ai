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
  assert.equal(ownEnd(0, 9, [6]), 6);
  assert.equal(clipSource(md, 0, ownEnd(0, 9, [6])), '- a');
});

test('ownEnd: no nested list or out-of-range start keeps the end', () => {
  assert.equal(ownEnd(0, 10, []), 10);
  assert.equal(ownEnd(0, 10, [null, undefined]), 10);
  assert.equal(ownEnd(4, 10, [2]), 10);
  assert.equal(ownEnd(4, 10, [12]), 10);
});

test('ownEnd: an item stops before its first child block of any kind', () => {
  const md = '1. 설치\n   ```bash\n   npm i\n   ```\n2. 실행\n';
  const code = md.indexOf('   ```bash');
  const itemEnd = md.indexOf('\n2.');
  assert.equal(ownEnd(0, itemEnd, [code + 3, null]), code + 3);
  assert.equal(clipSource(md, 0, ownEnd(0, itemEnd, [code + 3])), '1. 설치');
  // the earliest child wins whatever the order given
  assert.equal(ownEnd(0, 50, [30, 12, 40]), 12);
});

test('clipSource: nested start, shallower end keeps the levels (4-space)', () => {
  const md = '*   A\n    *   a1\n    *   a2\n*   B\n';
  const start = md.indexOf('*   a1');
  assert.equal(clipSource(md, start, md.length), '*   a1\n*   a2\n*   B');
});

test('clipSource: nested start, shallower end keeps the levels (2-space)', () => {
  const md = '- A\n  - a1\n    - deep\n  - a2\n- B\n';
  const start = md.indexOf('- a1');
  assert.equal(clipSource(md, start, md.length), '- a1\n  - deep\n- a2\n- B');
});

test('clipSource: a pick that starts on a blank line uses the first non-blank line', () => {
  const md = '- A\n\n  - a1\n  - a2\n';
  assert.equal(clipSource(md, 4, md.length), '\n- a1\n- a2');
});

test('clipSource: tabs count as 4 columns', () => {
  assert.equal(clipSource('\t- a\n\t\t- b\n', 0, 12), '- a\n\t- b');
});
