/** A top-level preview block: its source offsets (`data-src-start/end`) and its screen top/bottom. */
export interface PreviewBlock {
  start: number;
  end: number;
  top: number;
  bottom: number;
}

export type PreviewDropTarget = { kind: 'top' } | { kind: 'after'; offset: number };

/**
 * Where a pin dropped at screen height `y` goes, given the preview's top-level blocks in document
 * order: above the middle of the first block means the very top of the note; otherwise after the
 * last block whose middle is above `y` (its `end` offset, which `placeDropSpotChanges` snaps to
 * after the whole block). Gaps between blocks fall to the nearer middle.
 */
export function previewDropOffset(blocks: PreviewBlock[], y: number): PreviewDropTarget {
  let after = -1;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (y < (b.top + b.bottom) / 2) break;
    after = i;
  }
  return after === -1 ? { kind: 'top' } : { kind: 'after', offset: blocks[after].end };
}

/**
 * Screen y of the drop line for `target`: halfway between the block it goes after and the next
 * one (above the first block for the top, just below the last block at the end).
 */
export function previewDropLineY(blocks: PreviewBlock[], target: PreviewDropTarget): number | null {
  if (!blocks.length) return null;
  if (target.kind === 'top') return blocks[0].top - 4;
  const i = blocks.findIndex((b) => b.end === target.offset);
  if (i === -1) return null;
  const next = blocks[i + 1];
  return next ? (blocks[i].bottom + next.top) / 2 : blocks[i].bottom + 4;
}
