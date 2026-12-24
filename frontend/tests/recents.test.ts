import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPENED_AT_KEY, OPENED_AT_MAX, readOpenedAt, rememberOpened, sortRecents } from '../src/mobile/recents.ts';

function memStore() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}

test('same day: the one opened last comes first; days still win', () => {
  const entries: [string, { opened: string }][] = [
    ['a.md', { opened: '2026-03-10' }],
    ['b.md', { opened: '2026-03-10' }],
    ['c.md', { opened: '2026-03-09' }],
    ['d.md', { opened: '2026-03-10' }],
  ];
  const order = sortRecents(entries, { 'a.md': 100, 'b.md': 300, 'c.md': 999 }).map((e) => e[0]);
  assert.deepEqual(order, ['b.md', 'a.md', 'd.md', 'c.md']);
});

test('rememberOpened keeps the newest entries only', () => {
  const s = memStore();
  for (let i = 0; i < OPENED_AT_MAX + 5; i++) rememberOpened(`n${i}.md`, 1000 + i, s);
  const map = readOpenedAt(s);
  assert.equal(Object.keys(map).length, OPENED_AT_MAX);
  assert.equal(map['n0.md'], undefined);
  assert.equal(map[`n${OPENED_AT_MAX + 4}.md`], 1000 + OPENED_AT_MAX + 4);
  rememberOpened('n5.md', 5000, s);
  assert.equal(readOpenedAt(s)['n5.md'], 5000);
});

test('readOpenedAt ignores broken values', () => {
  const s = memStore();
  s.setItem(OPENED_AT_KEY, '{"a.md": 5, "b.md": "x", "c.md": null}');
  assert.deepEqual(readOpenedAt(s), { 'a.md': 5 });
  s.setItem(OPENED_AT_KEY, 'not json');
  assert.deepEqual(readOpenedAt(s), {});
  s.setItem(OPENED_AT_KEY, '[1,2]');
  assert.deepEqual(readOpenedAt(s), {});
  assert.deepEqual(readOpenedAt(null), {});
});
