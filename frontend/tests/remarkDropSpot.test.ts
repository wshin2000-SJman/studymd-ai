import { test } from 'node:test';
import assert from 'node:assert/strict';
import remarkDropSpot from '../src/utils/remarkDropSpot.ts';

const mark = { type: 'html', value: '<!-- mtl-drop-spot -->' };
const run = (children: unknown[]) => {
  const tree = { type: 'root', children } as never;
  (remarkDropSpot() as (t: unknown) => void)(tree);
  return (tree as { children: { type: string }[] }).children;
};

test('first block-level marker becomes a drop-spot div, second stays html', () => {
  const out = run([{ ...mark }, { ...mark }]);
  assert.equal(out[0].type, 'mtlDropSpot');
  assert.deepEqual((out[0] as { data?: unknown }).data, {
    hName: 'div',
    hProperties: { className: ['mtl-drop-spot'] },
  });
  assert.equal(out[1].type, 'html');
});

test('inline html in a paragraph is not converted', () => {
  const out = run([{ type: 'paragraph', children: [{ ...mark }] }, { ...mark }]);
  assert.equal((out[0] as { children: { type: string }[] }).children[0].type, 'html');
  assert.equal(out[1].type, 'mtlDropSpot');
});

test('marker inside a list item or blockquote converts; fenced code stays code', () => {
  const out = run([
    { type: 'code', value: '<!-- mtl-drop-spot -->' },
    { type: 'blockquote', children: [{ ...mark }] },
  ]);
  assert.equal(out[0].type, 'code');
  assert.equal((out[1] as { children: { type: string }[] }).children[0].type, 'mtlDropSpot');
  const list = run([{ type: 'list', children: [{ type: 'listItem', children: [{ ...mark }] }] }]);
  const item = (list[0] as unknown as { children: { children: { type: string }[] }[] }).children[0];
  assert.equal(item.children[0].type, 'mtlDropSpot');
});
