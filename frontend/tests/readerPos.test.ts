import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrollFraction, scrollTopFor } from '../src/mobile/readerPos.ts';

test('scrollFraction is 0..1', () => {
  assert.equal(scrollFraction(0, 2000, 1000), 0);
  assert.equal(scrollFraction(500, 2000, 1000), 0.5);
  assert.equal(scrollFraction(1000, 2000, 1000), 1);
  assert.equal(scrollFraction(5000, 2000, 1000), 1);
  assert.equal(scrollFraction(-10, 2000, 1000), 0);
});

test('scrollFraction of a short page is 0', () => {
  assert.equal(scrollFraction(0, 800, 1000), 0);
  assert.equal(scrollFraction(0, 1000, 1000), 0);
});

test('scrollTopFor is the inverse and clamps', () => {
  assert.equal(scrollTopFor(0.5, 2000, 1000), 500);
  assert.equal(scrollTopFor(2, 2000, 1000), 1000);
  assert.equal(scrollTopFor(-1, 2000, 1000), 0);
  assert.equal(scrollTopFor(Number.NaN, 2000, 1000), 0);
  assert.equal(scrollTopFor(0.5, 800, 1000), 0);
});

test('positionSavesDone waits for tracked saves, even failed ones', async () => {
  const { trackPositionSave, positionSavesDone } = await import('../src/mobile/readerPos.ts');
  let release!: () => void;
  let done = false;
  trackPositionSave(new Promise<void>((r) => (release = r)));
  trackPositionSave(Promise.reject(new Error('x')));
  const waiting = positionSavesDone().then(() => (done = true));
  await Promise.resolve();
  assert.equal(done, false);
  release();
  await waiting;
  assert.equal(done, true);
  await positionSavesDone(); // nothing pending: resolves at once
});
