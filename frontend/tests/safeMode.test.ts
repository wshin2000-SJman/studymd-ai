import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SAFE_AFTER,
  START_FAILURES_KEY,
  markPluginStart,
  markStarted,
  safeModeReason,
  startFailures,
  withoutSafe,
} from '../src/utils/safeMode.ts';

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};

test('two starts in a row that never finished turn plugins off', () => {
  const s = mem();
  assert.equal(safeModeReason('', s), null);
  markPluginStart(s); // first start hangs
  assert.equal(safeModeReason('', s), null, 'one failure is not enough');
  markPluginStart(s); // second start hangs too
  assert.equal(startFailures(s), SAFE_AFTER);
  assert.equal(safeModeReason('', s), 'failures');
  // "Turn back on" (or a good start) clears it.
  markStarted(s);
  assert.equal(s.m.get(START_FAILURES_KEY), '0');
  assert.equal(safeModeReason('', s), null);
});

test('a start that finished resets the count', () => {
  const s = mem();
  markPluginStart(s);
  markStarted(s);
  markPluginStart(s);
  assert.equal(safeModeReason('', s), null);
});

test('?safe=1 skips plugins at once; junk counts as 0', () => {
  const s = mem();
  assert.equal(safeModeReason('?safe=1', s), 'url');
  assert.equal(safeModeReason('?safe=0', s), null);
  s.setItem(START_FAILURES_KEY, 'junk');
  assert.equal(startFailures(s), 0);
  assert.equal(safeModeReason('', null), null);
  assert.equal(withoutSafe('http://127.0.0.1:8000/?safe=1&x=2#h'), '/?x=2#h');
});
