import { EditorState, StateField, type Text, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet, type WidgetType } from '@codemirror/view';
import { findDropSpotWithMode, isMathDelimiterLine, type DropSpotMode } from '../utils/dropSpot.ts';

/**
 * The editor's drop pin as a state field, without any DOM (so node tests can run it). The widget
 * itself comes from `makeWidget`: `virtual` is true when the note has no marker line; `readOnly`
 * when the note can't be changed (the pin is shown but can't be dragged or removed).
 */
export type DropSpotWidgetFactory = (virtual: boolean, readOnly: boolean, mode: DropSpotMode) => WidgetType;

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
 * note shows its marker line as a pin that can't be moved, and no virtual pin.
 */
function build(state: EditorState, makeWidget: DropSpotWidgetFactory, markText: boolean): DecorationSet {
  const doc = state.doc;
  const readOnly = state.readOnly;
  const spot = markText ? findDropSpotWithMode(doc.toString()) : null;
  if (spot) {
    return Decoration.set([
      Decoration.replace({ widget: makeWidget(false, readOnly, spot.mode), block: true }).range(spot.from, spot.to),
    ]);
  }
  if (readOnly) return Decoration.none;
  return Decoration.set([
    Decoration.widget({ widget: makeWidget(true, false, 'child'), block: true, side: 1 }).range(doc.length),
  ]);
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
      if (tr.startState.readOnly !== tr.state.readOnly) {
        // The same transaction may also change the text: look for marker text again then.
        const markText = tr.docChanged ? docHasMarkText(tr.state.doc) : value.markText;
        return { deco: build(tr.state, makeWidget, markText), markText };
      }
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
