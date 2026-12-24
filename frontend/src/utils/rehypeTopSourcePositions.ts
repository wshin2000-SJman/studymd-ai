interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

function offsets(node: HastNode): { start: number; end: number } | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  return typeof start === 'number' && typeof end === 'number' ? { start, end } : null;
}

function topElements(tree: HastNode): HastNode[] {
  return (tree.children ?? []).filter((c) => c.type === 'element');
}

function isDropSpot(node: HastNode): boolean {
  const cls = node.properties?.className;
  return Array.isArray(cls) && cls.includes('mtl-drop-spot');
}

/**
 * Puts `data-src-start/end` on every top-level element of the preview, so the preview pin can be
 * dropped after any of them. Runs last (after KaTeX, which replaces a `$$` block with a new
 * element that has no position: its offsets come from `recorded`). Failing that, an element
 * without a position gets the source between its
 * positioned neighbours, trimmed of blank space (for a `$$` block: the block itself). The footnotes
 * section has no source of its own there and stays without offsets; the drop code then counts it
 * with the block before it. The drop pin itself is never a block.
 */
export function addTopSourcePositions(
  tree: HastNode,
  source: string,
  /** Top-level element offsets recorded before KaTeX ran (`recordTopPositions`), if any. */
  recorded?: ({ start: number; end: number } | null)[]
): void {
  const kids = topElements(tree);
  const before = recorded && recorded.length === kids.length ? recorded : null;
  for (let i = 0; i < kids.length; i++) {
    const node = kids[i];
    if (isDropSpot(node)) continue;
    let range = offsets(node) ?? before?.[i] ?? null;
    if (!range) {
      let from = 0;
      for (let j = i - 1; j >= 0; j--) {
        const r = offsets(kids[j]);
        if (r) {
          from = r.end;
          break;
        }
      }
      let to = source.length;
      for (let j = i + 1; j < kids.length; j++) {
        const r = offsets(kids[j]);
        if (r) {
          to = r.start;
          break;
        }
      }
      const gap = source.slice(from, to);
      const lead = gap.length - gap.trimStart().length;
      const body = gap.trim();
      // Nothing of its own between the neighbours (e.g. footnotes defined mid-note): no offsets.
      if (!body || body.startsWith('[^')) continue;
      range = { start: from + lead, end: from + lead + body.length };
    }
    node.properties = { ...node.properties, dataSrcStart: range.start, dataSrcEnd: range.end };
  }
}

interface FileLike {
  value?: unknown;
  data?: Record<string, unknown>;
}

const RECORD_KEY = 'mtlTopPositions';

/** Runs before KaTeX: notes each top-level element's offsets (KaTeX swaps a `$$` block for a new,
 *  position-less element at the same place). */
export function rehypeRecordTopPositions() {
  return (tree: HastNode, file?: FileLike) => {
    if (file) file.data = { ...file.data, [RECORD_KEY]: topElements(tree).map(offsets) };
  };
}

/** Runs last: see addTopSourcePositions. */
export default function rehypeTopSourcePositions() {
  return (tree: HastNode, file?: FileLike) => {
    if (typeof file?.value !== 'string') return;
    const recorded = file.data?.[RECORD_KEY] as ({ start: number; end: number } | null)[] | undefined;
    addTopSourcePositions(tree, file.value, recorded);
  };
}
