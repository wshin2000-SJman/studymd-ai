import type { TrashItem } from '../types';

/** Notes and folders the app deleted can be restored. */
export function canRestore(item: TrashItem): boolean {
  return item.kind === 'note' || item.kind === 'folder';
}

/** Anything but an item made outside the app (odd name or a link) can be deleted for good. */
export function canDelete(item: TrashItem): boolean {
  return item.kind !== 'outside';
}

/** What "Empty trash" deletes: exactly the listed items that can be deleted. */
export function emptyableIds(items: readonly TrashItem[]): string[] {
  return items.filter(canDelete).map((i) => i.id);
}
