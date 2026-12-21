import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryable } from '../src/utils/lazyWithRetry.ts';

test('retryable: a rejected import is retried on the next get()', async () => {
  let calls = 0;
  const loader = async () => {
    calls += 1;
    if (calls === 1) throw new Error('chunk failed');
    return { default: 'ok' };
  };
  const get = retryable((load) => load, loader);
  const first = get();
  await assert.rejects(first(), /chunk failed/);
  const second = get();
  assert.notEqual(second, first);
  assert.deepEqual(await second(), { default: 'ok' });
  assert.equal(get(), second); // success: keep the same one
  assert.equal(calls, 2);
});
