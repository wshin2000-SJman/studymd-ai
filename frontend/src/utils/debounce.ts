/**
 * Runs the last scheduled function once, `ms` after the last call to `schedule` (S-L3: the
 * library stats walk every note, so they are refreshed once typing has paused, not per save).
 */
export class Debouncer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly ms: number;

  constructor(ms: number) {
    this.ms = ms;
  }

  schedule(fn: () => void): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = null;
      fn();
    }, this.ms);
  }

  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  get pending(): boolean {
    return this.timer !== null;
  }
}

/** Stats after saves: at most once per 30 s of saving. */
export const STATS_REFRESH_DEBOUNCE_MS = 30_000;
/** Links (backlink counts) after saves: once per pause of 5 s. */
export const LINKS_REFRESH_DEBOUNCE_MS = 5_000;
