/** "Latest wins": only the newest ticket is current; `cancel()` invalidates every pending one. */
export function latestGate(): { next: () => number; cancel: () => void; isCurrent: (n: number) => boolean } {
  let seq = 0;
  return {
    next: () => ++seq,
    cancel: () => {
      seq++;
    },
    isCurrent: (n) => n === seq,
  };
}
