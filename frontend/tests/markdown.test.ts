import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyFollowUpToMarkdown,
  computeFenceMask,
  countTextStats,
  extractFootnotes,
  extractToc,
  findBlockEnd,
  findFootnote,
  formatFootnoteDefinition,
  headingPlainText,
  insertBlockAt,
  isRemoteUrl,
  locateSelection,
  markdownExtrasNeeded,
  renumberAnswerFootnotes,
  resolveSelectionInBlocks,
  slugifyHeading,
  stableToc,
  toggleTaskAtLine,
} from '../src/utils/markdown.ts';
import { highlightTree } from '../src/utils/remarkHighlight.ts';

/* ---------------- fences ---------------- */

test('fence: closing must use same char and be at least as long', () => {
  const md = ['````', '```', 'still code', '````', 'text'].join('\n');
  assert.deepEqual(computeFenceMask(md), [true, true, true, true, false]);
});

test('fence: tilde fence is not closed by backticks', () => {
  const md = ['~~~', '```', '~~~', 'after'].join('\n');
  assert.deepEqual(computeFenceMask(md), [true, true, true, false]);
});

test('fence: 4-space indent is not a fence; up to 3 spaces is', () => {
  assert.deepEqual(computeFenceMask('    ```\nx'), [false, false]);
  assert.deepEqual(computeFenceMask('   ```\nx\n   ```'), [true, true, true]);
});

test('fence: backtick info string cannot contain backtick (inline code line)', () => {
  assert.deepEqual(computeFenceMask('```a`b```\n# head'), [false, false]);
});

test('fence: unclosed fence runs to the end', () => {
  assert.deepEqual(computeFenceMask('a\n```\n# not heading'), [false, true, true]);
});

/* ---------------- slugs / toc ---------------- */

test('slug: heading with link, code, math and emoji', () => {
  assert.equal(headingPlainText('[링크](http://x.com) `code` $x^2$ 🚀 **굵게**'), '링크 code x^2 🚀 굵게');
  const toc = extractToc('# [링크](http://x.com) 제목\n## `code` and $x$\n### 🚀 Launch');
  assert.deepEqual(
    toc.map((t) => t.id),
    ['링크-제목', 'code-and-x', slugifyHeading('🚀 Launch')]
  );
  assert.equal(toc[0].text, '링크 제목');
});

test('slug: duplicates get -1, -2 and empty heading falls back', () => {
  const toc = extractToc('# A\n# A\n# A\n#\n');
  assert.deepEqual(toc.map((t) => t.id), ['a', 'a-1', 'a-2', 'heading-4']);
});

test('toc: ignores headings in code fences and blockquotes/lists, keeps line numbers', () => {
  const md = ['# One', '```', '# fake', '```', '> # quoted', '- # listed', '  ## Two  ##'].join('\n');
  const toc = extractToc(md);
  assert.deepEqual(toc.map((t) => [t.text, t.line, t.level]), [
    ['One', 1, 1],
    ['Two', 7, 2],
  ]);
});

/* ---------------- footnotes ---------------- */

test('footnote lookup works for named keys like [^Note] and [^설명]', () => {
  const map = extractFootnotes('a[^Note] b[^설명]\n\n[^Note]: first\n[^설명]: 두번째\n    more');
  assert.deepEqual(findFootnote(map, 'note'), { key: 'Note', body: 'first' });
  assert.deepEqual(findFootnote(map, encodeURIComponent('설명')), { key: '설명', body: '두번째\nmore' });
  assert.equal(findFootnote(map, 'missing'), null);
});

test('footnote definitions inside code fences are ignored', () => {
  const map = extractFootnotes('```\n[^1]: not real\n```\n[^2]: real');
  assert.deepEqual(Object.keys(map), ['2']);
});

test('footnote def: answer starting with a list goes on the next line, indented', () => {
  const def = formatFootnoteDefinition('3', '- a\n- b\n\nmore', '**word** —');
  assert.equal(def, '[^3]: **word** —\n\n    - a\n    - b\n\n    more');
});

test('footnote def: paragraph answer stays on first line, continuation indented', () => {
  assert.equal(formatFootnoteDefinition('1', 'one\n\ntwo'), '[^1]: one\n\n    two');
});

test('AI footnotes inside the answer are renumbered and pulled out', () => {
  const r = renumberAnswerFootnotes('see[^1] and[^x]\n\n[^1]: one\n[^x]: ex', 5);
  assert.equal(r.body, 'see[^5] and[^6]');
  assert.deepEqual(r.definitions, ['[^5]: one', '[^6]: ex']);
});

test('footnote: inserted after selected word using exact offsets, not first match', () => {
  const md = 'apple pie.\n\nI like apple.\n';
  const second = md.lastIndexOf('apple');
  const r = applyFollowUpToMarkdown(
    md,
    { text: 'apple', start: second, end: second + 5, sourceSlice: 'apple' },
    'q',
    'A fruit.',
    'footnote'
  );
  assert.equal(r.located, true);
  assert.equal(r.footnoteNumber, 1);
  assert.ok(r.updatedMarkdown.startsWith('apple pie.\n\nI like apple[^1].'));
  assert.ok(r.updatedMarkdown.includes('\n---\n\n[^1]: **apple** — A fruit.\n'));
});

test('footnote: never placed inside a code fence', () => {
  const md = 'intro\n\n```js\nconst x = 1;\n```\nafter\n';
  const pos = md.indexOf('const x');
  const r = applyFollowUpToMarkdown(
    md,
    { text: 'const x', start: pos, end: pos + 7 },
    '',
    'ans',
    'footnote'
  );
  const lines = r.updatedMarkdown.split('\n');
  assert.equal(lines[3], 'const x = 1;');
  assert.equal(lines[4], '```');
  assert.equal(lines[6], '[^1]');
  assert.equal(lines[8], 'after');
});

test('footnote: moved out of inline code and link text', () => {
  const md = 'use `foo bar` and [some link](http://x) here';
  let pos = md.indexOf('foo');
  let r = applyFollowUpToMarkdown(md, { text: 'foo', start: pos, end: pos + 3 }, '', 'a', 'footnote');
  assert.ok(r.updatedMarkdown.startsWith('use `foo bar`[^1] and'));
  pos = md.indexOf('some');
  r = applyFollowUpToMarkdown(md, { text: 'some', start: pos, end: pos + 4 }, '', 'a', 'footnote');
  assert.ok(r.updatedMarkdown.startsWith('use `foo bar` and [some link](http://x)[^1] here'));
});

test('follow-up: not found -> unchanged unless append is chosen', () => {
  const md = 'hello world\n';
  const r = applyFollowUpToMarkdown(md, { text: 'missing' }, '', 'a', 'below_callout');
  assert.equal(r.located, false);
  assert.equal(r.updatedMarkdown, md);
  const r2 = applyFollowUpToMarkdown(md, { text: 'missing' }, '', 'a', 'below_callout', {
    appendIfNotFound: true,
  });
  assert.equal(r2.updatedMarkdown, 'hello world\n\n> [!note] missing 추가 설명\n> a\n');
});

test('follow-up: stale offsets fall back to search', () => {
  const md = 'xx target yy';
  const r = locateSelection(md, { text: 'target', start: 0, end: 6, sourceSlice: 'target' });
  assert.deepEqual(r, { start: 3, end: 9 });
});

test('details summary: one line, HTML escaped', () => {
  const md = 'para <b> one\n';
  const r = applyFollowUpToMarkdown(md, { text: 'para <b>\none' }, 'why <x>?', 'ans', 'below_details');
  assert.ok(r.updatedMarkdown.includes('<summary><strong>💡 para &lt;b&gt; one — why &lt;x&gt;?</strong></summary>'));
});

test('follow-up keeps CRLF line endings', () => {
  const md = 'one\r\ntwo\r\n\r\nthree\r\n';
  const r = applyFollowUpToMarkdown(md, { text: 'one' }, '', 'a\nb', 'below_callout');
  assert.equal(r.updatedMarkdown, 'one\r\ntwo\r\n\r\n> [!note] one 추가 설명\r\n> a\r\n> b\r\n\r\nthree\r\n');
});

/* ---------------- insert below ---------------- */

test('insert below: end of paragraph, not into the next section', () => {
  const md = 'para line 1\npara line 2\n## Next\nbody';
  const end = findBlockEnd(md, 2);
  assert.equal(md.slice(0, end), 'para line 1\npara line 2');
  assert.equal(insertBlockAt(md, end, 'X'), 'para line 1\npara line 2\n\nX\n\n## Next\nbody');
});

test('insert below: selection inside fence -> after closing fence', () => {
  const md = 'a\n\n```\ncode\n\nmore\n```\nb';
  const end = findBlockEnd(md, md.indexOf('code'));
  assert.equal(md.slice(0, end), 'a\n\n```\ncode\n\nmore\n```');
});

test('insert below: list item stops before next item; table kept whole', () => {
  const list = '- one\n  cont\n- two\n';
  assert.equal(list.slice(0, findBlockEnd(list, 2)), '- one\n  cont');
  const table = 'text\n\n| a | b |\n|---|---|\n| 1 | 2 |\nafter';
  assert.equal(table.slice(0, findBlockEnd(table, table.indexOf('a |'))), 'text\n\n| a | b |\n|---|---|\n| 1 | 2 |');
});

test('insert below: paragraph stops at fence start and blockquote', () => {
  const md = 'para\n```\ncode\n```';
  assert.equal(md.slice(0, findBlockEnd(md, 0)), 'para');
  const md2 = 'para\n> quote';
  assert.equal(md2.slice(0, findBlockEnd(md2, 0)), 'para');
});

/* ---------------- checkbox ---------------- */

test('checkbox: toggles exactly the given line, keeps CRLF', () => {
  const md = '- [ ] a\r\n```\r\n- [ ] in code\r\n```\r\n> - [x] quoted\r\n1. [ ] num';
  assert.equal(toggleTaskAtLine(md, 1), '- [x] a\r\n```\r\n- [ ] in code\r\n```\r\n> - [x] quoted\r\n1. [ ] num');
  assert.equal(toggleTaskAtLine(md, 5), '- [ ] a\r\n```\r\n- [ ] in code\r\n```\r\n> - [ ] quoted\r\n1. [ ] num');
  assert.equal(toggleTaskAtLine(md, 6)?.endsWith('1. [x] num'), true);
  assert.equal(toggleTaskAtLine(md, 2), null);
  assert.equal(toggleTaskAtLine(md, 99), null);
});

/* ---------------- preview selection mapping ---------------- */

test('selection in a block maps inside that block only', () => {
  const md = 'word here.\n\nAnother **word** there.';
  const blockStart = md.indexOf('Another');
  const r = resolveSelectionInBlocks(md, { start: blockStart, end: md.length }, { start: blockStart, end: md.length }, {
    text: 'word',
  });
  assert.equal(md.slice(r.start, r.end), 'word');
  assert.ok(r.start > blockStart);
});

test('selection across blocks uses first line in start block and last line in end block', () => {
  const md = 'alpha beta\n\ngamma delta';
  const r = resolveSelectionInBlocks(md, { start: 0, end: 10 }, { start: 12, end: md.length }, {
    text: 'beta\n\ngamma',
  });
  assert.equal(md.slice(r.start, r.end), 'beta\n\ngamma');
});

/* ---------------- misc ---------------- */

test('remote image detection', () => {
  assert.equal(isRemoteUrl('https://x.com/a.png'), true);
  assert.equal(isRemoteUrl('//x.com/a.png'), true);
  assert.equal(isRemoteUrl('/api/notes/assets/a.png'), false);
  assert.equal(isRemoteUrl('assets/a.png'), false);
});

test('highlight plugin: ==x== becomes mark, code and links untouched', () => {
  const tree = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'a ==hi== b ' },
          { type: 'inlineCode', value: '==no==' },
          { type: 'link', children: [{ type: 'text', value: 'http://x?a==b==' }] },
          { type: 'text', value: ' ==' },
          { type: 'strong', children: [{ type: 'text', value: 'bold' }] },
          { type: 'text', value: '== end' },
        ],
      },
    ],
  };
  highlightTree(tree);
  const p = tree.children[0].children as Array<{ type: string; value?: string; children?: unknown[] }>;
  const types = p.map((n) => n.type);
  assert.deepEqual(types, ['text', 'highlight', 'text', 'inlineCode', 'link', 'text', 'highlight', 'text']);
  assert.equal((p[1].children as Array<{ value: string }>)[0].value, 'hi');
  assert.equal((p[4].children as Array<{ value: string }>)[0].value, 'http://x?a==b==');
  assert.equal((p[6].children as Array<{ type: string }>)[0].type, 'strong');
});

test('highlight plugin: unclosed marker stays literal', () => {
  const tree = { type: 'paragraph', children: [{ type: 'text', value: 'x == y' }] };
  highlightTree(tree);
  assert.equal(tree.children.map((c: { value?: string }) => c.value).join(''), 'x == y');
});

test('footnote append fallback never breaks a closing code fence', () => {
  const md = 'intro\n\n```python\nx = 1\n```\n';
  const r = applyFollowUpToMarkdown(md, { text: 'missing' }, '', 'ans', 'footnote', {
    appendIfNotFound: true,
  });
  assert.ok(r.updatedMarkdown.includes('```\n\n[^1]\n'), r.updatedMarkdown);
  assert.ok(!r.updatedMarkdown.includes('``` [^1]'));
});

/* ---------------- lazy extras (math / code highlighting) ---------------- */

test('extras: plain text needs neither math nor code highlighting', () => {
  assert.deepEqual(markdownExtrasNeeded('# 제목\n\n그냥 글입니다. **굵게**'), { math: false, code: false });
});

test('extras: dollar signs need math (inline and block)', () => {
  assert.equal(markdownExtrasNeeded('값은 $x^2$ 입니다').math, true);
  assert.equal(markdownExtrasNeeded('$$\n\\int f\n$$').math, true);
});

test('extras: fenced code with a language needs highlighting', () => {
  assert.equal(markdownExtrasNeeded('```python\nprint(1)\n```').code, true);
  assert.equal(markdownExtrasNeeded('  ~~~ rust\nfn main() {}\n~~~').code, true);
});

test('extras: fenced code inside quotes, lists or deep indent needs highlighting', () => {
  assert.equal(markdownExtrasNeeded('> ```js\n> let a = 1;\n> ```').code, true);
  assert.equal(markdownExtrasNeeded('1. 설치\n   - 단계\n      ```bash\n      npm i\n      ```').code, true);
  assert.equal(markdownExtrasNeeded('- ```python\n  x = 1\n  ```').code, true);
  assert.equal(markdownExtrasNeeded('    ```js\n    indented').code, true);
});

test('extras: fence without a language or inline code needs no highlighting', () => {
  assert.equal(markdownExtrasNeeded('```\nplain\n```').code, false);
  assert.equal(markdownExtrasNeeded('> ```\n> plain\n> ```').code, false);
  assert.equal(markdownExtrasNeeded('`code` 안의 글').code, false);
});

test('stableToc keeps the previous array while the headings are the same', () => {
  const first = extractToc('# 제목\n본문\n## 소제목');
  const typed = extractToc('# 제목\n본문을 더 씀\n## 소제목');
  assert.equal(stableToc(first, typed), first);
  assert.equal(stableToc(null, typed), typed);
  // A heading moved down a line, renamed, re-levelled, added or removed: new array.
  const moved = extractToc('# 제목\n본문\n\n## 소제목');
  assert.equal(stableToc(first, moved), moved);
  const renamed = extractToc('# 제목\n본문\n## 소제목2');
  assert.equal(stableToc(first, renamed), renamed);
  const relevelled = extractToc('# 제목\n본문\n### 소제목');
  assert.equal(stableToc(first, relevelled), relevelled);
  const added = extractToc('# 제목\n본문\n## 소제목\n# 끝');
  assert.equal(stableToc(first, added), added);
  const removed = extractToc('# 제목\n본문');
  assert.equal(stableToc(first, removed), removed);
  assert.deepEqual(stableToc([], []), []);
});

test('extractToc skips headings inside fences and indented four spaces', () => {
  const md = '# A\n    # code\n   # B\n~~~\n# no\n~~~\n```js\n# no\n````\n#C\n## D ##';
  assert.deepEqual(
    extractToc(md).map((t) => [t.text, t.line]),
    [['A', 1], ['B', 3], ['D', 11]]
  );
});

test('countTextStats matches the regex way of counting', () => {
  const samples = [
    '',
    '   ',
    '한국어 문장입니다.\n\n- 목록\ttab\r\nend ',
    '\u00a0앞뒤\u3000공백\ufeff word\u2028x\u0085y',
    '  leading and trailing  ',
    '# 제목\n\n```ts\nconst a = 1;\n```\n',
  ];
  for (const text of samples) {
    const expected = {
      charsNoSpaces: text.replace(/\s/g, '').length,
      words: text.trim() ? text.trim().split(/\s+/).length : 0,
    };
    assert.deepEqual(countTextStats(text), expected, JSON.stringify(text));
  }
});
