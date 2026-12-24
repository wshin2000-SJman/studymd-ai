import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cycleHeading, toggleBold, toggleList } from '../src/mobile/editToolbar.ts';

test('bold wraps a selection and keeps the word selected', () => {
  const r = toggleBold('say hello now', { from: 4, to: 9 });
  assert.equal(r.text, 'say **hello** now');
  assert.deepEqual(r.sel, { from: 6, to: 11 });
});

test('bold unwraps a selection inside ** **', () => {
  const r = toggleBold('say **hello** now', { from: 6, to: 11 });
  assert.equal(r.text, 'say hello now');
  assert.deepEqual(r.sel, { from: 4, to: 9 });
});

test('bold unwraps a selection that includes the ** marks', () => {
  const r = toggleBold('say **hello** now', { from: 4, to: 13 });
  assert.equal(r.text, 'say hello now');
  assert.deepEqual(r.sel, { from: 4, to: 9 });
});

test('bold with an empty selection inserts **** with the cursor in the middle', () => {
  const r = toggleBold('ab', { from: 1, to: 1 });
  assert.equal(r.text, 'a****b');
  assert.deepEqual(r.sel, { from: 3, to: 3 });
});

test('list adds "- " to every selected line', () => {
  const r = toggleList('one\ntwo\nthree', { from: 1, to: 6 });
  assert.equal(r.text, '- one\n- two\nthree');
  assert.deepEqual(r.sel, { from: 0, to: 11 });
});

test('list removes "- " when every selected line has it', () => {
  const r = toggleList('- one\n- two\nthree', { from: 2, to: 9 });
  assert.equal(r.text, 'one\ntwo\nthree');
  assert.deepEqual(r.sel, { from: 0, to: 7 });
});

test('list adds only where missing when some lines already have it', () => {
  const r = toggleList('- one\ntwo', { from: 0, to: 9 });
  assert.equal(r.text, '- one\n- two');
});

test('list on the cursor line, cursor follows the text', () => {
  const r = toggleList('a\nbc', { from: 3, to: 3 });
  assert.equal(r.text, 'a\n- bc');
  assert.deepEqual(r.sel, { from: 5, to: 5 });
});

test('list: a selection ending at the start of a line leaves that line alone', () => {
  const r = toggleList('one\ntwo', { from: 0, to: 4 });
  assert.equal(r.text, '- one\ntwo');
});

test('heading cycles none → # → ## → ### → none on the cursor line', () => {
  let text = 'top\ntitle\nend';
  let sel = { from: 6, to: 6 };
  const seen: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = cycleHeading(text, sel);
    text = r.text;
    sel = r.sel;
    seen.push(text.split('\n')[1]);
  }
  assert.deepEqual(seen, ['# title', '## title', '### title', 'title']);
  assert.deepEqual(sel, { from: 6, to: 6 });
});

test('heading moves the cursor with the text', () => {
  const r = cycleHeading('title', { from: 2, to: 2 });
  assert.equal(r.text, '# title');
  assert.deepEqual(r.sel, { from: 4, to: 4 });
});

test('heading of a deeper level goes back to none', () => {
  const r = cycleHeading('#### deep', { from: 6, to: 6 });
  assert.equal(r.text, 'deep');
  assert.deepEqual(r.sel, { from: 1, to: 1 });
});
