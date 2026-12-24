import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isExternalHref, isNoteHref, resolveNoteLink } from '../src/utils/noteLink.ts';

const notes = ['a.md', 'folder/b.md', 'folder/sub/c.md', 'Folder2/Mixed Case.md', '한글/노트.md'];

test('external and in-page links are not note links', () => {
  for (const h of ['https://x.org/a.md', 'http://127.0.0.1:8000/a.md', 'mailto:a@b.c', '//host/a.md', 'file:///C:/a.md']) {
    assert.equal(isExternalHref(h), true, h);
    assert.equal(isNoteHref(h), false, h);
  }
  for (const h of ['#part', '', '?x=1']) assert.equal(isNoteHref(h), false, h);
  for (const h of ['a.md', './a.md', '../a', '/folder/b.md', 'Mixed%20Case.md']) assert.equal(isNoteHref(h), true, h);
});

test('relative links resolve from the current note folder', () => {
  assert.equal(resolveNoteLink('b.md', 'folder/x.md', notes), 'folder/b.md');
  assert.equal(resolveNoteLink('./b', 'folder/x.md', notes), 'folder/b.md');
  assert.equal(resolveNoteLink('sub/c.md#heading', 'folder/x.md', notes), 'folder/sub/c.md');
  assert.equal(resolveNoteLink('../a.md', 'folder/x.md', notes), 'a.md');
  assert.equal(resolveNoteLink('../../a.md', 'folder/sub/c.md', notes), 'a.md');
  assert.equal(resolveNoteLink('a.md', null, notes), 'a.md');
});

test('root links, spaces, case and Korean names', () => {
  assert.equal(resolveNoteLink('/folder/b.md', 'folder/sub/c.md', notes), 'folder/b.md');
  assert.equal(resolveNoteLink('../Folder2/Mixed%20Case.md', 'folder/x.md', notes), 'Folder2/Mixed Case.md');
  assert.equal(resolveNoteLink('/folder2/mixed case', null, notes), 'Folder2/Mixed Case.md');
  assert.equal(resolveNoteLink('/%ED%95%9C%EA%B8%80/%EB%85%B8%ED%8A%B8.md', null, notes), '한글/노트.md');
});

test('links that leave the notes, are not notes, or are missing give null', () => {
  assert.equal(resolveNoteLink('../a.md', 'top.md', notes), null);
  assert.equal(resolveNoteLink('picture.png', 'a.md', notes), null);
  assert.equal(resolveNoteLink('missing.md', 'a.md', notes), null);
  assert.equal(resolveNoteLink('#only', 'a.md', notes), null);
});

test('noteLinkTarget gives the path before the note check', async () => {
  const { noteLinkTarget } = await import('../src/utils/noteLink.ts');
  assert.equal(noteLinkTarget('page.html#x', 'a/b.md'), 'a/page.html');
  assert.equal(noteLinkTarget('note', 'a/b.md'), 'a/note.md');
  assert.equal(noteLinkTarget('../../x', 'a/b.md'), null);
  assert.equal(noteLinkTarget('', null), null);
});
