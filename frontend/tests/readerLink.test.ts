import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveReaderLink } from '../src/mobile/readerLink.ts';

const files = [
  { path: 'a/note.md', kind: 'md' as const },
  { path: 'a/Page.html', kind: 'html' as const },
  { path: 'docs/book.pdf', kind: 'pdf' as const },
  { path: 'top.md' },
];

test('md links resolve as before', () => {
  assert.deepEqual(resolveReaderLink('note', 'a/x.md', files), { path: 'a/note.md', kind: 'md' });
  assert.deepEqual(resolveReaderLink('/top.md', 'a/x.md', files), { path: 'top.md', kind: 'md' });
});

test('html and pdf links resolve in the reader', () => {
  assert.deepEqual(resolveReaderLink('page.html#s', 'a/x.md', files), { path: 'a/Page.html', kind: 'html' });
  assert.deepEqual(resolveReaderLink('../docs/book.pdf', 'a/x.md', files), { path: 'docs/book.pdf', kind: 'pdf' });
  assert.deepEqual(resolveReaderLink('/docs/book%2Epdf', null, files), { path: 'docs/book.pdf', kind: 'pdf' });
});

test('unknown, outside or other files are null', () => {
  assert.equal(resolveReaderLink('missing.html', 'a/x.md', files), null);
  assert.equal(resolveReaderLink('../../x.pdf', 'a/x.md', files), null);
  assert.equal(resolveReaderLink('image.png', 'a/x.md', [{ path: 'a/image.png' }]), null);
  // a .md file listed with kind html is not taken as html
  assert.equal(resolveReaderLink('weird.html', '', [{ path: 'weird.html', kind: 'md' as const }]), null);
});
