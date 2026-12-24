import { EditorState, StateField, type Extension, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import logo from '../assets/logo-192.png';
import { getLang, t, type Lang } from '../i18n/index.ts';
import {
  isMarkerLine,
  placeDropSpotAtTopChanges,
  placeDropSpotChanges,
  removeDropSpotChanges,
} from '../utils/dropSpot.ts';

const FENCE_LINE_RE = /^\s*(```|~~~)/;

/** Pointer moves under this many pixels are a click, not a drag. */
const DRAG_THRESHOLD = 4;

/** The pin's slot for a pointer at `(x, y)`: a document offset, or 'top' above the first line. */
type DropTarget = number | 'top';

function dropTargetAt(view: EditorView, x: number, y: number): DropTarget | null {
  const box = view.scrollDOM.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
  const first = view.lineBlockAt(0);
  if (y < view.documentTop + first.top) return 'top';
  return view.posAtCoords({ x, y }, false);
}

/** Starts a pointer drag of the pin; dropping over the editor moves the marker line there. */
function startDrag(view: EditorView, down: PointerEvent): void {
  if (down.button !== 0 || view.state.readOnly) return;
  down.preventDefault();
  down.stopPropagation();
  const startX = down.clientX;
  const startY = down.clientY;
  let dragging = false;
  let target: DropTarget | null = null;
  const indicator = document.createElement('div');
  indicator.className = 'mtl-drop-spot-indicator';

  const showIndicator = () => {
    if (target === null) {
      indicator.style.display = 'none';
      return;
    }
    const content = view.contentDOM.getBoundingClientRect();
    const top = target === 'top' ? view.documentTop + view.lineBlockAt(0).top : view.documentTop + view.lineBlockAt(target).bottom;
    indicator.style.display = 'block';
    indicator.style.left = `${content.left}px`;
    indicator.style.width = `${content.width}px`;
    indicator.style.top = `${top - 1}px`;
  };
  const finish = () => {
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('keydown', onKey, true);
    indicator.remove();
    document.body.classList.remove('mtl-drop-spot-dragging');
  };
  const onMove = (e: PointerEvent) => {
    if (!dragging) {
      if (Math.abs(e.clientX - startX) < DRAG_THRESHOLD && Math.abs(e.clientY - startY) < DRAG_THRESHOLD) return;
      dragging = true;
      document.body.appendChild(indicator);
      document.body.classList.add('mtl-drop-spot-dragging');
    }
    e.preventDefault();
    target = dropTargetAt(view, e.clientX, e.clientY);
    showIndicator();
  };
  const onUp = (e: PointerEvent) => {
    const wasDragging = dragging;
    finish();
    if (!wasDragging || !view.dom.isConnected || view.state.readOnly) return;
    const at = dropTargetAt(view, e.clientX, e.clientY);
    if (at === null) return;
    const doc = view.state.doc.toString();
    const changes = at === 'top' ? placeDropSpotAtTopChanges(doc) : placeDropSpotChanges(doc, at);
    if (changes.length) view.dispatch({ changes, userEvent: 'move.dropspot' });
  };
  const cancel = () => finish();
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    finish();
  };
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', cancel, true);
  window.addEventListener('keydown', onKey, true);
}

class DropSpotWidget extends WidgetType {
  /** `virtual`: no marker line in the note; the pin is drawn at the end and writes nothing. */
  constructor(
    readonly lang: Lang,
    readonly virtual: boolean,
  ) {
    super();
  }
  eq(other: DropSpotWidget): boolean {
    return other.lang === this.lang && other.virtual === this.virtual;
  }
  toDOM(view: EditorView): HTMLElement {
    const tr = t();
    const root = document.createElement('div');
    root.className = this.virtual ? 'mtl-drop-spot mtl-drop-spot--virtual' : 'mtl-drop-spot';
    const face = document.createElement('span');
    face.className = 'mtl-drop-spot__face';
    face.title = tr.dropSpotDragHint;
    face.addEventListener('pointerdown', (e) => startDrag(view, e));
    const img = document.createElement('img');
    img.src = logo;
    img.alt = '';
    img.draggable = false;
    face.appendChild(img);
    const bubble = document.createElement('span');
    bubble.className = 'mtl-drop-spot__bubble';
    bubble.textContent = tr.dropSpotBubble;
    const line = document.createElement('span');
    line.className = 'mtl-drop-spot__line';
    root.append(face, bubble, line);
    if (!this.virtual) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'mtl-drop-spot__remove';
      remove.textContent = '✕';
      remove.setAttribute('aria-label', tr.dropSpotRemove);
      remove.title = tr.dropSpotRemove;
      remove.addEventListener('mousedown', (e) => e.preventDefault());
      remove.addEventListener('click', () => {
        const changes = removeDropSpotChanges(view.state.doc.toString());
        if (changes.length) view.dispatch({ changes, userEvent: 'delete' });
      });
      root.append(remove);
    }
    return root;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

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
function build(state: EditorState): DecorationSet {
  if (state.readOnly) return Decoration.none;
  const doc = state.doc;
  const widget = new DropSpotWidget(getLang(), false);
  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (!line.text.includes('mtl-drop-spot') || !isMarkerLine(line.text)) continue;
    if (insideCode(state, line.from)) continue;
    // Only the first marker outside a code fence counts.
    return Decoration.set([Decoration.replace({ widget, block: true }).range(line.from, line.to)]);
  }
  const virtual = new DropSpotWidget(getLang(), true);
  return Decoration.set([Decoration.widget({ widget: virtual, block: true, side: 1 }).range(doc.length)]);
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

function makeField(): StateField<DecorationSet> {
  return StateField.define<DecorationSet>({
    create: build,
    update(deco, tr) {
      if (tr.startState.readOnly !== tr.state.readOnly) return build(tr.state);
      if (!tr.docChanged) return deco;
      return needsRebuild(tr) ? build(tr.state) : deco.map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f),
  });
}

/** A fresh field per call, so a language switch (reconfigure) rebuilds the widget text. */
export function dropSpotExtension(): Extension {
  return makeField();
}
