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

test('marker inside a list item converts; blockquote and fenced code stays code', () => {
  const out = run([
    { type: 'code', value: '<!-- mtl-drop-spot -->' },
    { type: 'blockquote', children: [{ ...mark }] },
  ]);
  assert.equal(out[0].type, 'code');
  assert.equal((out[1] as { children: { type: string }[] }).children[0].type, 'html');
  const list = run([{ type: 'list', children: [{ type: 'listItem', children: [{ ...mark }] }] }]);
  const item = (list[0] as unknown as { children: { children: { type: string }[] }[] }).children[0];
  assert.equal(item.children[0].type, 'mtlDropSpot');
});

import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { REMARK_PLUGINS } from '../src/utils/remarkPlugins.ts';
import { hasDropSpot } from '../src/utils/dropSpot.ts';

/** How many drop-spot divs the preview draws for `md` (parsed like the preview, with the note text). */
function previewPins(md: string): number {
  const p = unified().use(remarkParse).use(REMARK_PLUGINS);
  const tree = p.runSync(p.parse(md), { value: md } as never) as unknown as { type: string; children?: unknown[] };
  let n = 0;
  const walk = (node: { type: string; children?: unknown[] }) => {
    if (node.type === 'mtlDropSpot') n++;
    for (const c of node.children ?? []) walk(c as { type: string; children?: unknown[] });
  };
  walk(tree);
  return n;
}

const M = '<!-- mtl-drop-spot -->';

test('preview and hasDropSpot agree: a marker inside $$ is not a marker', () => {
  const md = `a\n\n$$\n${M}\n$$\n`;
  assert.equal(hasDropSpot(md), false);
  assert.equal(previewPins(md), 0);
});

test('preview and hasDropSpot agree: a marker indented 4 spaces in a list is not a marker', () => {
  const md = `- a\n\n    ${M}\n`;
  assert.equal(hasDropSpot(md), false);
  assert.equal(previewPins(md), 0);
});

test('preview and hasDropSpot agree: the real marker after an ignored one is drawn once', () => {
  for (const md of [`$$\n${M}\n$$\n\n${M}\n`, `- a\n\n    ${M}\n\n${M}\n`, `a\n\n  ${M}\n`, `- a\n  ${M}\n`]) {
    assert.equal(hasDropSpot(md), true, md);
    assert.equal(previewPins(md), 1, md);
  }
});

test('same-level marker sets data-mode=same on the drop-spot div', () => {
  const out = run([{ type: 'html', value: '<!-- mtl-drop-spot:same -->' }]);
  assert.equal(out[0].type, 'mtlDropSpot');
  assert.deepEqual((out[0] as { data?: unknown }).data, {
    hName: 'div',
    hProperties: { className: ['mtl-drop-spot'], 'data-mode': 'same' },
  });
});
