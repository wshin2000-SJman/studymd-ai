import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChanges,
  applyDropSpotAnswer,
  DROP_SPOT_SAME_MARK,
  dropSpotLanding,
  findDropSpot,
  getDropSpotMode,
  hasDropSpot,
  insertAtDropSpot,
  moveDropSpotChanges,
  placeDropSpotAtTopChanges,
  placeDropSpotChanges,
  removeDropSpotChanges,
  shiftSnippetHeadings,
  stripDropSpots,
  tidySnippet,
  toggleDropSpotModeChanges,
} from '../src/utils/dropSpot.ts';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

const M = '<!-- mtl-drop-spot -->';

interface Node {
  type: string;
  value?: string;
  children?: Node[];
}
/** Parses like the preview does (GFM + math) and returns the root's children. */
const blocks = (md: string): Node[] =>
  (unified().use(remarkParse).use(remarkGfm).use(remarkMath).parse(md) as unknown as Node).children ?? [];
const place = (md: string, cursorAt: string, offset = 0): string =>
  applyChanges(md, placeDropSpotChanges(md, md.indexOf(cursorAt) + offset));
/** The marker stands as its own top-level block, and the note's other text is unchanged. */
function assertOwnBlock(before: string, after: string): void {
  assert.equal(stripDropSpots(after), before);
  assert.ok(blocks(after).some((b) => b.type === 'html' && b.value === M), 'marker is a top-level html block');
}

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

/* ---- the marker never splits a block (PR #20 review) ---- */

test('place: in a table the marker goes below the whole table, rows unchanged', () => {
  const md = '| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\nafter';
  const out = place(md, '| A');
  assert.equal(out, `| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n${M}\n\nafter`);
  assertOwnBlock(md, out);
  const table = blocks(out).find((b) => b.type === 'table');
  assert.equal(table?.children?.length, 3);
  // a clip dropped there keeps the table whole too
  const clipped = insertAtDropSpot(out, 'x').markdown;
  assert.equal(blocks(clipped).find((b) => b.type === 'table')?.children?.length, 3);
});

test('place: in a nested list the marker goes below the whole list', () => {
  const md = '- a\n  - b\n  - c\n- d\n\ntext';
  const out = place(md, '- b');
  assert.equal(out, `- a\n  - b\n  - c\n- d\n${M}\n\ntext`);
  assertOwnBlock(md, out);
  const list = blocks(out).find((b) => b.type === 'list');
  assert.equal(list?.children?.length, 2);
  assert.equal(list?.children?.[0].children?.find((c) => c.type === 'list')?.children?.length, 2);
});

test('place: a loose list and a lazy line stay in the list', () => {
  const loose = '- a\n\n- b\n\npara';
  const out = place(loose, '- a');
  assert.equal(out, `- a\n\n- b\n${M}\n\npara`);
  assertOwnBlock(loose, out);
  const lazy = '- a\nlazy\n\nz';
  const out2 = place(lazy, 'lazy');
  assert.equal(out2, `- a\nlazy\n${M}\n\nz`);
  assertOwnBlock(lazy, out2);
});

test('place: a list-looking line inside code above is not a list', () => {
  const md = '```\n- x\n```\npara\nmore';
  assert.equal(place(md, 'para'), `\`\`\`\n- x\n\`\`\`\npara\n${M}\nmore`);
  const nested = '- a\n  ```\n  code\n  ```\n  tail\n\nz';
  assert.equal(place(nested, 'tail'), `- a\n  \`\`\`\n  code\n  \`\`\`\n  tail\n${M}\n\nz`);
  assertOwnBlock(nested, place(nested, 'tail'));
});

test('place: a $$ block with blank lines inside is kept whole', () => {
  const md = '$$\na\n\nb\n$$\nnext';
  const out = place(md, 'a');
  assert.equal(out, `$$\na\n\nb\n$$\n${M}\nnext`);
  assertOwnBlock(md, out);
  assert.equal(blocks(out).filter((b) => b.type === 'math').length, 1);
});

test('place: an unclosed fence or $$ gets the marker above it, pressing again does not pile up', () => {
  const md = 'text\n```js\ncode';
  let out = place(md, 'code', 4);
  assert.equal(out, `text\n${M}\n\`\`\`js\ncode`);
  assertOwnBlock(md, out);
  for (let i = 0; i < 2; i++) out = applyChanges(out, placeDropSpotChanges(out, out.length));
  assert.equal(out.split(M).length - 1, 1);
  assert.equal(stripDropSpots(out), md);
  const math = 'x\n$$\na';
  const out2 = place(math, 'a', 1);
  assert.equal(out2, `x\n${M}\n$$\na`);
});

test('place: plain paragraph lines and headings get the marker right below', () => {
  const md = 'para\n## H\nmore';
  assert.equal(place(md, 'para'), `para\n${M}\n## H\nmore`);
  assert.equal(place(md, '## H'), `para\n## H\n${M}\nmore`);
  assertOwnBlock(md, place(md, 'para'));
});

test('place: a setext heading, a quote and an HTML block are kept whole', () => {
  const setext = 'Title\n===\nx';
  assert.equal(place(setext, 'Title'), `Title\n===\n${M}\nx`);
  assertOwnBlock(setext, place(setext, 'Title'));
  const quote = '> a\n> b\n\nc';
  assert.equal(place(quote, '> a'), `> a\n> b\n${M}\n\nc`);
  assertOwnBlock(quote, place(quote, '> a'));
  const html = '<details>\n<summary>s</summary>\ninner\n</details>\n\nafter';
  // an HTML block swallows a line right below it, so the marker goes after the blank line
  assert.equal(place(html, 'inner'), `<details>\n<summary>s</summary>\ninner\n</details>\n\n${M}\nafter`);
  assertOwnBlock(html, place(html, 'inner'));
  const htmlAtEnd = '<details>\ninner\n</details>';
  const out = place(htmlAtEnd, 'inner');
  assert.equal(out, `<details>\ninner\n</details>\n\n${M}`);
  assert.ok(blocks(out).some((b) => b.type === 'html' && b.value === M));
});

/* ---- a snippet cut off mid-block is closed before it lands ---- */

test('tidySnippet: an open fence or $$ at the end is closed with the same fence', () => {
  assert.equal(tidySnippet('```python\nprint(1)'), '```python\nprint(1)\n```');
  assert.equal(tidySnippet('~~~~\ncode'), '~~~~\ncode\n~~~~');
  assert.equal(tidySnippet('  ```\na'), '```\na\n```');
  assert.equal(tidySnippet('$$\nx = 1'), '$$\nx = 1\n$$');
  assert.equal(tidySnippet('```\na\n```'), '```\na\n```');
  assert.equal(tidySnippet('$$\nx\n$$\n\ntext'), '$$\nx\n$$\n\ntext');
  assert.equal(tidySnippet('inline $$x$$ ok'), 'inline $$x$$ ok');
});

test('insertAtDropSpot: a cut-off code answer does not swallow the note below', () => {
  const md = `a\n\n${M}\n\nb`;
  const out = insertAtDropSpot(md, '```python\nprint(1)').markdown;
  assert.equal(out, `a\n\n\`\`\`python\nprint(1)\n\`\`\`\n\n${M}\n\nb`);
  assert.ok(findDropSpot(out));
  assert.equal(blocks(out).at(-1)?.type, 'paragraph');
});

test('tidySnippet: a snippet starting on a nested item keeps its levels', () => {
  assert.equal(tidySnippet('\n    - a1\n    - a2\n- B\n'), '- a1\n- a2\n- B');
  assert.equal(tidySnippet('  - a1\n    - deep'), '- a1\n  - deep');
});

test('placeDropSpotAtTopChanges: marker line at the very top', () => {
  const md = 'a\n\nb\n';
  assert.equal(applyChanges(md, placeDropSpotAtTopChanges(md)), `${M}\na\n\nb\n`);
});

test('placeDropSpotAtTopChanges: an existing marker moves to the top', () => {
  const md = `a\n${M}\nb`;
  assert.equal(applyChanges(md, placeDropSpotAtTopChanges(md)), `${M}\na\nb`);
});

test('placeDropSpotAtTopChanges: CRLF note gets a CRLF marker line', () => {
  const md = 'a\r\nb\r\n';
  assert.equal(applyChanges(md, placeDropSpotAtTopChanges(md)), `${M}\r\na\r\nb\r\n`);
});

test('placeDropSpotAtTopChanges: already at the top changes nothing', () => {
  assert.deepEqual(placeDropSpotAtTopChanges(`${M}\na`), []);
});

test('placeDropSpotChanges: CRLF note keeps every other line byte-identical', () => {
  const md = 'a\r\n\r\nb\r\n';
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 0)), `a\r\n${M}\r\n\r\nb\r\n`);
});

test('dropSpotLanding: matches where placeDropSpotChanges puts the marker', () => {
  const cases: [string, string][] = [
    ['a\nb\n\nc\n', 'a'],
    ['intro\n\n- x\n- y\n  more\n\nafter\n', '- x'],
    ['t\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nz\n', '| 1'],
    ['p\n\n```\ncode\nmore\n```\n\nq\n', 'code'],
    ['p\n\n$$\nx^2\n$$\nq\n', 'x^2'],
    ['# H\npara\n', '# H'],
  ];
  for (const [md, at] of cases) {
    const placed = applyChanges(md, placeDropSpotChanges(md, md.indexOf(at)));
    assert.equal(dropSpotLanding(md, md.indexOf(at)).offset, placed.indexOf(M), `${JSON.stringify(md)} at ${at}`);
  }
});

test('dropSpotLanding: after the last line without a break -> md.length', () => {
  assert.deepEqual(dropSpotLanding('a\nb', 3), { offset: 3, blankBefore: false });
});

test('dropSpotLanding: an old marker is ignored when finding the slot', () => {
  const md = `- x\n${M}\n- y\n\nz\n`;
  const placed = applyChanges(md, placeDropSpotChanges(md, 0));
  // The old marker line is removed, so offsets after it shift by its length.
  assert.equal(dropSpotLanding(md, 0).offset - (M.length + 1), placed.indexOf(M));
});

test('dropSpotLanding: an HTML block ending the note gets a blank line before the marker', () => {
  const md = 'p\n\n<details>\nx\n</details>';
  const landing = dropSpotLanding(md, md.indexOf('x'));
  assert.deepEqual(landing, { offset: md.length, blankBefore: true });
  const placed = applyChanges(md, placeDropSpotChanges(md, md.indexOf('x')));
  assert.equal(placed, `${md}\n\n${M}`);
  // The marker sits one blank line below the note's last line.
  assert.equal(placed.indexOf(M), landing.offset + 2);
  assert.equal(dropSpotLanding('a\n\nb\n', 0).blankBefore, false);
});

test('markers inside $$ are not found, but placing, removing and stripping take them out', () => {
  const md = `a\n\n$$\n${M}\n$$\n`;
  assert.equal(findDropSpot(md), null);
  assert.equal(stripDropSpots(md), 'a\n\n$$\n$$\n');
  assert.equal(applyChanges(md, removeDropSpotChanges(md)), 'a\n\n$$\n$$\n');
  assert.equal(applyChanges(md, placeDropSpotChanges(md, 1)), `a\n${M}\n\n$$\n$$\n`);
  assert.equal(applyChanges(md, placeDropSpotAtTopChanges(md)), `${M}\na\n\n$$\n$$\n`);
});

test('an unclosed $$ hides a later marker from finding, but a new placement removes the stale one', () => {
  const md = `$$ x\ny\n\n${M}\n`;
  assert.equal(findDropSpot(md), null);
  assert.equal(stripDropSpots(md), '$$ x\ny\n\n');
  const placed = applyChanges(md, placeDropSpotAtTopChanges(md));
  assert.equal(placed.split(M).length - 1, 1);
  assert.ok(placed.startsWith(M));
});

// ---- Dragging the pin onto its own place changes nothing (final review I1) ------------------

test('moveDropSpotChanges: a drop onto the marker line itself is a no-op', () => {
  for (const md of [`# H\n${M}\n- a\n- b\n\nZ`, `X\n${M}\nY\n\nZ`, `X\n\nY\n${M}\n`]) {
    const at = md.indexOf(M);
    assert.deepEqual(moveDropSpotChanges(md, at), [], md);
    assert.deepEqual(moveDropSpotChanges(md, at + 5), [], md);
    assert.deepEqual(moveDropSpotChanges(md, at + M.length), [], md);
  }
});

test('moveDropSpotChanges: a landing that only swaps blank lines is a no-op', () => {
  const md = `a\n\n${M}\n\nb`;
  // Right below "a" is the same place on screen (only blank lines between).
  assert.deepEqual(moveDropSpotChanges(md, 0), []);
  assert.deepEqual(moveDropSpotChanges(`${M}\n\na`, 'top'), []);
});

test('moveDropSpotChanges: the virtual pin dropped at the end writes nothing', () => {
  const md = 'a\n\nb\n';
  assert.deepEqual(moveDropSpotChanges(md, md.length), []);
  assert.deepEqual(moveDropSpotChanges(md, md.indexOf('b')), []);
  assert.deepEqual(moveDropSpotChanges('', 0), []);
});

test('moveDropSpotChanges: a real move still moves', () => {
  const md = `a\n\n${M}\n\nb\n`;
  assert.equal(applyChanges(md, moveDropSpotChanges(md, md.indexOf('b'))), `a\n\n\nb\n${M}\n`);
  assert.equal(applyChanges(md, moveDropSpotChanges(md, 'top')), `${M}\na\n\n\nb\n`);
  const plain = 'a\n\nb\n';
  assert.equal(applyChanges(plain, moveDropSpotChanges(plain, 0)), `a\n${M}\n\nb\n`);
});

test('moveDropSpotChanges: a stale marker inside $$ is not counted as text before the pin', () => {
  // The stale marker goes away with the move; counting it made this real move look like a no-op.
  const md = `$$\n${M}\n$$\n\nq\n\n${M}\n\n12345678901234567890\n\nr\n`;
  const moved = applyChanges(md, moveDropSpotChanges(md, md.indexOf('12345')));
  assert.equal(moved, `$$\n$$\n\nq\n\n\n12345678901234567890\n${M}\n\nr\n`);
  // No real marker (the only one is stale, inside $$): a wobble of the virtual pin writes nothing.
  const stale = `a\n\n$$\n${M}\n$$\n\nb\n`;
  assert.equal(findDropSpot(stale), null);
  assert.deepEqual(moveDropSpotChanges(stale, stale.length), []);
  assert.deepEqual(moveDropSpotChanges(stale, stale.indexOf('b')), []);
});

/* ---- heading level shifting & child/same mode ---- */

test('insertAtDropSpot (child mode): shifts snippet headings under nearest heading above', () => {
  const md = `## 1단계: LLM의 원리\n\n본문\n\n${M}\n`;
  const snippet = '## 1. Q, K, V 행렬\n\n### Query\n\n```python\n# code comment\n```';
  const out = insertAtDropSpot(md, snippet).markdown;
  assert.equal(
    out,
    `## 1단계: LLM의 원리\n\n본문\n\n### 1. Q, K, V 행렬\n\n#### Query\n\n\`\`\`python\n# code comment\n\`\`\`\n\n${M}\n`,
  );
});

test('insertAtDropSpot (same mode): aligns snippet top heading to nearest heading above', () => {
  const S = DROP_SPOT_SAME_MARK;
  const md = `## 1단계: LLM의 원리\n\n${S}\n`;
  assert.equal(
    insertAtDropSpot(md, '# 2단계: 파인튜닝\n\n## LoRA').markdown,
    `## 1단계: LLM의 원리\n\n## 2단계: 파인튜닝\n\n### LoRA\n\n${S}\n`,
  );
  assert.equal(
    insertAtDropSpot(md, '### 2단계: 파인튜닝\n\n#### LoRA').markdown,
    `## 1단계: LLM의 원리\n\n## 2단계: 파인튜닝\n\n### LoRA\n\n${S}\n`,
  );
});

test('insertAtDropSpot: headings pushed past H6 become bold lines', () => {
  const md = `##### 깊은 절\n\n${M}\n`;
  const out = insertAtDropSpot(md, '## A\n\n### B\n\n#### **C**').markdown;
  assert.equal(out, `##### 깊은 절\n\n###### A\n\n**B**\n\n**C**\n\n${M}\n`);
});

test('insertAtDropSpot: no heading above or fenced heading above leaves snippet headings alone', () => {
  const noHead = `plain\n\n${M}\n`;
  assert.equal(insertAtDropSpot(noHead, '## Title').markdown, `plain\n\n## Title\n\n${M}\n`);
  const fencedHead = `\`\`\`md\n## Fake\n\`\`\`\n\n${M}\n`;
  assert.equal(insertAtDropSpot(fencedHead, '## Title').markdown, `\`\`\`md\n## Fake\n\`\`\`\n\n## Title\n\n${M}\n`);
});

test('insertAtDropSpot: setext heading above is detected as parent level', () => {
  const md = `Section\n-------\n\n${M}\n`;
  assert.equal(insertAtDropSpot(md, '## Sub').markdown, `Section\n-------\n\n### Sub\n\n${M}\n`);
});

test('shiftSnippetHeadings: ignores headings inside $$ math blocks and handles setext in snippet', () => {
  assert.equal(shiftSnippetHeadings('$$\n# not a heading\n$$\n\n## Real', 3), '$$\n# not a heading\n$$\n\n### Real');
  assert.equal(shiftSnippetHeadings('Title\n=====\n\nBody', 3), '### Title\n\nBody');
});

test('toggleDropSpotModeChanges, stripDropSpots and moveDropSpotChanges preserve/handle :same', () => {
  const S = DROP_SPOT_SAME_MARK;
  const md = `## H\n\n${M}\n\nTail\n`;
  assert.equal(getDropSpotMode(md), 'child');
  const toggled = applyChanges(md, toggleDropSpotModeChanges(md));
  assert.equal(toggled, `## H\n\n${S}\n\nTail\n`);
  assert.equal(getDropSpotMode(toggled), 'same');
  // Dragging a :same pin to another place preserves :same
  const moved = applyChanges(toggled, moveDropSpotChanges(toggled, 'top'));
  assert.equal(moved, `${S}\n## H\n\n\nTail\n`);
  assert.equal(getDropSpotMode(moved), 'same');
  const back = applyChanges(toggled, toggleDropSpotModeChanges(toggled));
  assert.equal(back, md);
  assert.equal(stripDropSpots(`a\n${S}\nb\n`), 'a\nb\n');
});
