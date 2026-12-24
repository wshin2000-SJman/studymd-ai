import { EditorState, StateField, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet, type WidgetType } from '@codemirror/view';
import { findDropSpot } from '../utils/dropSpot.ts';

/**
 * The editor's drop pin as a state field, without any DOM (so node tests can run it). The widget
 * itself comes from `makeWidget`: `virtual` is true when the note has no marker line.
 */
export type DropSpotWidgetFactory = (virtual: boolean) => WidgetType;

const FENCE_LINE_RE = /^\s*(```|~~~)/;

/**
 * Whole-document scan; runs only when the cheap check in `needsRebuild` says it matters. The
 * marker line is the one `findDropSpot` picks (the same rule as insertion and the preview). With
 * none, a virtual pin is drawn after the last line (a widget, not a replace: the text is
 * untouched). A read-only note shows no pin.
 */
function build(state: EditorState, makeWidget: DropSpotWidgetFactory): DecorationSet {
  if (state.readOnly) return Decoration.none;
  const doc = state.doc;
  const spot = findDropSpot(doc.toString());
  if (spot) {
    return Decoration.set([Decoration.replace({ widget: makeWidget(false), block: true }).range(spot.from, spot.to)]);
  }
  return Decoration.set([Decoration.widget({ widget: makeWidget(true), block: true, side: 1 }).range(doc.length)]);
}

/** A marker, a fence line or a `$$` line: these can change which line is the marker. */
function touches(text: string): boolean {
  return text.includes('mtl-drop-spot') || text.includes('$$') || text.split(/\r?\n/).some((l) => FENCE_LINE_RE.test(l));
}

/**
 * Rebuild only when an edit (old or new side, widened to whole lines) touches a marker, a fence
 * line or a `$$` line. Ordinary typing just maps the existing decoration, so a big note is not rescanned.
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
