import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkWikiLink from '../src/utils/remarkWikiLink.ts';
import { REMARK_PLUGINS, remarkPluginsFor } from '../src/utils/remarkPlugins.ts';

interface Node {
  type: string;
  value?: string;
  children?: Node[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

function transform(md: string): Node {
  const tree = unified().use(remarkParse).use(remarkGfm).use(remarkMath).parse(md) as unknown as Node;
  (remarkWikiLink() as (t: unknown) => void)(tree);
  return tree;
}

function find(node: Node, type: string, out: Node[] = []): Node[] {
  if (node.type === type) out.push(node);
  for (const c of node.children ?? []) find(c, type, out);
  return out;
}

const textOf = (n: Node): string => n.value ?? (n.children ?? []).map(textOf).join('');

test('links in text', () => {
  const tree = transform('see [[a|A]] and [[b]] end');
  const links = find(tree, 'wikiLink');
  assert.deepEqual(
    links.map((l) => [l.data?.hProperties?.dataWikiTarget, textOf(l)]),
    [
      ['a', 'A'],
      ['b', 'b'],
    ]
  );
  assert.equal(links[0].data?.hName, 'a');
  assert.equal(textOf(tree), 'see A and b end');
});

test('heading part stays in the target, shown text keeps it', () => {
  const [l] = find(transform('[[note#Intro]]'), 'wikiLink');
  assert.equal(l.data?.hProperties?.dataWikiTarget, 'note#Intro');
  assert.equal(textOf(l), 'note#Intro');
});

test('code is not linked', () => {
  const tree = transform('```\n[[a]]\n```\n\n`[[b]]` and [x [[c]]](http://e.com)\n\n    [[d]]');
  assert.equal(find(tree, 'wikiLink').length, 0);
});

test('blank or bracketed insides are left as text', () => {
  assert.equal(find(transform('[[ ]] [[a'), 'wikiLink').length, 0);
});

test('plugin list without wiki when off', () => {
  assert.equal(remarkPluginsFor(null), REMARK_PLUGINS);
  const on = remarkPluginsFor(remarkWikiLink);
  assert.equal(on.at(-1), remarkWikiLink);
  assert.equal(on.length, REMARK_PLUGINS.length + 1);
  assert.equal(remarkPluginsFor(remarkWikiLink), on);
});
