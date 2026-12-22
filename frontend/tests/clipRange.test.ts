import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clipSource } from '../src/utils/clipRange.ts';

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
