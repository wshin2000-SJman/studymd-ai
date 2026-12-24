/** A top-level preview block: its source offsets (`data-src-start/end`) and its screen top/bottom. */
export interface PreviewBlock {
  start: number;
  end: number;
  top: number;
  bottom: number;
  /**
   * When elements without offsets follow the block's own element (e.g. the footnotes section):
   * that element's bottom and the next element's top. The marker renders between them, so the
   * drop line is drawn there.
   */
  markBottom?: number;
  markNextTop?: number;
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
  const b = blocks[i];
  if (b.markBottom !== undefined && b.markNextTop !== undefined) return (b.markBottom + b.markNextTop) / 2;
  const next = blocks[i + 1];
  return next ? (b.bottom + next.top) / 2 : b.bottom + 4;
}

/** A top-level preview element and its source offsets (missing when it has none). */
export interface BlockSource<T> {
  item: T;
  start?: number;
  end?: number;
}

/** Top-level elements grouped into drop blocks: each with its source offsets and its elements. */
export interface BlockGroup<T> {
  items: T[];
  /** Index in `items` of the element the offsets belong to. */
  anchor: number;
  start: number;
  end: number;
}

/**
 * Groups the preview's top-level elements (in document order, the pin itself left out) into
 * blocks. An element without offsets (e.g. the footnotes section) counts as part of the block
 * before it, or of the first block when it comes first, for the half-split. The drop line is
 * drawn right under the block's own element (`anchor`), where the marker renders.
 */
export function groupPreviewBlocks<T>(list: BlockSource<T>[]): BlockGroup<T>[] {
  const groups: BlockGroup<T>[] = [];
  let leading: T[] = [];
  for (const b of list) {
    const positioned = typeof b.start === 'number' && typeof b.end === 'number' && Number.isFinite(b.start) && Number.isFinite(b.end);
    if (positioned) {
      groups.push({ items: [...leading, b.item], anchor: leading.length, start: b.start as number, end: b.end as number });
      leading = [];
    } else if (groups.length) {
      groups[groups.length - 1].items.push(b.item);
    } else {
      leading.push(b.item);
    }
  }
  return groups;
}

/**
 * `offset` in `shown` (the text the preview drew) moved to the same place in `current` (the
 * editor's newer text), found by their common start and end. An offset inside the changed part
 * goes to the end of the new part. Used when the split-view preview lags behind typing.
 */
export function mapOffset(shown: string, current: string, offset: number): number {
  if (shown === current) return offset;
  const max = Math.min(shown.length, current.length);
  let pre = 0;
  while (pre < max && shown.charCodeAt(pre) === current.charCodeAt(pre)) pre++;
  let suf = 0;
  while (suf < max - pre && shown.charCodeAt(shown.length - 1 - suf) === current.charCodeAt(current.length - 1 - suf)) suf++;
  if (offset <= pre) return offset;
  if (offset >= shown.length - suf) return offset + (current.length - shown.length);
  return current.length - suf;
}
