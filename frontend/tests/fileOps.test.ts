import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moveTarget, nameForEdit, renameTarget, restoredScreen } from '../src/mobile/fileOps.ts';

test('renameTarget keeps the folder, and the extension of html and pdf', () => {
  assert.equal(renameTarget('a/b/note.md', 'md', 'new'), 'a/b/new');
  assert.equal(renameTarget('note.md', 'md', 'new'), 'new');
  assert.equal(renameTarget('a/page.htm', 'html', 'other'), 'a/other.htm');
  assert.equal(renameTarget('a/page.html', 'html', 'other.html'), 'a/other.html');
  assert.equal(renameTarget('doc.PDF', 'pdf', 'book'), 'book.PDF');
  assert.equal(renameTarget('doc.pdf', 'pdf', 'book.pdf'), 'book.pdf');
});

test('moveTarget puts the file name in the folder, root is empty', () => {
  assert.equal(moveTarget('a/b/note.md', 'c'), 'c/note.md');
  assert.equal(moveTarget('a/note.md', ''), 'note.md');
  assert.equal(moveTarget('note.md', 'x/y'), 'x/y/note.md');
});

test('nameForEdit drops the extension', () => {
  assert.equal(nameForEdit('a/note.md', 'md'), 'note');
  assert.equal(nameForEdit('a/page.html', 'html'), 'page');
  assert.equal(nameForEdit('doc.pdf', 'pdf'), 'doc');
});

test('restoredScreen routes by file_kind', () => {
  assert.deepEqual(restoredScreen({ path: 'a.md', kind: 'note', renamed: false, file_kind: 'md' }), { kind: 'reader', path: 'a.md', fileKind: 'md' });
  assert.deepEqual(restoredScreen({ path: 'p.html', kind: 'note', renamed: false, file_kind: 'html' }), { kind: 'reader', path: 'p.html', fileKind: 'html' });
  assert.deepEqual(restoredScreen({ path: 'd.pdf', kind: 'note', renamed: false, file_kind: 'pdf' }), { kind: 'reader', path: 'd.pdf', fileKind: 'pdf' });
  assert.deepEqual(restoredScreen({ path: 'f', kind: 'folder', renamed: false, file_kind: 'folder' }), { kind: 'library', folder: 'f' });
  // older server: no file_kind
  assert.deepEqual(restoredScreen({ path: 'f', kind: 'folder', renamed: false }), { kind: 'library', folder: 'f' });
  assert.deepEqual(restoredScreen({ path: 'x.md', kind: 'note', renamed: false }), { kind: 'reader', path: 'x.md', fileKind: 'md' });
});
