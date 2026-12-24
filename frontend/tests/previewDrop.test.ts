import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  groupPreviewBlocks,
  mapOffset,
  previewDropLineY,
  previewDropOffset,
  type PreviewBlock,
  type PreviewDropTarget,
} from '../src/utils/previewDrop.ts';
import { applyChanges, moveDropSpotChanges, placeDropSpotAtTopChanges, placeDropSpotChanges } from '../src/utils/dropSpot.ts';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkRehype from 'remark-rehype';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize from 'rehype-sanitize';
import rehypeKatex from 'rehype-katex';
import { REMARK_PLUGINS } from '../src/utils/remarkPlugins.ts';
import rehypeTopSourcePositions, { rehypeRecordTopPositions } from '../src/utils/rehypeTopSourcePositions.ts';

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

test('previewDropLineY: between the two blocks, above the first for top, below the last at the end', () => {
  assert.equal(previewDropLineY(blocks, { kind: 'top' }), -4);
  assert.equal(previewDropLineY(blocks, { kind: 'after', offset: 5 }), 25);
  assert.equal(previewDropLineY(blocks, { kind: 'after', offset: 12 }), 55);
  assert.equal(previewDropLineY(blocks, { kind: 'after', offset: 30 }), 104);
  assert.equal(previewDropLineY([], { kind: 'top' }), null);
  assert.equal(previewDropLineY(blocks, { kind: 'after', offset: 99 }), null);
});

test('previewDropLineY: a tall block — the line is drawn on the side the pin lands', () => {
  const tall = [
    { start: 0, end: 5, top: 0, bottom: 20 },
    { start: 7, end: 40, top: 30, bottom: 530 }, // e.g. a big formula
    { start: 42, end: 50, top: 540, bottom: 560 },
  ];
  // Upper half of the tall block: after block 0, line above the tall block.
  const upper = previewDropOffset(tall, 200);
  assert.deepEqual(upper, { kind: 'after', offset: 5 });
  assert.equal(previewDropLineY(tall, upper), 25);
  // Lower half: after the tall block, line below it.
  const lower = previewDropOffset(tall, 400);
  assert.deepEqual(lower, { kind: 'after', offset: 40 });
  assert.equal(previewDropLineY(tall, lower), 535);
});

test('groupPreviewBlocks: elements without offsets join the block before (or the first block)', () => {
  const g = groupPreviewBlocks([
    { item: 'lead' },
    { item: 'p1', start: 0, end: 4 },
    { item: 'math' },
    { item: 'p2', start: 10, end: 14 },
    { item: 'footnotes' },
  ]);
  assert.deepEqual(g, [
    { items: ['lead', 'p1', 'math'], anchor: 1, start: 0, end: 4 },
    { items: ['p2', 'footnotes'], anchor: 0, start: 10, end: 14 },
  ]);
  assert.deepEqual(groupPreviewBlocks([{ item: 'x' }]), []);
});

test('mapOffset: moves an offset from the shown text to the newer text', () => {
  const shown = 'aaa\n\nbbb\n\nccc\n';
  assert.equal(mapOffset(shown, shown, 7), 7);
  // Typed "XY" at the start of "ccc": offsets before keep, after shift by 2.
  const current = 'aaa\n\nbbb\n\nXYccc\n';
  assert.equal(mapOffset(shown, current, 8), 8);
  assert.equal(mapOffset(shown, current, 13), 15);
  // An offset inside a replaced part goes to the end of the new part.
  assert.equal(mapOffset('abcdef', 'abXYZef', 3), 5);
});

// ---- From the rendered preview to the marker's place -------------------------------------

/** The preview's top-level blocks for `md`, run through the same plugin chain as RichMarkdown
 *  (default sanitize schema; the app's only adds classes), each given a fake 80 px rect. */
function previewBlocks(md: string): { blocks: PreviewBlock[]; tags: string[] } {
  const p = unified()
    .use(remarkParse)
    .use(REMARK_PLUGINS)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(rehypeSanitize)
    .use(rehypeRecordTopPositions)
    .use(rehypeKatex, { throwOnError: false, strict: 'ignore' })
    .use(rehypeTopSourcePositions);
  const file = { value: md, data: {} };
  const tree = p.runSync(p.parse(md), file as never) as unknown as {
    children: { type: string; tagName?: string; properties?: Record<string, unknown> }[];
  };
  const els = tree.children.filter((c) => c.type === 'element');
  const groups = groupPreviewBlocks(
    els.map((el) => ({
      item: el.tagName ?? '',
      start: el.properties?.dataSrcStart as number | undefined,
      end: el.properties?.dataSrcEnd as number | undefined,
    }))
  );
  return {
    blocks: groups.map((g, i) => ({ start: g.start, end: g.end, top: i * 100, bottom: i * 100 + 80 })),
    tags: groups.map((g) => g.items.join('+')),
  };
}

/** The note after dropping on the lower half of preview block `i` (or the top when `i` is -1). */
function dropOn(md: string, i: number): string {
  const { blocks } = previewBlocks(md);
  const y = i === -1 ? -10 : i * 100 + 60;
  const target: PreviewDropTarget = previewDropOffset(blocks, y);
  return applyChanges(md, target.kind === 'top' ? placeDropSpotAtTopChanges(md) : placeDropSpotChanges(md, target.offset));
}

test('preview drop: after a list, a table, a fence and a $$ block lands after the whole block', () => {
  assert.equal(dropOn('- a\n- b\n\npara\n', 0), `- a\n- b\n${M}\n\npara\n`);
  const table = 'x\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nend\n';
  assert.equal(dropOn(table, 1), `x\n\n| a | b |\n| - | - |\n| 1 | 2 |\n${M}\n\nend\n`);
  const fence = 'x\n\n```\ncode\n```\n\nend\n';
  assert.equal(dropOn(fence, 1), `x\n\n\`\`\`\ncode\n\`\`\`\n${M}\n\nend\n`);
  const math = 'x\n\n$$\na^2\n$$\n\nend\n';
  assert.equal(dropOn(math, 1), `x\n\n$$\na^2\n$$\n${M}\n\nend\n`);
});

test('preview drop: above the first block goes to the very top', () => {
  assert.equal(dropOn('- a\n- b\n\npara\n', -1), `${M}\n- a\n- b\n\npara\n`);
});

test('preview drop: KaTeX, hr and raw html blocks have offsets; footnotes join the last block', () => {
  const md = 'p A\n\n$$\nx^2\n$$\n\n---\n\n<div>raw</div>\n\ntext[^1]\n\n[^1]: note\n';
  const { tags } = previewBlocks(md);
  assert.deepEqual(tags, ['p', 'span', 'hr', 'div', 'p+section']);
  assert.equal(dropOn(md, 1), md.replace('$$\n\n---', () => `$$\n${M}\n\n---`));
  assert.equal(dropOn(md, 2), md.replace('---\n', `---\n${M}\n`));
});

test('previewDropLineY: with footnotes folded into the last block, the line sits where the marker renders', () => {
  const withNotes = [
    { start: 0, end: 5, top: 0, bottom: 20 },
    // p (30..50) followed by the footnotes section (60..200), one group.
    { start: 7, end: 12, top: 30, bottom: 200, markBottom: 50, markNextTop: 60 },
  ];
  const t = previewDropOffset(withNotes, 180);
  assert.deepEqual(t, { kind: 'after', offset: 12 });
  assert.equal(previewDropLineY(withNotes, t), 55);
});

test('addTopSourcePositions fallback: a lone block takes the gap, a run of them gets none', async () => {
  const { addTopSourcePositions } = await import('../src/utils/rehypeTopSourcePositions.ts');
  const el = (start?: number, end?: number) => ({
    type: 'element',
    tagName: 'x',
    properties: {} as Record<string, unknown>,
    position: start === undefined ? undefined : { start: { offset: start }, end: { offset: end } },
  });
  const src = 'p\n\n$$\na\n$$\n\n$$\nb\n$$\n\nq\n';
  const loneSrc = 'p\n\n$$\na\n$$\n\nq\n';
  const lone2 = { type: 'root', children: [el(0, 1), el(), el(loneSrc.indexOf('q'), loneSrc.length - 1)] };
  addTopSourcePositions(lone2, loneSrc);
  assert.deepEqual(
    [lone2.children[1].properties.dataSrcStart, lone2.children[1].properties.dataSrcEnd],
    [3, loneSrc.indexOf('$$\n\nq') + 2]
  );
  const run = { type: 'root', children: [el(0, 1), el(), el(), el(src.indexOf('q'), src.length - 1)] };
  addTopSourcePositions(run, src);
  assert.equal(run.children[1].properties.dataSrcStart, undefined);
  assert.equal(run.children[2].properties.dataSrcStart, undefined);
});

test('preview drop onto the pin\'s own place changes nothing (real and virtual pin)', () => {
  // Real marker after "a": dropping on the lower half of "a" (block 0) is where it already is.
  const md = `a\n\n${M}\n\nb\n`;
  const { blocks } = previewBlocks(md);
  const target = previewDropOffset(blocks, 60);
  assert.equal(target.kind, 'after');
  assert.deepEqual(moveDropSpotChanges(md, (target as { offset: number }).offset), []);
  // Marker at the very top: dropping above the first block is a no-op too.
  const top = `${M}\n\na\n\nb\n`;
  assert.deepEqual(previewDropOffset(previewBlocks(top).blocks, -10), { kind: 'top' });
  assert.deepEqual(moveDropSpotChanges(top, 'top'), []);
  // No marker: the virtual pin dropped after the last block writes nothing.
  const plain = 'a\n\nb\n';
  const pb = previewBlocks(plain).blocks;
  const end = previewDropOffset(pb, (pb.length - 1) * 100 + 60);
  assert.deepEqual(moveDropSpotChanges(plain, (end as { offset: number }).offset), []);
  // A real move from the preview still moves (the last block; this test's sanitize drops the pin's
  // class, so the pin's div is a block of its own here).
  const last = previewDropOffset(blocks, (blocks.length - 1) * 100 + 60);
  assert.notDeepEqual(moveDropSpotChanges(md, (last as { offset: number }).offset), []);
});

test('virtual preview pin sits above the footnotes section, where appended text shows', async () => {
  const { default: rehypeVirtualDropSpot } = await import('../src/utils/rehypeVirtualDropSpot.ts');
  const run = (md: string) => {
    const p = unified()
      .use(remarkParse)
      .use(REMARK_PLUGINS)
      .use(remarkRehype, { allowDangerousHtml: true })
      .use(rehypeRaw)
      .use(rehypeSanitize)
      .use(rehypeVirtualDropSpot);
    const tree = p.runSync(p.parse(md), { value: md, data: {} } as never) as unknown as {
      children: { type: string; tagName?: string; properties?: Record<string, unknown> }[];
    };
    return tree.children
      .filter((c) => c.type === 'element')
      .map((c) => ((c.properties?.className as string[] | undefined)?.includes('mtl-drop-spot--virtual') ? 'pin' : c.tagName));
  };
  assert.deepEqual(run('a\n\nb\n'), ['p', 'p', 'pin']);
  assert.deepEqual(run('a[^1]\n\n[^1]: note\n\nb\n'), ['p', 'p', 'pin', 'section']);
});
