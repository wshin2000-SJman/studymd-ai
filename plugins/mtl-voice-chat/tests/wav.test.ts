import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeWav } from '../src/wav.ts';

test('encodeWav_header', () => {
  const w = encodeWav(new Float32Array([1.0, -1.0]), 16000);
  assert.equal(w.length, 48);
  const v = new DataView(w.buffer);
  assert.equal(String.fromCharCode(...w.slice(0, 4)), 'RIFF');
  assert.equal(String.fromCharCode(...w.slice(8, 12)), 'WAVE');
  assert.equal(v.getUint32(24, true), 16000);
  assert.equal(v.getUint32(40, true), 4);
  assert.equal(v.getInt16(44, true), 0x7fff);
  assert.equal(v.getInt16(46, true), -0x8000);
});
