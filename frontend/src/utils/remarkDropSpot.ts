import { dropSpotLineNumber, parseMarkerMode } from './dropSpot.ts';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
  position?: { start?: { line?: number } };
}

const BLOCK_CONTAINERS = new Set(['root', 'listItem']);

/**
 * Turns a lone `<!-- mtl-drop-spot -->` (or `:same`) block-level html node into a div the preview
 * draws as the drop spot. Only one node is converted: with the note's text at hand, the one on the
 * line `findDropSpot` picks (the rule insertion and the editor use, so they never disagree: a
 * marker inside `$$` or indented 4+ spaces is not one); without it, the first. Inline html inside a
 * paragraph is left alone.
 */
function walk(node: MdNode, state: { done: boolean; line: number | null | undefined }): void {
  if (!node.children) return;
  const blockParent = BLOCK_CONTAINERS.has(node.type);
  for (const child of node.children) {
    if (state.done) return;
    const mode = blockParent && child.type === 'html' && child.value ? parseMarkerMode(child.value.trim()) : null;
    if (mode !== null && (state.line === undefined || child.position?.start?.line === state.line)) {
      child.type = 'mtlDropSpot';
      child.value = undefined;
      child.children = [];
      child.data = {
        hName: 'div',
        hProperties:
          mode === 'same'
            ? { className: ['mtl-drop-spot'], 'data-mode': 'same' }
            : { className: ['mtl-drop-spot'] },
      };
      state.done = true;
    } else {
      walk(child, state);
    }
  }
}

export default function remarkDropSpot() {
  return (tree: MdNode, file?: { value?: unknown }) => {
    const text = typeof file?.value === 'string' ? file.value : null;
    const line = text === null ? undefined : dropSpotLineNumber(text);
    if (line === null) return;
    walk(tree, { done: false, line });
  };
}
