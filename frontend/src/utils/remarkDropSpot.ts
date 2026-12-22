import { DROP_SPOT_MARK } from './dropSpot.ts';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
}

/** Turns a lone `<!-- mtl-drop-spot -->` html block into a div the preview draws as the drop spot. */
function walk(node: MdNode): void {
  if (!node.children) return;
  for (const child of node.children) {
    if (child.type === 'html' && child.value?.trim() === DROP_SPOT_MARK) {
      child.type = 'mtlDropSpot';
      child.value = undefined;
      child.children = [];
      child.data = { hName: 'div', hProperties: { className: ['mtl-drop-spot'] } };
    } else {
      walk(child);
    }
  }
}

export default function remarkDropSpot() {
  return (tree: MdNode) => walk(tree);
}
