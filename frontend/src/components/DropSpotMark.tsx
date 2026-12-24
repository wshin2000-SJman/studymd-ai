import React from 'react';
import logo from '../assets/logo-192.png';
import { useT } from '../i18n/useT.ts';
import {
  groupPreviewBlocks,
  previewDropLineY,
  previewDropOffset,
  type BlockGroup,
  type BlockSource,
  type PreviewBlock,
  type PreviewDropTarget,
} from '../utils/previewDrop.ts';

import type { DropSpotMode } from '../utils/dropSpot.ts';

/** Pointer moves under this many pixels are a click, not a drag (same as the editor pin). */
const DRAG_THRESHOLD = 6;
/** Near the preview's top or bottom edge (px), a drag scrolls the preview. */
const AUTOSCROLL_EDGE = 32;
const AUTOSCROLL_MAX_STEP = 18;

interface DropSpotMarkProps {
  /** No marker line in the note: the pin waits at the end and writes nothing until dropped. */
  virtual?: boolean;
  /** Heading alignment mode for a placed marker ('child' or 'same'). */
  mode?: DropSpotMode;
  /** Set when the pin may be dragged: called with where it was dropped. */
  onMove?: (target: PreviewDropTarget) => void;
  /** Set when the marker line may be removed ("back to the end"). */
  onReset?: () => void;
  /** Set when the heading mode chip may be toggled. */
  onToggleMode?: () => void;
}

function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/** The preview's top-level blocks in document order (rects are read on demand). Elements without
 *  source offsets join a neighbouring block (groupPreviewBlocks); the pin itself is left out. */
function topLevelBlocks(root: HTMLElement): BlockGroup<HTMLElement>[] {
  const list: BlockSource<HTMLElement>[] = [];
  for (const child of Array.from(root.children)) {
    if (!(child instanceof HTMLElement) || child.classList.contains('mtl-drop-spot')) continue;
    const start = child.getAttribute('data-src-start');
    const end = child.getAttribute('data-src-end');
    list.push({ item: child, start: start === null ? undefined : Number(start), end: end === null ? undefined : Number(end) });
  }
  return groupPreviewBlocks(list);
}

/** Starts a pointer drag of the preview pin; dropping over the preview calls `onMove`. */
function startDrag(pin: HTMLElement, down: React.PointerEvent, onMove: (target: PreviewDropTarget) => void): void {
  if (down.button !== 0) return;
  down.preventDefault();
  down.stopPropagation();
  const root = (pin.closest('.prose') as HTMLElement | null) ?? pin.parentElement;
  if (!root) return;
  const scroller = scrollParent(pin);
  const startX = down.clientX;
  const startY = down.clientY;
  let lastX = startX;
  let lastY = startY;
  let dragging = false;
  let frame = 0;
  // Collected once (a big note has thousands of blocks); each move reads only a few rects.
  let items: BlockGroup<HTMLElement>[] = [];
  const indicator = document.createElement('div');
  indicator.className = 'mtl-drop-spot-indicator';

  const blockAt = (i: number): PreviewBlock => {
    const { items: els, anchor, start, end } = items[i];
    const top = els[0].getBoundingClientRect().top;
    const bottom = els[els.length - 1].getBoundingClientRect().bottom;
    if (anchor === els.length - 1) return { start, end, top, bottom };
    // Elements without offsets follow (e.g. footnotes): the marker renders right under the anchor.
    const markBottom = els[anchor].getBoundingClientRect().bottom;
    const markNextTop = els[anchor + 1].getBoundingClientRect().top;
    return { start, end, top, bottom, markBottom, markNextTop };
  };
  const inside = (x: number, y: number) => {
    const box = (scroller ?? root).getBoundingClientRect();
    return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  };
  /** The drop target for `y` and the blocks around it (binary search: block middles go down the page). */
  const targetAt = (y: number): { target: PreviewDropTarget; near: PreviewBlock[] } => {
    let lo = 0;
    let hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const b = blockAt(mid);
      if (y < (b.top + b.bottom) / 2) hi = mid;
      else lo = mid + 1;
    }
    // `lo` is the first block whose middle is below `y`; only it and the one before matter.
    const near: PreviewBlock[] = [];
    if (lo > 0) near.push(blockAt(lo - 1));
    if (lo < items.length) near.push(blockAt(lo));
    return { target: previewDropOffset(near, y), near };
  };

  const refresh = () => {
    if (!items.length || !inside(lastX, lastY)) {
      indicator.style.display = 'none';
      return;
    }
    const { target, near } = targetAt(lastY);
    const y = previewDropLineY(near, target);
    if (y === null) {
      indicator.style.display = 'none';
      return;
    }
    const box = root.getBoundingClientRect();
    indicator.style.display = 'block';
    indicator.style.left = `${box.left}px`;
    indicator.style.width = `${box.width}px`;
    indicator.style.top = `${y - 1}px`;
  };
  /** Scrolls while the pointer is near the preview's top or bottom edge. */
  const autoScroll = () => {
    frame = 0;
    if (!dragging || !scroller) return;
    const box = scroller.getBoundingClientRect();
    let step = 0;
    if (lastY < box.top + AUTOSCROLL_EDGE) step = -Math.ceil(((box.top + AUTOSCROLL_EDGE - lastY) / AUTOSCROLL_EDGE) * AUTOSCROLL_MAX_STEP);
    else if (lastY > box.bottom - AUTOSCROLL_EDGE) step = Math.ceil(((lastY - (box.bottom - AUTOSCROLL_EDGE)) / AUTOSCROLL_EDGE) * AUTOSCROLL_MAX_STEP);
    if (step === 0) return;
    if (step < 0 ? scroller.scrollTop <= 0 : scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1) return;
    step = Math.max(-AUTOSCROLL_MAX_STEP, Math.min(AUTOSCROLL_MAX_STEP, step));
    scroller.scrollTop += step; // the scroll listener redraws the indicator
    frame = requestAnimationFrame(autoScroll);
  };
  const finish = () => {
    dragging = false;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', finish, true);
    window.removeEventListener('keydown', onKey, true);
    scroller?.removeEventListener('scroll', onScroll);
    indicator.remove();
    document.body.classList.remove('mtl-drop-spot-dragging');
  };
  const onPointerMove = (e: PointerEvent) => {
    lastX = e.clientX;
    lastY = e.clientY;
    if (!dragging) {
      if (Math.abs(lastX - startX) < DRAG_THRESHOLD && Math.abs(lastY - startY) < DRAG_THRESHOLD) return;
      dragging = true;
      items = topLevelBlocks(root);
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
    if (!wasDragging || !root.isConnected || !items.length || !inside(e.clientX, e.clientY)) return;
    onMove(targetAt(e.clientY).target);
  };
  const onKey = (e: KeyboardEvent) => {
    // Only a drag that has started is cancelled.
    if (e.key !== 'Escape' || !dragging) return;
    e.preventDefault();
    e.stopPropagation();
    finish();
  };
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', finish, true);
  window.addEventListener('keydown', onKey, true);
  scroller?.addEventListener('scroll', onScroll, { passive: true });
}

/** The drop spot as shown in the preview: draggable when `onMove` is set. */
export function DropSpotMark({ virtual = false, mode = 'child', onMove, onReset, onToggleMode }: DropSpotMarkProps) {
  const tr = useT();
  const rootRef = React.useRef<HTMLDivElement | null>(null);
  const dragProps = onMove
    ? {
        title: tr.dropSpotDragHint,
        onPointerDown: (e: React.PointerEvent) => rootRef.current && startDrag(rootRef.current, e, onMove),
      }
    : { style: { cursor: 'default' as const } };
  const modeLabel = mode === 'same' ? tr.dropSpotModeSame : tr.dropSpotModeChild;
  const modeTitle = mode === 'same' ? tr.dropSpotModeSameTitle : tr.dropSpotModeChildTitle;
  return (
    <div
      ref={rootRef}
      className={`mtl-drop-spot not-prose${virtual ? ' mtl-drop-spot--virtual' : ''}`}
      contentEditable={false}
    >
      <span className="mtl-drop-spot__face" {...dragProps}>
        <img src={logo} alt="" draggable={false} />
      </span>
      <span className="mtl-drop-spot__bubble" {...dragProps}>
        {tr.dropSpotBubble}
      </span>
      <span className="mtl-drop-spot__line" {...dragProps} />
      {!virtual &&
        (onToggleMode ? (
          <button
            type="button"
            className="mtl-drop-spot__mode"
            data-mode={mode}
            aria-label={modeTitle}
            title={modeTitle}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onToggleMode}
          >
            {modeLabel}
          </button>
        ) : (
          <span className="mtl-drop-spot__mode" data-mode={mode} title={modeTitle} style={{ cursor: 'default' }}>
            {modeLabel}
          </span>
        ))}
      {!virtual && onReset && (
        <button
          type="button"
          className="mtl-drop-spot__remove"
          aria-label={tr.dropSpotRemove}
          title={tr.dropSpotRemove}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onReset}
        >
          ✕
        </button>
      )}
    </div>
  );
}
