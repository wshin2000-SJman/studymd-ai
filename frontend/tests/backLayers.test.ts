import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backLayers } from '../src/mobile/backLayers.ts';

test('closeTop is false with no layer', () => {
  assert.equal(backLayers().closeTop(), false);
});

test('the newest layer closes first, removed ones are skipped', () => {
  const l = backLayers();
  const got: string[] = [];
  l.add(() => got.push('a'));
  const offB = l.add(() => got.push('b'));
  l.add(() => got.push('c'));
  assert.equal(l.closeTop(), true);
  assert.deepEqual(got, ['c']);
  offB();
  assert.equal(l.size(), 3 - 1);
  // c is still registered (its sheet did not unmount): back calls it again.
  assert.equal(l.closeTop(), true);
  assert.deepEqual(got, ['c', 'c']);
});

test('removing twice is harmless', () => {
  const l = backLayers();
  const off = l.add(() => {});
  off();
  off();
  assert.equal(l.size(), 0);
  assert.equal(l.closeTop(), false);
});
