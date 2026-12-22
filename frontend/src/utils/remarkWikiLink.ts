import { parseWikiTarget } from './wikiLink.ts';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
  position?: unknown;
}

/** Text under these is never turned into a wikilink. */
const SKIP_PARENTS = new Set(['link', 'linkReference', 'wikiLink']);
const WIKI_RE = /\[\[([^[\]\n]+?)\]\]/g;

function split(value: string): MdNode[] | null {
  const out: MdNode[] = [];
  let last = 0;
  let found = false;
  for (const m of value.matchAll(WIKI_RE)) {
    const inner = m[1];
    const left = (inner.split('|')[0] ?? '').trim();
    if (!left) continue;
    const { shown } = parseWikiTarget(inner);
    if (m.index > last) out.push({ type: 'text', value: value.slice(last, m.index) });
    out.push({
      type: 'wikiLink',
      data: { hName: 'a', hProperties: { dataWikiTarget: left } },
      children: [{ type: 'text', value: shown }],
    });
    last = m.index + m[0].length;
    found = true;
  }
  if (!found) return null;
  if (last < value.length) out.push({ type: 'text', value: value.slice(last) });
  return out;
}

function walk(node: MdNode): void {
  if (!node.children) return;
  const skip = SKIP_PARENTS.has(node.type);
  const next: MdNode[] = [];
  let changed = false;
  for (const child of node.children) {
    if (!skip && child.type === 'text' && child.value?.includes('[[')) {
      const parts = split(child.value);
      if (parts) {
        next.push(...parts);
        changed = true;
        continue;
      }
    }
    walk(child);
    next.push(child);
  }
  if (changed) node.children = next;
}

/**
 * Turns `[[target]]` / `[[target|shown]]` in plain text into an `<a data-wiki-target>` the preview
 * handles on click. Code, inline code, html and existing links are left alone (they hold no text nodes
 * or are skipped). Loaded only when Settings › Extra features › links is on.
 */
export default function remarkWikiLink() {
  return (tree: MdNode) => walk(tree);
}
