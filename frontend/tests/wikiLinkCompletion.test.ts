import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wikiCompletionOptions } from '../src/components/wikiLinkCompletion.ts';

test('options: same folder first and duplicates get folder', () => {
  const opts = wikiCompletionOptions('', ['a.md', 'x/a.md', 'x/b.md'], 'x/c.md');
  assert.deepEqual(
    opts.map((o) => o.label),
    ['a', 'b', 'a']
  );
  assert.deepEqual(
    opts.map((o) => o.apply),
    ['x/a', 'b', '/a']
  );
  assert.deepEqual(
    opts.map((o) => o.detail),
    ['x', 'x', '']
  );
});

test('options: filter and limit', () => {
  const many = Array.from({ length: 60 }, (_, i) => `n${String(i).padStart(2, '0')}.md`);
  assert.equal(wikiCompletionOptions('', many, null).length, 50);
  assert.deepEqual(
    wikiCompletionOptions('B', ['b.md', 'abc.md', 'z.md'], null).map((o) => o.label),
    ['abc', 'b']
  );
});

test('options: the current note is not offered', () => {
  assert.deepEqual(
    wikiCompletionOptions('', ['a.md', 'b.md'], 'a.md').map((o) => o.label),
    ['b']
  );
});
