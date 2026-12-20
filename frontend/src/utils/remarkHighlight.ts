/**
 * Tiny remark plugin: turns ==text== into <mark>text</mark>.
 * Works on the Markdown syntax tree, so code spans, code blocks, math and link
 * URLs are never touched, and source positions stay exact (the preview uses
 * them to map selections and checkboxes back to the note).
 */

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: Record<string, unknown>;
  position?: unknown;
}

const SKIP = new Set(['link', 'linkReference', 'inlineCode', 'code', 'math', 'inlineMath', 'html']);

function highlightChildren(children: MdNode[]): MdNode[] {
  const out: MdNode[] = [];
  let openIdx = -1; // index in `out` of the literal "==" placeholder

  const close = () => {
    const inner = out.splice(openIdx + 1);
    out.pop(); // the placeholder
    out.push({ type: 'highlight', data: { hName: 'mark' }, children: inner });
    openIdx = -1;
  };

  for (const child of children) {
    if (child.type === 'break') {
      openIdx = -1; // a highlight can't span lines
      out.push(child);
      continue;
    }
    if (child.type !== 'text' || typeof child.value !== 'string' || !child.value.includes('==')) {
      out.push(child);
      continue;
    }
    const value = child.value;
    let last = 0;
    const re = /(?<!=)==(?!=)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(value)) !== null) {
      const before = value.slice(last, m.index);
      if (before.includes('\n')) openIdx = -1;
      if (openIdx === -1) {
        if (before) out.push({ type: 'text', value: before });
        out.push({ type: 'text', value: '==' });
        openIdx = out.length - 1;
      } else {
        if (before) out.push({ type: 'text', value: before });
        const hasContent = out.length - 1 > openIdx;
        if (hasContent) {
          close();
        } else {
          // "====" -> keep literal, start over from this marker
          out.push({ type: 'text', value: '==' });
          openIdx = out.length - 1;
        }
      }
      last = m.index + 2;
    }
    const rest = value.slice(last);
    if (rest) {
      if (rest.includes('\n')) openIdx = -1;
      out.push({ type: 'text', value: rest });
    }
  }

  // Merge adjacent text nodes that were split but not highlighted
  const merged: MdNode[] = [];
  for (const node of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.type === 'text' && node.type === 'text' && !prev.position && !node.position) {
      prev.value = `${prev.value ?? ''}${node.value ?? ''}`;
    } else {
      merged.push(node.type === 'text' && node.position === undefined ? { ...node } : node);
    }
  }
  return merged;
}

export function highlightTree(node: MdNode): void {
  if (!node.children || SKIP.has(node.type)) return;
  for (const child of node.children) highlightTree(child);
  if (node.children.some((c) => c.type === 'text' && c.value?.includes('=='))) {
    node.children = highlightChildren(node.children);
  }
}

export default function remarkHighlight() {
  return (tree: MdNode) => {
    highlightTree(tree);
  };
}
