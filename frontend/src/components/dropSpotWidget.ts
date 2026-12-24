import { type Extension } from '@codemirror/state';
import { EditorView, WidgetType } from '@codemirror/view';
import logo from '../assets/logo-192.png';
import { getLang, t, type Lang } from '../i18n/index.ts';
import {
  dropSpotLanding,
  moveDropSpotChanges,
  removeDropSpotChanges,
  toggleDropSpotModeChanges,
  type DropSpotMode,
} from '../utils/dropSpot.ts';
import { dropSpotField } from './dropSpotField.ts';

/** Pointer moves under this many pixels are a click, not a drag. */
const DRAG_THRESHOLD = 6;
/** Near the editor's top or bottom edge (px), a drag scrolls the editor. */
const AUTOSCROLL_EDGE = 32;
const AUTOSCROLL_MAX_STEP = 18;

/** The pin's slot for a pointer at `(x, y)`: a document offset, or 'top' for the very top. */
type DropTarget = number | 'top';

function dropTargetAt(view: EditorView, x: number, y: number): DropTarget | null {
  const box = view.scrollDOM.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
  // The upper half of the first line means "above it", so the very top is reachable.
  const first = view.lineBlockAt(0);
  if (y < view.documentTop + first.top + first.height / 2) return 'top';
  return view.posAtCoords({ x, y }, false);
}

/** Where the marker would land for `target`: worked out once per hovered line (it reads the whole note). */
interface Landing {
  offset: number;
  blankBefore: boolean;
  top: boolean;
  /** Dropping here leaves the pin where it is (moveDropSpotChanges gives no changes). */
  same: boolean;
}

function landingFor(doc: string, target: DropTarget): Landing {
  const same = moveDropSpotChanges(doc, target).length === 0;
  if (target === 'top') return { offset: 0, blankBefore: false, top: true, same };
  return { ...dropSpotLanding(doc, target), top: false, same };
}

/** Screen y of the drop line for `landing`; cheap, so it is redrawn on every move and scroll
 *  (line heights may change during a drag, e.g. while images load). */
function landingY(view: EditorView, landing: Landing): number {
  const doc = view.state.doc;
  if (landing.top) return view.documentTop + view.lineBlockAt(0).top;
  const at = Math.min(landing.offset, doc.length);
  // After a last line without a break: below it (one more line down when a blank line comes first);
  // otherwise above the line at `at`.
  const block = view.lineBlockAt(at);
  const below = at === doc.length && (doc.length === 0 || doc.sliceString(doc.length - 1) !== '\n');
  if (!below) return view.documentTop + block.top;
  return view.documentTop + block.bottom + (landing.blankBefore ? view.defaultLineHeight : 0);
}

/** Starts a pointer drag of the pin; dropping over the editor moves the marker line there. */
function startDrag(view: EditorView, down: PointerEvent): void {
  if (down.button !== 0 || view.state.readOnly) return;
  down.preventDefault();
  down.stopPropagation();
  const startX = down.clientX;
  const startY = down.clientY;
  let lastX = startX;
  let lastY = startY;
  let dragging = false;
  let target: DropTarget | null = null;
  let frame = 0;
  // The landing place is worked out once per hovered line, not per pointer move (big notes);
  // its screen position is recomputed every time.
  let landingKey: string | null = null;
  let landingDoc = view.state.doc;
  let landing: Landing | null = null;
  const indicator = document.createElement('div');
  indicator.className = 'mtl-drop-spot-indicator';

  const refresh = () => {
    target = dropTargetAt(view, lastX, lastY);
    if (target === null) {
      indicator.style.display = 'none';
      return;
    }
    const key = target === 'top' ? 'top' : String(view.state.doc.lineAt(target).number);
    if (!landing || key !== landingKey || view.state.doc !== landingDoc) {
      landingKey = key;
      landingDoc = view.state.doc;
      landing = landingFor(view.state.doc.toString(), target);
    }
    if (landing.same) {
      // Over the pin's own place: nothing would change, so no drop line.
      indicator.style.display = 'none';
      return;
    }
    const content = view.contentDOM.getBoundingClientRect();
    indicator.style.display = 'block';
    indicator.style.left = `${content.left}px`;
    indicator.style.width = `${content.width}px`;
    indicator.style.top = `${landingY(view, landing) - 1}px`;
  };
  /** Scrolls while the pointer is near the editor's top or bottom edge. */
  const autoScroll = () => {
    frame = 0;
    if (!dragging) return;
    const box = view.scrollDOM.getBoundingClientRect();
    let step = 0;
    if (lastY < box.top + AUTOSCROLL_EDGE) step = -Math.ceil(((box.top + AUTOSCROLL_EDGE - lastY) / AUTOSCROLL_EDGE) * AUTOSCROLL_MAX_STEP);
    else if (lastY > box.bottom - AUTOSCROLL_EDGE) step = Math.ceil(((lastY - (box.bottom - AUTOSCROLL_EDGE)) / AUTOSCROLL_EDGE) * AUTOSCROLL_MAX_STEP);
    // Out of the edge zone or already at the limit: stop; the next pointer move starts it again.
    if (step === 0) return;
    const sc = view.scrollDOM;
    if (step < 0 ? sc.scrollTop <= 0 : sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 1) return;
    step = Math.max(-AUTOSCROLL_MAX_STEP, Math.min(AUTOSCROLL_MAX_STEP, step));
    view.scrollDOM.scrollTop += step; // the scroll listener redraws the indicator
    frame = requestAnimationFrame(autoScroll);
  };
  const finish = () => {
    dragging = false;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', finish, true);
    window.removeEventListener('keydown', onKey, true);
    view.scrollDOM.removeEventListener('scroll', onScroll);
    indicator.remove();
    document.body.classList.remove('mtl-drop-spot-dragging');
  };
  const onMove = (e: PointerEvent) => {
    lastX = e.clientX;
    lastY = e.clientY;
    if (!dragging) {
      if (Math.abs(lastX - startX) < DRAG_THRESHOLD && Math.abs(lastY - startY) < DRAG_THRESHOLD) return;
      dragging = true;
      document.body.appendChild(indicator);
      document.body.classList.add('mtl-drop-spot-dragging');
    }
    e.preventDefault();
    refresh();
    if (!frame) frame = requestAnimationFrame(autoScroll);
  };
  const onScroll = () => {
    if (dragging) refresh();
  };
  const onUp = (e: PointerEvent) => {
    const wasDragging = dragging;
    finish();
    if (!wasDragging || !view.dom.isConnected || view.state.readOnly) return;
    const at = dropTargetAt(view, e.clientX, e.clientY);
    if (at === null) return;
    // A drop onto the pin's own place changes nothing (see moveDropSpotChanges).
    const changes = moveDropSpotChanges(view.state.doc.toString(), at);
    if (changes.length) view.dispatch({ changes, userEvent: 'move.dropspot' });
  };
  const onKey = (e: KeyboardEvent) => {
    // Only a drag that has started is cancelled; before that, Escape goes to the editor as usual.
    if (e.key !== 'Escape' || !dragging) return;
    e.preventDefault();
    e.stopPropagation();
    finish();
  };
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', finish, true);
  window.addEventListener('keydown', onKey, true);
  view.scrollDOM.addEventListener('scroll', onScroll, { passive: true });
}

class DropSpotWidget extends WidgetType {
  /** `virtual`: no marker line in the note; the pin is drawn at the end and writes nothing. */
  /** `readOnly`: a read-only note; the pin is shown but can't be dragged or removed. */
  constructor(
    readonly lang: Lang,
    readonly virtual: boolean,
    readonly readOnly: boolean,
    readonly mode: DropSpotMode,
  ) {
    super();
  }
  eq(other: DropSpotWidget): boolean {
    return (
      other.lang === this.lang &&
      other.virtual === this.virtual &&
      other.readOnly === this.readOnly &&
      other.mode === this.mode
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const tr = t();
    const root = document.createElement('div');
    root.className = this.virtual ? 'mtl-drop-spot mtl-drop-spot--virtual' : 'mtl-drop-spot';
    const bindDrag = (el: HTMLElement) => {
      if (this.readOnly) {
        el.style.cursor = 'default';
      } else {
        el.title = tr.dropSpotDragHint;
        el.addEventListener('pointerdown', (e) => startDrag(view, e));
      }
    };
    const face = document.createElement('span');
    face.className = 'mtl-drop-spot__face';
    bindDrag(face);
    const img = document.createElement('img');
    img.src = logo;
    img.alt = '';
    img.draggable = false;
    face.appendChild(img);
    const bubble = document.createElement('span');
    bubble.className = 'mtl-drop-spot__bubble';
    bubble.textContent = tr.dropSpotBubble;
    bindDrag(bubble);
    const line = document.createElement('span');
    line.className = 'mtl-drop-spot__line';
    bindDrag(line);
    root.append(face, bubble, line);
    if (!this.virtual) {
      const modeLabel = this.mode === 'same' ? tr.dropSpotModeSame : tr.dropSpotModeChild;
      const modeTitle = this.mode === 'same' ? tr.dropSpotModeSameTitle : tr.dropSpotModeChildTitle;
      if (this.readOnly) {
        const badge = document.createElement('span');
        badge.className = 'mtl-drop-spot__mode';
        badge.dataset.mode = this.mode;
        badge.textContent = modeLabel;
        badge.title = modeTitle;
        badge.style.cursor = 'default';
        root.append(badge);
      } else {
        const modeBtn = document.createElement('button');
        modeBtn.type = 'button';
        modeBtn.className = 'mtl-drop-spot__mode';
        modeBtn.dataset.mode = this.mode;
        modeBtn.textContent = modeLabel;
        modeBtn.setAttribute('aria-label', modeTitle);
        modeBtn.title = modeTitle;
        modeBtn.addEventListener('mousedown', (e) => e.preventDefault());
        modeBtn.addEventListener('click', () => {
          const changes = toggleDropSpotModeChanges(view.state.doc.toString());
          if (changes.length) view.dispatch({ changes, userEvent: 'input' });
        });
        root.append(modeBtn);
      }
    }
    if (!this.virtual && !this.readOnly) {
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

/** A fresh field per call, so a language switch (reconfigure) rebuilds the widget text. */
export function dropSpotExtension(): Extension {
  const lang = getLang();
  return dropSpotField((virtual, readOnly, mode) => new DropSpotWidget(lang, virtual, readOnly, mode));
}
