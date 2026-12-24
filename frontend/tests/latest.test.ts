import { test } from 'node:test';
import assert from 'node:assert/strict';
import { latestGate } from '../src/mobile/latest.ts';

test('a newer ticket makes the older one stale', () => {
  const g = latestGate();
  const a = g.next();
  const b = g.next();
  assert.equal(g.isCurrent(a), false);
  assert.equal(g.isCurrent(b), true);
});

test('cancel invalidates an in-flight ticket (field cleared)', () => {
  const g = latestGate();
  const a = g.next();
  g.cancel();
  assert.equal(g.isCurrent(a), false);
});
