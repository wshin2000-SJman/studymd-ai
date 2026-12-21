import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SaveQueue, type SaveResult } from '../src/utils/saveQueue.ts';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('three concurrent enqueues run strictly one after another, in order', async () => {
  const q = new SaveQueue();
  const log: string[] = [];
  let running = 0;
  let maxRunning = 0;
  const gates = [deferred(), deferred(), deferred()];

  const results = gates.map((gate, i) =>
    q.enqueue(async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      log.push(`start ${i}`);
      await gate.promise;
      log.push(`end ${i}`);
      running -= 1;
      return i;
    })
  );

  await tick();
  assert.deepEqual(log, ['start 0'], 'only the first job starts');
  // Finish out of order: the third gate opens first, but job 2 must not start yet.
  gates[2].resolve();
  gates[1].resolve();
  await tick();
  assert.deepEqual(log, ['start 0']);
  gates[0].resolve();

  assert.deepEqual(await Promise.all(results), [0, 1, 2]);
  assert.deepEqual(log, ['start 0', 'end 0', 'start 1', 'end 1', 'start 2', 'end 2']);
  assert.equal(maxRunning, 1);
});

test('a job enqueued synchronously after a finished wait still waits its turn', async () => {
  // The F2 race: two callers wake up from the same wait in the same tick.
  const q = new SaveQueue();
  const first = deferred();
  const log: number[] = [];
  void q.enqueue(() => first.promise.then(() => log.push(1)));
  const a = q.enqueue(async () => {
    log.push(2);
    await tick();
    log.push(3);
  });
  const b = q.enqueue(async () => {
    log.push(4);
  });
  first.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(log, [1, 2, 3, 4]);
});

test('a rejected job does not block the next one, and its caller sees the error', async () => {
  const q = new SaveQueue();
  const failing = q.enqueue(async () => {
    throw new Error('boom');
  });
  const throwingSync = q.enqueue(() => {
    throw new Error('sync boom');
  });
  const next = q.enqueue(async () => 'ok');
  await assert.rejects(failing, /boom/);
  await assert.rejects(throwingSync, /sync boom/);
  assert.equal(await next, 'ok');
});

test('save results are tri-state and pass through unchanged', async () => {
  const q = new SaveQueue();
  const outcomes: SaveResult[] = ['saved', 'skipped', 'failed'];
  const got = await Promise.all(outcomes.map((r) => q.enqueue(async (): Promise<SaveResult> => r)));
  assert.deepEqual(got, ['saved', 'skipped', 'failed']);
});

test('idle() resolves only after every job queued so far, even failing ones', async () => {
  const q = new SaveQueue();
  const gate = deferred();
  let done = false;
  void q.enqueue(() => gate.promise).catch(() => undefined);
  void q
    .enqueue(async () => {
      done = true;
      throw new Error('late failure');
    })
    .catch(() => undefined);
  assert.equal(q.busy, true);
  const idle = q.idle();
  await tick();
  assert.equal(done, false);
  gate.reject(new Error('first failure'));
  await idle;
  assert.equal(done, true);
  assert.equal(q.busy, false);
});

test('idle() on an empty queue resolves right away', async () => {
  const q = new SaveQueue();
  assert.equal(q.busy, false);
  await q.idle();
});
