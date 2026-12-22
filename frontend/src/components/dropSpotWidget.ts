import { EditorState, StateField, type Extension, type Transaction } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree } from '@codemirror/language';
import logo from '../assets/logo-192.png';
import { getLang, t, type Lang } from '../i18n/index.ts';
import { removeDropSpotChanges } from '../utils/dropSpot.ts';

const MARK_LINE_RE = /^\s*<!-- mtl-drop-spot -->\s*$/;
const FENCE_LINE_RE = /^\s*(```|~~~)/;

class DropSpotWidget extends WidgetType {
  constructor(readonly lang: Lang) {
    super();
  }
  eq(other: DropSpotWidget): boolean {
    return other.lang === this.lang;
  }
  toDOM(view: EditorView): HTMLElement {
    const tr = t();
    const root = document.createElement('div');
    root.className = 'mtl-drop-spot';
    const face = document.createElement('span');
    face.className = 'mtl-drop-spot__face';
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
    root.append(face, bubble, line, remove);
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

/** Whole-document scan; runs only when the cheap check in `needsRebuild` says it matters. */
function build(state: EditorState): DecorationSet {
  const doc = state.doc;
  const widget = new DropSpotWidget(getLang());
  for (let ln = 1; ln <= doc.lines; ln++) {
    const line = doc.line(ln);
    if (!line.text.includes('mtl-drop-spot') || !MARK_LINE_RE.test(line.text)) continue;
    if (insideCode(state, line.from)) continue;
    // Only the first marker outside a code fence counts.
    return Decoration.set([Decoration.replace({ widget, block: true }).range(line.from, line.to)]);
  }
  return Decoration.none;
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
