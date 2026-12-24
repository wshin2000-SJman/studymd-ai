/** Reading position as a scroll fraction (0 = top, 1 = bottom). */

export function scrollFraction(scrollTop: number, scrollHeight: number, clientHeight: number): number {
  const room = scrollHeight - clientHeight;
  if (!(room > 0)) return 0;
  return Math.min(1, Math.max(0, scrollTop / room));
}

export function scrollTopFor(fraction: number, scrollHeight: number, clientHeight: number): number {
  const room = scrollHeight - clientHeight;
  if (!(room > 0) || !Number.isFinite(fraction)) return 0;
  return Math.round(Math.min(1, Math.max(0, fraction)) * room);
}

const pendingSaves = new Set<Promise<unknown>>();

/** A position save that is still on its way (the reader leaves without waiting for it). */
export function trackPositionSave(p: Promise<unknown>): void {
  const q: Promise<unknown> = p.catch(() => undefined).finally(() => pendingSaves.delete(q));
  pendingSaves.add(q);
}

/** Resolves when every tracked save has ended (failed ones too): read recents after this. */
export async function positionSavesDone(): Promise<void> {
  while (pendingSaves.size > 0) await Promise.all([...pendingSaves]);
}
