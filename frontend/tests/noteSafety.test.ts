import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyNoteName,
  diskCheckAction,
  minimalChange,
  notesFolderProblem,
  toEditorText,
} from '../src/utils/noteSafety.ts';
import { adoptLandedSave } from '../src/utils/noteSwitch.ts';

/**
 * Applies a change the way CodeMirror does: the inserted text is split into lines on its own
 * (\r\n, \r and \n are each one break), and the editor's doc itself only has \n.
 */
function applyLikeEditor(doc: string, change: { from: number; to: number; insert: string }): string {
  return doc.slice(0, change.from) + change.insert.replace(/\r\n?/g, '\n') + doc.slice(change.to);
}

test('toEditorText: CRLF, a lone CR and a BOM become plain \\n text', () => {
  assert.equal(toEditorText('﻿a\r\nb\r\nc'), 'a\nb\nc');
  assert.equal(toEditorText('a\rb'), 'a\nb');
  assert.equal(toEditorText('plain\ntext'), 'plain\ntext');
});

test('minimalChange never splits a \\r\\n pair (no stray blank line, S-H1)', () => {
  // The audit case: the editor holds LF text, the note arrives with CRLF.
  const from = 'a\nb\nc';
  const to = 'a\r\nb\r\nc';
  const change = minimalChange(from, to);
  assert.equal(applyLikeEditor(from, change), 'a\nb\nc');
  // Boundaries never sit between \r and \n.
  for (const [s, at] of [
    [from, change.from],
    [from, change.to],
  ] as const) {
    assert.ok(!(s[at - 1] === '\r' && s[at] === '\n'));
  }
  const ins = change.insert;
  assert.ok(!ins.endsWith('\r') || to[change.from + ins.length] !== '\n');
  assert.ok(!ins.startsWith('\n') || to[change.from - 1] !== '\r');
});

test('minimalChange: ordinary edits stay minimal', () => {
  assert.deepEqual(minimalChange('hello world', 'hello brave world'), { from: 6, to: 6, insert: 'brave ' });
  assert.deepEqual(minimalChange('abc', 'abc'), { from: 3, to: 3, insert: '' });
  assert.deepEqual(minimalChange('x\r\ny', 'x\r\nzy'), { from: 3, to: 3, insert: 'z' });
});

test('minimalChange round-trips random CRLF/LF texts without extra lines', () => {
  const parts = ['a', 'b', '\n', '\r\n', '\r'];
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  for (let i = 0; i < 500; i++) {
    const make = () => Array.from({ length: rnd() % 8 }, () => parts[rnd() % parts.length]).join('');
    const from = toEditorText(make());
    const to = make();
    assert.equal(applyLikeEditor(from, minimalChange(from, to)), toEditorText(to), JSON.stringify({ from, to }));
  }
});

test('copyNoteName: "Keep both" names, Korean and English', () => {
  assert.equal(copyNoteName('sub/note.md', 'ko', 1), 'sub/note (내 사본).md');
  assert.equal(copyNoteName('sub/note.md', 'ko', 2), 'sub/note (내 사본 2).md');
  assert.equal(copyNoteName('note.md', 'en', 1), 'note (my copy).md');
  assert.equal(copyNoteName('note.md', 'en', 3), 'note (my copy 3).md');
  assert.equal(copyNoteName('a.b/Note.MD', 'en', 1), 'a.b/Note (my copy).md');
});

test('diskCheckAction: what to do when the window gets focus again', () => {
  const base = { baseHash: 'h1', diskHash: 'h1', dirty: false };
  assert.equal(diskCheckAction(base), 'none');
  assert.equal(diskCheckAction({ ...base, diskHash: 'h2' }), 'reload');
  assert.equal(diskCheckAction({ ...base, diskHash: 'h2', dirty: true }), 'conflict');
  assert.equal(diskCheckAction({ ...base, dirty: true }), 'none');
  // An older server without hashes: never guess.
  assert.equal(diskCheckAction({ baseHash: undefined, diskHash: 'h2', dirty: false }), 'none');
});

test('notesFolderProblem: only a folder that is not usable is a problem', () => {
  assert.equal(notesFolderProblem(undefined), null);
  assert.equal(notesFolderProblem({ status: 'ok', path: '/n' }), null);
  assert.equal(notesFolderProblem({ status: 'missing', path: '/n' })?.status, 'missing');
  assert.equal(notesFolderProblem({ status: 'fallback', path: '/d', configured: '/n' })?.status, 'fallback');
});

test('adoptLandedSave also adopts the file hash when the server sends one', () => {
  assert.deepEqual(
    adoptLandedSave({ path: 'a.md', body: 'hi' }, 'a.md', { content: 'hi', mtime: 4, hash: 'abc' }),
    { baseMtime: 4, lastSavedBody: 'hi', baseHash: 'abc' }
  );
});
