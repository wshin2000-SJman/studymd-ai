import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewDropOffset } from '../src/utils/previewDrop.ts';
import { applyChanges, placeDropSpotChanges } from '../src/utils/dropSpot.ts';

const M = '<!-- mtl-drop-spot -->';
const blocks = [
  { start: 0, end: 5, top: 0, bottom: 20 },
  { start: 7, end: 12, top: 30, bottom: 50 },
  { start: 14, end: 30, top: 60, bottom: 100 },
];

test('previewDropOffset: above or over the upper half of the first block is the top', () => {
  assert.deepEqual(previewDropOffset(blocks, 5), { kind: 'top' });
  assert.deepEqual(previewDropOffset(blocks, -40), { kind: 'top' });
});

test('previewDropOffset: lower half of a block, or upper half of the next, is after that block', () => {
  assert.deepEqual(previewDropOffset(blocks, 15), { kind: 'after', offset: 5 });
  assert.deepEqual(previewDropOffset(blocks, 35), { kind: 'after', offset: 5 });
  assert.deepEqual(previewDropOffset(blocks, 45), { kind: 'after', offset: 12 });
});

test('previewDropOffset: below the last block is after it', () => {
  assert.deepEqual(previewDropOffset(blocks, 200), { kind: 'after', offset: 30 });
});

test('previewDropOffset: a gap between blocks goes to the nearer block edge', () => {
  // y=25 sits between block 0 (bottom 20) and block 1 (top 30): above block 1's middle.
  assert.deepEqual(previewDropOffset(blocks, 25), { kind: 'after', offset: 5 });
});

test('previewDropOffset: no blocks means the top', () => {
  assert.deepEqual(previewDropOffset([], 10), { kind: 'top' });
});

test('dropping after a list in the preview puts the marker after the whole list', () => {
  const md = '- a\n- b\n\npara\n';
  // The preview's top-level <ul> spans "- a\n- b" (offsets 0..7).
  const listEnd = md.indexOf('- b') + 3;
  const next = applyChanges(md, placeDropSpotChanges(md, listEnd));
  assert.equal(next, `- a\n- b\n${M}\n\npara\n`);
  assert.ok(!next.startsWith(`- a\n${M}`));
});

test('dropping after a table, a fence or a $$ block lands after the whole block', () => {
  const table = '| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n\nend\n';
  const tEnd = table.indexOf('| 4 |') + 5;
  assert.equal(applyChanges(table, placeDropSpotChanges(table, tEnd)), `| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n${M}\n\nend\n`);
  const fence = '```\nx\ny\n```\n\nend\n';
  const fEnd = fence.lastIndexOf('```') + 3;
  assert.equal(applyChanges(fence, placeDropSpotChanges(fence, fEnd)), `\`\`\`\nx\ny\n\`\`\`\n${M}\n\nend\n`);
  const math = '$$\na\nb\n$$\n\nend\n';
  const mEnd = math.lastIndexOf('$$') + 2;
  assert.equal(applyChanges(math, placeDropSpotChanges(math, mEnd)), `$$\na\nb\n$$\n${M}\n\nend\n`);
});
