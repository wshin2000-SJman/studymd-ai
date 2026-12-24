import { EditorState, StateField, type Text, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet, type WidgetType } from '@codemirror/view';
import { findDropSpot, isMathDelimiterLine } from '../utils/dropSpot.ts';

/**
 * The editor's drop pin as a state field, without any DOM (so node tests can run it). The widget
 * itself comes from `makeWidget`: `virtual` is true when the note has no marker line.
 */
export type DropSpotWidgetFactory = (virtual: boolean) => WidgetType;

const FENCE_LINE_RE = /^\s*(```|~~~)/;
const MARK_TEXT = 'mtl-drop-spot';

function docHasMarkText(doc: Text): boolean {
  for (const iter = doc.iter(); !iter.next().done; ) {
    if (iter.value.includes(MARK_TEXT)) return true;
  }
  return false;
}

/**
 * Whole-document scan; runs only when the cheap checks in `update` say it matters. The marker line
 * is the one `findDropSpot` picks (the same rule as insertion and the preview). With none, a virtual
 * pin is drawn after the last line (a widget, not a replace: the text is untouched). A read-only
 * note shows no pin.
 */
function build(state: EditorState, makeWidget: DropSpotWidgetFactory, markText: boolean): DecorationSet {
  if (state.readOnly) return Decoration.none;
  const doc = state.doc;
  const spot = markText ? findDropSpot(doc.toString()) : null;
  if (spot) {
    return Decoration.set([Decoration.replace({ widget: makeWidget(false), block: true }).range(spot.from, spot.to)]);
  }
  return Decoration.set([Decoration.widget({ widget: makeWidget(true), block: true, side: 1 }).range(doc.length)]);
}

/** Whole lines touched by `tr` (old and new side), passed to `check` until it says yes. */
function changedLines(tr: Transaction, check: (text: string) => boolean): boolean {
  let hit = false;
  tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    if (hit) return;
    const a = tr.startState.doc;
    const b = tr.state.doc;
    const oldText = a.sliceString(a.lineAt(fromA).from, a.lineAt(toA).to);
    const newText = b.sliceString(b.lineAt(fromB).from, b.lineAt(toB).to);
    if (check(oldText) || check(newText)) hit = true;
  });
  return hit;
}

/** A fence line or a lone `$$` line: these can change which marker counts. */
function blockLine(text: string): boolean {
  return text.split(/\r?\n/).some((l) => FENCE_LINE_RE.test(l) || isMathDelimiterLine(l));
}

export interface DropSpotPin {
  deco: DecorationSet;
  /** The note holds the marker text somewhere. Without it the pin is always virtual at the end. */
  markText: boolean;
}

export function dropSpotField(makeWidget: DropSpotWidgetFactory): StateField<DropSpotPin> {
  return StateField.define<DropSpotPin>({
    create: (state) => {
      const markText = docHasMarkText(state.doc);
      return { deco: build(state, makeWidget, markText), markText };
    },
    update(value, tr) {
      if (tr.startState.readOnly !== tr.state.readOnly) return { ...value, deco: build(tr.state, makeWidget, value.markText) };
      if (!tr.docChanged) return value;
      // Ordinary typing just maps the decoration, so a big note is not rescanned. Only an edit to
      // marker text checks the whole note for marker text again.
      const touchesMark = changedLines(tr, (t) => t.includes(MARK_TEXT));
      const markText = touchesMark ? docHasMarkText(tr.state.doc) : value.markText;
      // No marker text: the pin stays virtual at the end, where mapping keeps it.
      const rebuild = touchesMark || (markText && changedLines(tr, blockLine));
      return { deco: rebuild ? build(tr.state, makeWidget, markText) : value.deco.map(tr.changes), markText };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
  });
}
