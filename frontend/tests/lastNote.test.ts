import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getLastNote, setLastNote } from '../src/utils/lastNote.ts';

test('empty startup state does not overwrite a stored note', () => {
  setLastNote('a.md', 'hello');
  setLastNote(null, '');
  assert.deepEqual(getLastNote(), { path: 'a.md', text: 'hello' });
  setLastNote('a.md', '');
  assert.deepEqual(getLastNote(), { path: 'a.md', text: '' });
});
