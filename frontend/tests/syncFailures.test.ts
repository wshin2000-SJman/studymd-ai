import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SyncFailureWatch,
  outcomeOfError,
  outcomeOfSummary,
} from '../src/utils/syncFailures.ts';

test('one or two failures stay quiet; the third in a row shows one notice', () => {
  const w = new SyncFailureWatch();
  assert.equal(w.record('failed'), 'none');
  assert.equal(w.record('failed'), 'none');
  assert.equal(w.record('failed'), 'failing');
  // Not again while it keeps failing.
  assert.equal(w.record('failed'), 'none');
  assert.equal(w.record('failed'), 'none');
});

test('a success resets the count, and a later run of failures is told again', () => {
  const w = new SyncFailureWatch();
  w.record('failed');
  w.record('failed');
  assert.equal(w.record('ok'), 'none');
  assert.equal(w.record('failed'), 'none');
  assert.equal(w.record('failed'), 'none');
  assert.equal(w.record('failed'), 'failing');
  w.record('ok');
  w.record('failed');
  w.record('failed');
  assert.equal(w.record('failed'), 'failing');
});

test('"already syncing" neither counts as a failure nor breaks a run of failures', () => {
  const w = new SyncFailureWatch();
  w.record('failed');
  assert.equal(w.record('busy'), 'none');
  w.record('failed');
  assert.equal(w.record('busy'), 'none');
  assert.equal(w.record('failed'), 'failing');
});

test('a refused sign-in is told at once, only once', () => {
  const w = new SyncFailureWatch();
  assert.equal(w.record('reconnect'), 'reconnect');
  assert.equal(w.record('reconnect'), 'none');
  assert.equal(w.record('failed'), 'none');
});

test('outcomes come from the summary and from the server reason', () => {
  assert.equal(outcomeOfSummary({ failed: 0 }), 'ok');
  assert.equal(outcomeOfSummary({}), 'ok');
  assert.equal(outcomeOfSummary({ failed: 2 }), 'failed');
  assert.equal(outcomeOfError(409, { reason: 'busy' }), 'busy');
  assert.equal(outcomeOfError(502, { reason: 'reconnect_needed' }), 'reconnect');
  assert.equal(outcomeOfError(502, { reason: 'network' }), 'failed');
  assert.equal(outcomeOfError(0, undefined), 'failed');
  assert.equal(outcomeOfError(409, { detail: 'x' }), 'failed');
});
