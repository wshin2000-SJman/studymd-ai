import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PHONE_THEME, applyPhoneTheme } from '../src/utils/theme.ts';

test('PHONE_THEME is warm-paper', () => {
  assert.equal(PHONE_THEME, 'warm-paper');
});

test('phone theme ignores a saved desktop theme', () => {
  const store = new Map<string, string>([['studymd_theme', 'default-dark']]);
  let writes = 0;
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      writes += 1;
      store.set(k, v);
    },
    removeItem: (k: string) => store.delete(k),
  };
  const calls: [string, string][] = [];
  applyPhoneTheme({ setAttribute: (n: string, v: string) => void calls.push([n, v]) });
  assert.deepEqual(calls, [['data-theme', 'warm-paper']]);
  assert.equal(store.get('studymd_theme'), 'default-dark');
  assert.equal(writes, 0);
});
