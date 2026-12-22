import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChanges,
  applyDropSpotAnswer,
  findDropSpot,
  hasDropSpot,
  insertAtDropSpot,
  placeDropSpotChanges,
  removeDropSpotChanges,
  stripDropSpots,
} from '../src/utils/dropSpot.ts';

const M = '<!-- mtl-drop-spot -->';

test('findDropSpot: finds marker line offsets', () => {
  assert.deepEqual(findDropSpot(`a\n${M}\nb`), { from: 2, to: 24 });
  assert.equal(hasDropSpot(`a\n${M}\nb`), true);
  assert.equal(hasDropSpot('a\nb'), false);
});

test('findDropSpot: surrounding spaces allowed', () => {
  assert.deepEqual(findDropSpot(`a\n  ${M}  \nb`), { from: 2, to: 28 });
});

test('findDropSpot: ignores fenced marker, first one wins', () => {
  assert.equal(findDropSpot('```\n' + M + '\n```'), null);
  assert.equal(hasDropSpot('```\n' + M + '\n```'), false);
  assert.deepEqual(findDropSpot(`${M}\n${M}`), { from: 0, to: 22 });
  assert.deepEqual(findDropSpot('```\n' + M + '\n```\n' + M), { from: 31, to: 53 });
});

test('insertAtDropSpot: puts snippets above the marker in order', () => {
  const a = insertAtDropSpot(`# T\n\n${M}\n`, 'Part 1');
  assert.deepEqual(a, { markdown: `# T\n\nPart 1\n\n${M}\n`, usedSpot: true });
  const b = insertAtDropSpot(a.markdown, 'Part 2');
  assert.equal(b.markdown, `# T\n\nPart 1\n\nPart 2\n\n${M}\n`);
});

test('insertAtDropSpot: marker under a list line', () => {
  assert.equal(insertAtDropSpot(`- a\n${M}`, 'x').markdown, `- a\n\nx\n\n${M}`);
});

test('insertAtDropSpot: marker at the very top', () => {
  assert.equal(insertAtDropSpot(`${M}\nrest`, ' x ').markdown, `x\n\n${M}\nrest`);
});

test('insertAtDropSpot: without marker appends like before', () => {
  assert.deepEqual(insertAtDropSpot('abc  \n', ' x '), { markdown: 'abc\n\nx\n', usedSpot: false });
  assert.deepEqual(insertAtDropSpot('', 'x'), { markdown: 'x\n', usedSpot: false });
});

test('insertAtDropSpot: CRLF note', () => {
  assert.equal(
    insertAtDropSpot(`a\r\n${M}\r\n`, 'x').markdown,
    `a\r\n\r\nx\r\n\r\n${M}\r\n`,
  );
});

test('placeDropSpotChanges: after the cursor line', () => {
  assert.equal(applyChanges('l1\nl2\nl3', placeDropSpotChanges('l1\nl2\nl3', 4)), `l1\nl2\n${M}\nl3`);
});

test('placeDropSpotChanges: old marker is removed', () => {
  const md = `l1\nl2\nl3\n${M}`;
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 4)), `l1\nl2\n${M}\nl3`);
  const md2 = `${M}\nl1\nl2\n`;
  assert.equal(applyChanges(md2, placeDropSpotChanges(md2, md2.length - 2)), `l1\nl2\n${M}\n`);
});

test('placeDropSpotChanges: cursor on last line without newline', () => {
  const md = 'l1\nl2';
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 5)), `l1\nl2\n${M}`);
});

test('placeDropSpotChanges: cursor inside a fence goes after the closing fence', () => {
  const md = 'a\n```\ncode\n```\nb';
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 8)), `a\n\`\`\`\ncode\n\`\`\`\n${M}\nb`);
});

test('placeDropSpotChanges: fenced marker is left alone', () => {
  const md = '```\n' + M + '\n```\nx';
  assert.equal(applyChanges(md, placeDropSpotChanges(md, md.length)), md + `\n${M}`);
});

test('removeDropSpotChanges: removes line and break, keeps fenced marker', () => {
  assert.equal(applyChanges(`a\n${M}\nb`, removeDropSpotChanges(`a\n${M}\nb`)), 'a\nb');
  assert.equal(applyChanges(`a\n${M}`, removeDropSpotChanges(`a\n${M}`)), 'a');
  const f = '```\n' + M + '\n```';
  assert.equal(applyChanges(f, removeDropSpotChanges(f)), f);
  assert.deepEqual(removeDropSpotChanges('abc'), []);
});

test('stripDropSpots: removes every unfenced marker', () => {
  assert.equal(stripDropSpots(`a\n${M}\nb\n${M}\n`), 'a\nb\n');
  const f = '```\n' + M + '\n```\n' + M;
  assert.equal(stripDropSpots(f), '```\n' + M + '\n```\n'.slice(0, -1));
});

test('CRLF: no marker appends with CRLF', () => {
  assert.equal(insertAtDropSpot('a\r\n', 'x').markdown, 'a\r\n\r\nx\r\n');
});

test('CRLF: place, remove, strip', () => {
  const md = 'l1\r\nl2\r\nl3';
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 4)), `l1\r\nl2\r\n${M}\r\nl3`);
  const md2 = `l1\r\n${M}\r\nl2\r\n`;
  assert.equal(applyChanges(md2, removeDropSpotChanges(md2)), 'l1\r\nl2\r\n');
  assert.equal(stripDropSpots(md2), 'l1\r\nl2\r\n');
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 9)), `l1\r\nl2\r\nl3\r\n${M}`);
});

test('mixed endings: findDropSpot and place offsets', () => {
  const md = `a\r\nb\n${M}\nc`;
  assert.deepEqual(findDropSpot(md), { from: 5, to: 27 });
  const m2 = 'a\r\nb\nc\r\nd';
  assert.equal(applyChanges(m2, placeDropSpotChanges(m2, 5)), `a\r\nb\nc\r\n${M}\r\nd`);
});

test('placeDropSpotChanges: adjacent fenced blocks use the first block end', () => {
  const md = '```\na\n```\n```\nb\n```\n';
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 5)), `\`\`\`\na\n\`\`\`\n${M}\n\`\`\`\nb\n\`\`\`\n`);
});

test('applyDropSpotAnswer renumbers footnotes, defs go to note end, body above the marker', () => {
  const md = `Intro[^1]\n\n${M}\n\nTail\n\n[^1]: old\n`;
  const out = applyDropSpotAnswer(md, 'Answer[^1]\n\n[^1]: why');
  assert.ok(out.markdown.includes(`Answer[^2]\n\n${M}`));
  assert.ok(out.markdown.trimEnd().endsWith('[^2]: why'));
  assert.ok(out.markdown.indexOf('[^1]: old') < out.markdown.indexOf('[^2]: why'));
  assert.equal(out.usedSpot, true);
});

test('applyDropSpotAnswer without footnotes is a plain insert', () => {
  const out = applyDropSpotAnswer(`A\n\n${M}\n`, 'Hello');
  assert.equal(out.markdown, `A\n\nHello\n\n${M}\n`);
});

test('findDropSpot: 4+ leading spaces is code, not a marker', () => {
  assert.equal(findDropSpot(`a\n    ${M}\nb`), null);
  assert.notEqual(findDropSpot(`a\n   ${M}\nb`), null);
});

test('insertAtDropSpot: CRLF note with multi-line snippet uses CRLF only', () => {
  const r = insertAtDropSpot(`a\r\n\r\n${M}\r\nz`, 'x\ny\n\nw');
  assert.equal(r.markdown, `a\r\n\r\nx\r\ny\r\n\r\nw\r\n\r\n${M}\r\nz`);
  assert.ok(!/(^|[^\r])\n/.test(r.markdown));
});

test('insertAtDropSpot: line before the marker keeps its trailing spaces', () => {
  const r = insertAtDropSpot(`keep  \n${M}\n`, 'x');
  assert.ok(r.markdown.startsWith('keep  \n\nx\n\n'));
});

test('insertAtDropSpot/applyDropSpotAnswer: marker inside snippet is stripped', () => {
  const r = insertAtDropSpot(`a\n\n${M}\n`, `x\n${M}\ny`);
  assert.equal(r.markdown.split(M).length - 1, 1);
  const r2 = applyDropSpotAnswer(`a\n\n${M}\n`, `q\n${M}\nz`);
  assert.equal(r2.markdown.split(M).length - 1, 1);
  const r3 = insertAtDropSpot(`a`, `x\n${M}`);
  assert.ok(!r3.markdown.includes(M));
});
