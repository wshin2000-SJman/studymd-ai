import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickForgotten } from '../src/mobile/forgotten.ts';
import type { NoteSummary } from '../src/types.ts';

const TODAY = '2026-12-24';
const f = (path: string, updated_at: string): NoteSummary => ({ path, name: path, updated_at, size: 1, kind: 'md' });
const OLD = '2026-01-01T00:00:00Z';
const NEW = '2026-12-01T00:00:00Z';

test('none under 90 days', () => {
  const files = [f('a.md', NEW)];
  assert.equal(pickForgotten(files, { 'a.md': { opened: '2026-12-10' } }, TODAY, null), null);
  assert.equal(pickForgotten(files, {}, TODAY, null), null);
});

test('opened 90+ days ago is a candidate; exactly 90 counts', () => {
  const files = [f('a.md', OLD)];
  assert.equal(pickForgotten(files, { 'a.md': { opened: '2026-09-25' } }, TODAY, null), 'a.md');
  assert.equal(pickForgotten(files, { 'a.md': { opened: '2026-09-26' } }, TODAY, null), null);
});

test('never-opened old file is a candidate; opened recently is not', () => {
  const files = [f('old.md', OLD), f('seen.md', OLD)];
  assert.equal(pickForgotten(files, { 'seen.md': { opened: '2026-12-20' } }, TODAY, null), 'old.md');
});

test('same day keeps the shown path while it is still a candidate', () => {
  const files = Array.from({ length: 8 }, (_, i) => f(`n${i}.md`, OLD));
  assert.equal(pickForgotten(files, {}, TODAY, { day: TODAY, path: 'n5.md' }), 'n5.md');
  // shown path no longer a candidate -> re-pick among candidates
  const r = pickForgotten(files, { 'n5.md': { opened: '2026-12-23' } }, TODAY, { day: TODAY, path: 'n5.md' });
  assert.ok(r && r !== 'n5.md');
});

test('deterministic per day, and varies across days', () => {
  const files = Array.from({ length: 20 }, (_, i) => f(`n${i}.md`, OLD));
  const a = pickForgotten(files, {}, TODAY, null);
  assert.equal(pickForgotten([...files].reverse(), {}, TODAY, null), a);
  const picks = new Set<string | null>();
  for (let d = 1; d <= 28; d++) picks.add(pickForgotten(files, {}, `2027-01-${String(d).padStart(2, '0')}`, null));
  assert.ok(picks.size > 1);
});

test('opened 100 days ago but edited yesterday is not forgotten', () => {
  const files = [f('a.md', '2026-12-23T00:00:00Z')];
  assert.equal(pickForgotten(files, { 'a.md': { opened: '2026-09-15' } }, TODAY, null), null);
});

test('missing files are not offered', () => {
  const files = [f('a.md', OLD)];
  assert.equal(pickForgotten(files, { 'a.md': { opened: '2026-01-01', missing_since: '2026-06-01' } }, TODAY, null), null);
});

test('entries whose dates do not parse are never picked', () => {
  const files = [f('bad.md', 'garbage'), f('ok.md', OLD)];
  assert.equal(pickForgotten(files, {}, TODAY, null), 'ok.md');
  assert.equal(pickForgotten([f('bad.md', 'garbage')], {}, TODAY, null), null);
  assert.equal(pickForgotten([f('a.md', OLD)], { 'a.md': { opened: 'nonsense' } }, TODAY, null), null);
  assert.equal(pickForgotten([f('a.md', OLD)], {}, 'not-a-date', null), null);
});
