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
