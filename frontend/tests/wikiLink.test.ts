import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  backlinksFor,
  buildLinkGraph,
  limitGraph,
  newNotePathFor,
  parseWikiTarget,
  resolveWikiTarget,
} from '../src/utils/wikiLink.ts';
import type { NoteLinks } from '../src/types.ts';

const link = (target: string, line = 1, snippet = `[[${target}]]`) => ({ target, line, snippet });

test('resolve: path form', () => {
  const paths = ['b.md', 'f/b.md'];
  assert.equal(resolveWikiTarget('f/b', null, paths), 'f/b.md');
  assert.equal(resolveWikiTarget('/f/b.md', null, paths), 'f/b.md');
  assert.equal(resolveWikiTarget('g/b', null, paths), null);
  // a leading "/" means the notes root, even without a folder
  assert.equal(resolveWikiTarget('/b', 'f/a.md', paths), 'b.md');
});

test('resolve: same folder first, then shallowest', () => {
  const paths = ['b.md', 'x/b.md', 'y/z/b.md'];
  assert.equal(resolveWikiTarget('b', 'x/a.md', paths), 'x/b.md');
  assert.equal(resolveWikiTarget('b', 'q/a.md', paths), 'b.md');
  assert.equal(resolveWikiTarget('b', null, ['x/b.md', 'y/b.md']), 'x/b.md');
  assert.equal(resolveWikiTarget('missing', null, paths), null);
});

test('resolve: case, .md and NFC', () => {
  const paths = ['Note.md', '공부.md'];
  for (const t of ['Note.md', 'NOTE', 'note#Intro']) assert.equal(resolveWikiTarget(t, null, paths), 'Note.md');
  assert.equal(resolveWikiTarget('공부'.normalize('NFD'), null, paths), '공부.md');
  // macOS: paths may come in NFD; the path string is returned exactly as given
  const nfd = '공부'.normalize('NFD') + '.md';
  assert.equal(resolveWikiTarget('공부', null, [nfd]), nfd);
  assert.equal(resolveWikiTarget('up', null, ['Up.MD']), 'Up.MD');
});

test('parse: alias and heading', () => {
  assert.deepEqual(parseWikiTarget('a/b#H|보기'), { target: 'a/b', shown: '보기' });
  assert.deepEqual(parseWikiTarget(' c '), { target: 'c', shown: 'c' });
  assert.deepEqual(parseWikiTarget('d#Sec'), { target: 'd', shown: 'd#Sec' });
});

test('newNotePathFor', () => {
  assert.equal(newNotePathFor('n', 'x/a.md'), 'x/n');
  assert.equal(newNotePathFor('f/n', 'x/a.md'), 'f/n');
  assert.equal(newNotePathFor('n', null), 'n');
  assert.equal(newNotePathFor('n.md#H', 'a.md'), 'n');
  assert.equal(newNotePathFor('/n', 'x/a.md'), 'n');
});

test('backlinks: self and duplicates', () => {
  const paths = ['a.md', 'b.md'];
  const all: NoteLinks[] = [{ path: 'a.md', links: [link('b', 2, 'x [[b]]'), link('B', 5), link('a', 7)] }];
  assert.deepEqual(backlinksFor('b.md', all, paths), [
    { path: 'a.md', line: 2, snippet: 'x [[b]]' },
    { path: 'a.md', line: 5, snippet: '[[B]]' },
  ]);
  assert.deepEqual(backlinksFor('a.md', all, paths), []);
  // two links on one line count once
  const same: NoteLinks[] = [{ path: 'a.md', links: [link('b', 3), link('b', 3)] }];
  assert.equal(backlinksFor('b.md', same, paths).length, 1);
});

test('graph', () => {
  const paths = ['a.md', 'b.md', 'c.md'];
  const all: NoteLinks[] = [
    { path: 'a.md', links: [link('b'), link('missing'), link('a')] },
    { path: 'b.md', links: [link('a')] },
  ];
  assert.deepEqual(buildLinkGraph(all, paths), { nodes: paths, edges: [[0, 1]] });
});

test('limitGraph', () => {
  const graph = {
    nodes: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
    edges: [
      [0, 1],
      [0, 2],
    ] as [number, number][],
  };
  assert.deepEqual(limitGraph(graph, 2), { nodes: ['a.md', 'b.md'], edges: [[0, 1]], total: 5 });
  assert.deepEqual(limitGraph(graph, 10), { ...graph, total: 5 });
});
