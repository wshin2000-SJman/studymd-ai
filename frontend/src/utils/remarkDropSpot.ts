import { DROP_SPOT_MARK } from './dropSpot.ts';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

const BLOCK_CONTAINERS = new Set(['root', 'listItem', 'blockquote']);

/**
 * Turns the first lone `<!-- mtl-drop-spot -->` block-level html node into a div the preview
 * draws as the drop spot. Inline html inside a paragraph is left alone, and so is every marker
 * after the first (the editor only draws the first one too).
 */
function walk(node: MdNode, state: { done: boolean }): void {
  if (!node.children) return;
  const blockParent = BLOCK_CONTAINERS.has(node.type);
  for (const child of node.children) {
    if (state.done) return;
    if (blockParent && child.type === 'html' && child.value?.trim() === DROP_SPOT_MARK) {
      child.type = 'mtlDropSpot';
      child.value = undefined;
      child.children = [];
      child.data = { hName: 'div', hProperties: { className: ['mtl-drop-spot'] } };
      state.done = true;
    } else {
      walk(child, state);
    }
  }
}

export default function remarkDropSpot() {
  return (tree: MdNode) => walk(tree, { done: false });
}
