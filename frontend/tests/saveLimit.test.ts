import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_NOTE_BYTES, retriesAfterSaveFailure, tooBigToSave, utf8ByteLength } from '../src/utils/saveLimit.ts';

test('MAX_NOTE_BYTES matches the server limit (rust notes::MAX_NOTE_BYTES = 5 MB)', () => {
  assert.equal(MAX_NOTE_BYTES, 5 * 1024 * 1024);
});

test('utf8ByteLength counts bytes like the server (str::len)', () => {
  assert.equal(utf8ByteLength(''), 0);
  assert.equal(utf8ByteLength('abc'), 3);
  assert.equal(utf8ByteLength('한글'), 6);
  assert.equal(utf8ByteLength('😀'), 4);
  assert.equal(utf8ByteLength('é'), 2);
});

test('tooBigToSave: at the limit is fine, one byte more is too big', () => {
  assert.equal(tooBigToSave('a'.repeat(MAX_NOTE_BYTES)), false);
  assert.equal(tooBigToSave('a'.repeat(MAX_NOTE_BYTES + 1)), true);
  // Korean text: 3 bytes per letter, so fewer letters already go over.
  const letters = Math.floor(MAX_NOTE_BYTES / 3);
  assert.equal(tooBigToSave('가'.repeat(letters)), false);
  assert.equal(tooBigToSave('가'.repeat(letters + 1)), true);
  assert.equal(tooBigToSave('short note'), false);
});

test('retriesAfterSaveFailure: a note too big for the server (413) is never retried by itself', () => {
  assert.equal(retriesAfterSaveFailure(413), false);
  // Errors that can pass by themselves keep the automatic retry.
  assert.equal(retriesAfterSaveFailure(0), true);
  assert.equal(retriesAfterSaveFailure(500), true);
  assert.equal(retriesAfterSaveFailure(503), true);
});
