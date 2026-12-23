import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PluginStartWatch,
  SAFE_AFTER,
  STARTED_AFTER_MS,
  START_FAILURES_KEY,
  pluginsChanged,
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

/** Timers the test runs by hand. */
function manualTimers() {
  const due: (() => void)[] = [];
  return {
    set: (fn: () => void) => {
      due.push(fn);
      return due.length;
    },
    runAll: () => due.splice(0).forEach((f) => f()),
  };
}

test('a start is good once the app stayed up a few seconds after the plugins loaded', () => {
  assert.ok(STARTED_AFTER_MS <= 5_000);
  const s = mem();
  const shared: boolean[] = [];
  const timers = manualTimers();
  const w = new PluginStartWatch(s, (keepalive) => shared.push(keepalive), timers.set);
  w.begin();
  assert.equal(startFailures(s), 1);
  w.finish();
  timers.runAll();
  assert.equal(startFailures(s), 0);
  assert.deepEqual(shared, [false]);
});

test('closing or reloading quickly after the plugins loaded is not a failed start, unless the page errored first', () => {
  const s = mem();
  const timers = manualTimers();
  // Closed right after the plugins loaded, twice: no safe mode.
  for (let i = 0; i < 2; i += 1) {
    const w = new PluginStartWatch(s, () => {}, timers.set);
    w.begin();
    w.finish();
    w.leave();
  }
  assert.equal(safeModeReason('', s), null);
  assert.equal(startFailures(s), 0);
  // An error while loading, then the page went away: that counts, twice -> safe mode.
  for (let i = 0; i < 2; i += 1) {
    const w = new PluginStartWatch(s, () => {}, timers.set);
    w.begin();
    w.error();
    w.finish();
    w.leave();
  }
  assert.equal(safeModeReason('', s), 'failures');
});

test('an error after the plugins loaded does not count against the start', () => {
  const s = mem();
  const timers = manualTimers();
  const w = new PluginStartWatch(s, () => {}, timers.set);
  w.begin();
  w.finish();
  w.error();
  w.leave();
  assert.equal(startFailures(s), 0);
});

test('turning a plugin on or off, or removing one, clears the count', () => {
  const s = mem();
  markPluginStart(s);
  markPluginStart(s);
  assert.equal(safeModeReason('', s), 'failures');
  pluginsChanged(s);
  assert.equal(safeModeReason('', s), null);
});

test('a page that goes away while the plugins are still loading stays counted', () => {
  const s = mem();
  const timers = manualTimers();
  for (let i = 0; i < 2; i += 1) {
    const w = new PluginStartWatch(s, () => {}, timers.set);
    w.begin();
    w.leave(); // e.g. a plugin that reloads the page from activate()
  }
  assert.equal(safeModeReason('', s), 'failures');
});
