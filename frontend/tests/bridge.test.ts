import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePdfClosed } from '../src/mobile/bridge.ts';

test('parsePdfClosed accepts a path and a page', () => {
  assert.deepEqual(parsePdfClosed({ path: 'a/b.pdf', page: 3 }), { path: 'a/b.pdf', page: 3 });
  assert.deepEqual(parsePdfClosed({ path: 'a.pdf', page: 0 }), { path: 'a.pdf', page: 0 });
});

test('parsePdfClosed rejects bad input', () => {
  assert.equal(parsePdfClosed(null), null);
  assert.equal(parsePdfClosed('a.pdf'), null);
  assert.equal(parsePdfClosed({ path: '', page: 1 }), null);
  assert.equal(parsePdfClosed({ path: 3, page: 1 }), null);
  assert.equal(parsePdfClosed({ path: 'a.pdf', page: -1 }), null);
  assert.equal(parsePdfClosed({ path: 'a.pdf', page: 1.5 }), null);
  assert.equal(parsePdfClosed({ path: 'a.pdf', page: '2' }), null);
  assert.equal(parsePdfClosed({ path: 'a.pdf' }), null);
});
