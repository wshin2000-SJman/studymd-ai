import { test } from 'node:test';
import assert from 'node:assert/strict';
import { frameSrc, htmlRenameTarget, isHtmlPath, isOwnViewHref, rememberShown, viewPrefix } from '../src/utils/htmlView.ts';

const URL1 = '/view/0123456789abcdef0123456789abcdef/page%20one.html';

test('frameSrc uses 127.0.0.1 and the page port', () => {
  assert.equal(frameSrc(URL1, { hostname: '127.0.0.1', port: '5123' }), 'http://127.0.0.1:5123' + URL1);
});

test('frameSrc stays relative elsewhere (dev)', () => {
  assert.equal(frameSrc(URL1, { hostname: 'localhost', port: '5173' }), URL1);
});

test('viewPrefix keeps the ticket part', () => {
  assert.equal(viewPrefix(URL1), '/view/0123456789abcdef0123456789abcdef/');
  assert.equal(viewPrefix('/other'), null);
  assert.equal(viewPrefix('/view/nothex/x.html'), null);
});

test('isOwnViewHref accepts only our ticket on our origin', () => {
  const prefix = viewPrefix(URL1)!;
  const origin = 'http://127.0.0.1:5123';
  assert.equal(isOwnViewHref(origin + URL1, prefix, origin), true);
  assert.equal(isOwnViewHref(origin + prefix + 'sub/other.html#x', prefix, origin), true);
  assert.equal(isOwnViewHref('https://evil.example' + URL1, prefix, origin), false);
  assert.equal(isOwnViewHref(origin + '/view/ffffffffffffffffffffffffffffffff/a.html', prefix, origin), false);
  assert.equal(isOwnViewHref(origin + '/api/notes', prefix, origin), false);
  assert.equal(isOwnViewHref(null, prefix, origin), false);
  assert.equal(isOwnViewHref('about:blank', prefix, origin), false);
});

test('rememberShown adds once and keeps the newest', () => {
  assert.deepEqual(rememberShown([], 'a'), ['a']);
  assert.deepEqual(rememberShown(['a', 'b'], 'a'), ['b', 'a']);
  const many = Array.from({ length: 5 }, (_, i) => String(i));
  assert.deepEqual(rememberShown(many, 'x', 3), ['3', '4', 'x']);
});

test('isHtmlPath by extension, any case', () => {
  assert.equal(isHtmlPath('a/b.html'), true);
  assert.equal(isHtmlPath('B.HTM'), true);
  assert.equal(isHtmlPath('a.md'), false);
  assert.equal(isHtmlPath('html'), false);
  assert.equal(isHtmlPath('a.html.md'), false);
});

test('htmlRenameTarget keeps the extension when left out', () => {
  assert.equal(htmlRenameTarget('dir/new', 'dir/old.html'), 'dir/new.html');
  assert.equal(htmlRenameTarget('dir/new.htm', 'dir/old.html'), 'dir/new.htm');
  assert.equal(htmlRenameTarget('New.HTML', 'old.htm'), 'New.HTML');
  assert.equal(htmlRenameTarget('x', 'old.HTM'), 'x.HTM');
});
