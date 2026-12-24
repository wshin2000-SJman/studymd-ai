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

test('installBridge open ignores anything but a non-empty string', async () => {
  const { installBridge } = await import('../src/mobile/bridge.ts');
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  g.window = {};
  const got: string[] = [];
  const off = installBridge({ back: () => true, open: (p) => got.push(p) });
  const open = g.window.mtlOpen as (p: unknown) => void;
  for (const bad of [undefined, null, '', 5, {}, ['a.pdf']]) open(bad);
  open('a/b.pdf');
  assert.deepEqual(got, ['a/b.pdf']);
  off();
  delete g.window;
});
