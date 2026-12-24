interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

function isFootnotes(node: HastNode): boolean {
  if (node.type !== 'element' || node.tagName !== 'section') return false;
  const p = node.properties ?? {};
  const cls = p.className;
  return p.dataFootnotes !== undefined || (Array.isArray(cls) && cls.includes('footnotes'));
}

/**
 * Adds the virtual drop pin (no marker line in the note) where appended text will show: at the
 * end of the preview, but above the footnotes section, which always renders last. The preview
 * draws the element as the pin (`RichMarkdown`'s `div`); it has no source offsets.
 */
export default function rehypeVirtualDropSpot() {
  return (tree: HastNode) => {
    const kids = tree.children ?? (tree.children = []);
    const pin: HastNode = {
      type: 'element',
      tagName: 'div',
      properties: { className: ['mtl-drop-spot', 'mtl-drop-spot--virtual'] },
      children: [],
    };
    let at = kids.length;
    for (let i = kids.length - 1; i >= 0; i--) {
      if (isFootnotes(kids[i])) {
        at = i;
        break;
      }
    }
    kids.splice(at, 0, pin);
  };
}
