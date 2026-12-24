import { EditorState, StateField, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet, type WidgetType } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import { isMarkerLine } from '../utils/dropSpot.ts';

/**
 * The editor's drop pin as a state field, without any DOM (so node tests can run it). The widget
 * itself comes from `makeWidget`: `virtual` is true when the note has no marker line.
 */
export type DropSpotWidgetFactory = (virtual: boolean) => WidgetType;

const FENCE_LINE_RE = /^\s*(```|~~~)/;

function insideCode(state: EditorState, pos: number): boolean {
  const tree = ensureSyntaxTree(state, pos, 50);
  if (!tree) return false;
  for (let n: { name: string; parent: unknown } | null = tree.resolveInner(pos, 1); n; ) {
    if (n.name === 'FencedCode' || n.name === 'CodeBlock') return true;
    n = n.parent as typeof n;
  }
  return false;
}

/**
 * Whole-document scan; runs only when the cheap check in `needsRebuild` says it matters. With no
 * marker line, a virtual pin is drawn after the last line (a widget, not a replace: the text is
 * untouched). A read-only note shows no pin.
 */
function build(state: EditorState, makeWidget: DropSpotWidgetFactory): DecorationSet {
  if (state.readOnly) return Decoration.none;
  const doc = state.doc;
  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (!line.text.includes('mtl-drop-spot') || !isMarkerLine(line.text)) continue;
    if (insideCode(state, line.from)) continue;
    // Only the first marker outside a code fence counts.
    return Decoration.set([Decoration.replace({ widget: makeWidget(false), block: true }).range(line.from, line.to)]);
  }
  return Decoration.set([Decoration.widget({ widget: makeWidget(true), block: true, side: 1 }).range(doc.length)]);
}

function touches(text: string): boolean {
  return text.includes('mtl-drop-spot') || text.split(/\r?\n/).some((l) => FENCE_LINE_RE.test(l));
}

/**
 * Rebuild only when an edit (old or new side, widened to whole lines) touches a marker or a
 * fence line. Ordinary typing just maps the existing decoration, so a big note is not rescanned.
 */
function needsRebuild(tr: Transaction): boolean {
  let hit = false;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (hit) return;
    const a = tr.startState.doc;
    const b = tr.state.doc;
    const oldText = a.sliceString(a.lineAt(fromA).from, a.lineAt(toA).to);
    const newText = b.sliceString(b.lineAt(fromB).from, b.lineAt(toB).to);
    if (touches(oldText) || touches(newText)) hit = true;
  });
  return hit;
}

export function dropSpotField(makeWidget: DropSpotWidgetFactory): StateField<DecorationSet> {
  return StateField.define<DecorationSet>({
    create: (state) => build(state, makeWidget),
    update(deco, tr) {
      if (tr.startState.readOnly !== tr.state.readOnly) return build(tr.state, makeWidget);
      if (!tr.docChanged) return deco;
      return needsRebuild(tr) ? build(tr.state, makeWidget) : deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}
