import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRetryingLoader } from '../src/utils/lazyWithRetry.ts';

test('failing load is delivered; re-render keeps the same instance; next mount retries', async () => {
  let calls = 0;
  const loader = async () => {
    calls += 1;
    if (calls === 1) throw new Error('chunk failed');
    return { default: 'ok' };
  };
  const r = createRetryingLoader((load) => load, loader);
  const first = r.current();
  await assert.rejects(first(), /chunk failed/);
  // re-render: current() only, no reset -> same instance, no new import
  assert.equal(r.current(), first);
  assert.equal(calls, 1);
  // next mount
  r.resetAfterFailure();
  const second = r.current();
  assert.notEqual(second, first);
  assert.deepEqual(await second(), { default: 'ok' });
  r.resetAfterFailure(); // success: nothing to reset
  assert.equal(r.current(), second);
  assert.equal(calls, 2);
});

test('current() stays the same failed instance until reset is called explicitly', async () => {
  let calls = 0;
  const r = createRetryingLoader((load) => load, async () => {
    calls += 1;
    if (calls === 1) throw new Error('x');
    return { default: 'ok' };
  });
  const first = r.current();
  await assert.rejects(first());
  for (let i = 0; i < 5; i++) assert.equal(r.current(), first);
  r.resetAfterFailure();
  const next = r.current();
  assert.notEqual(next, first);
  assert.deepEqual(await next(), { default: 'ok' });
});
