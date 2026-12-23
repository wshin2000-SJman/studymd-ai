import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sha256Hex, sha256HexAsync } from '../src/utils/sha256.ts';

const samples = ['', 'abc', '한글 노트\n둘째 줄', 'x'.repeat(55), 'y'.repeat(56), 'z'.repeat(64), '😀 emoji', 'a'.repeat(200_000)];

test('sha256Hex matches the standard SHA-256 of the UTF-8 text (as the server computes it)', () => {
  for (const s of samples) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'), JSON.stringify(s.slice(0, 20)));
  }
});

test('the async version gives the same answer', async () => {
  for (const s of samples) assert.equal(await sha256HexAsync(s), sha256Hex(s));
});
