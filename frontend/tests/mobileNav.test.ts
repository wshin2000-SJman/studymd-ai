import { test } from 'node:test';
import assert from 'node:assert/strict';
import { back, push, replaceTop, ROOT, type Screen } from '../src/mobile/nav.ts';

const reader: Screen = { kind: 'reader', path: 'a.md', fileKind: 'md' };
const edit: Screen = { kind: 'edit', path: 'a.md' };

test('back from edit goes to the reader', () => {
  const s = push(push(ROOT, reader), edit);
  const r = back(s);
  assert.equal(r.handled, true);
  assert.deepEqual(r.stack, [{ kind: 'library' }, reader]);
});

test('back from reader goes to the library', () => {
  const r = back(push(ROOT, reader));
  assert.equal(r.handled, true);
  assert.deepEqual(r.stack, [{ kind: 'library' }]);
});

test('back at the library root is not handled', () => {
  const r = back(ROOT);
  assert.equal(r.handled, false);
  assert.deepEqual(r.stack, ROOT);
  assert.equal(back([]).handled, false);
});

test('back from a library subfolder goes to the parent folder', () => {
  const s: Screen[] = [{ kind: 'library', folder: 'a/b' }];
  const r1 = back(s);
  assert.equal(r1.handled, true);
  assert.deepEqual(r1.stack, [{ kind: 'library', folder: 'a' }]);
  const r2 = back(r1.stack);
  assert.deepEqual(r2.stack, [{ kind: 'library' }]);
  assert.equal(r2.handled, true);
  assert.equal(back(r2.stack).handled, false);
});

test('replaceTop swaps the last screen and push does not mutate', () => {
  const s = push(ROOT, reader);
  const r = replaceTop(s, edit);
  assert.deepEqual(r, [{ kind: 'library' }, edit]);
  assert.equal(s.length, 2);
  assert.deepEqual(replaceTop([], edit), [edit]);
});
