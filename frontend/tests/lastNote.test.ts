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

test('a deleted note is forgotten (memory and sessionStorage)', async () => {
  const { forgetLastNote } = await import('../src/utils/lastNote.ts');
  const store = new Map<string, string>();
  (globalThis as { sessionStorage?: unknown }).sessionStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  };
  setLastNote('dir/b.md', 'secret');
  store.set('studymd.lastNote', JSON.stringify({ path: 'dir/b.md', text: 'secret' }));
  forgetLastNote((p) => p === 'other.md');
  assert.deepEqual(getLastNote(), { path: 'dir/b.md', text: 'secret' });
  forgetLastNote((p) => p.startsWith('dir/'));
  assert.equal(store.has('studymd.lastNote'), false);
  assert.equal(getLastNote(), null);
  // The closed (empty) workspace may now be kept.
  setLastNote(null, '');
  assert.deepEqual(getLastNote(), { path: null, text: '' });
  delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
});
