import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Debouncer, STATS_REFRESH_DEBOUNCE_MS } from '../src/utils/debounce.ts';

afterEach(() => mock.timers.reset());

test('many saves in a row refresh the stats once, after the pause', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const d = new Debouncer(STATS_REFRESH_DEBOUNCE_MS);
  let runs = 0;
  for (let i = 0; i < 20; i += 1) {
    d.schedule(() => (runs += 1));
    mock.timers.tick(1_200); // autosave every 1.2 s while typing
  }
  assert.equal(runs, 0);
  assert.ok(d.pending);
  mock.timers.tick(STATS_REFRESH_DEBOUNCE_MS);
  assert.equal(runs, 1);
  assert.ok(!d.pending);
});

test('cancel drops the pending run', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const d = new Debouncer(100);
  let runs = 0;
  d.schedule(() => (runs += 1));
  d.cancel();
  mock.timers.tick(200);
  assert.equal(runs, 0);
});
