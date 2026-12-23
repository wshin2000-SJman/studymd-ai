import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upsertIndex } from './update-index.mjs';

const entry = (id, version) => ({
  id,
  name: { ko: id, en: id },
  description: { ko: '', en: '' },
  version,
  min_app_version: '1.0.4',
  url: `https://example.invalid/${id}-${version}.zip`,
  size: 1,
  sha256: '00',
});

test('upsert adds, replaces by id and sorts', () => {
  let index = { plugins: [] };
  index = upsertIndex(index, entry('voice', '0.1.0'));
  index = upsertIndex(index, entry('hello', '0.1.0'));
  assert.deepEqual(index.plugins.map((p) => p.id), ['hello', 'voice']);
  index = upsertIndex(index, entry('voice', '0.2.0'));
  assert.deepEqual(index.plugins.map((p) => `${p.id}@${p.version}`), ['hello@0.1.0', 'voice@0.2.0']);
});

test('upsert accepts an index without a plugins array', () => {
  assert.deepEqual(upsertIndex({}, entry('a', '1')).plugins.length, 1);
});
