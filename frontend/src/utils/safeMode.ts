/**
 * Plugin safe mode (S-L5). Plugins run inside this page, so a broken one (an endless loop, an
 * overlay over everything) can make the app unusable, and the switch to turn it off is in that
 * same page. So:
 *
 * - Each start that loads plugins first adds one to `studymd_plugin_start_failures` (kept in
 *   localStorage and, through ui-state, on the server, so another port sees it too).
 * - Once the page has run for `STARTED_AFTER_MS` after the plugins loaded, the count goes back to 0.
 * - Closing or reloading the page after the plugins loaded but before that takes the one back off
 *   (a quick look is not a failed start), unless the page had an error while they were loading
 *   (`PluginStartWatch`). Leaving while they are still loading stays counted, and so does a hang.
 * - After `SAFE_AFTER` starts in a row that never got there, the app opens with plugins off and a
 *   banner with "turn them back on". `?safe=1` in the address does the same at once.
 * - Turning a plugin on or off, removing one, or "turn back on" clears the count (`pluginsChanged`).
 */
export const START_FAILURES_KEY = 'studymd_plugin_start_failures';
export const SAFE_AFTER = 2;
export const STARTED_AFTER_MS = 5_000;

export type SafeModeReason = 'failures' | 'url';

interface KV {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function startFailures(storage: KV | null): number {
  try {
    const n = Number.parseInt(storage?.getItem(START_FAILURES_KEY) ?? '0', 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Why plugins must stay off for this start, or null to load them. */
export function safeModeReason(search: string, storage: KV | null): SafeModeReason | null {
  if (new URLSearchParams(search).get('safe') === '1') return 'url';
  return startFailures(storage) >= SAFE_AFTER ? 'failures' : null;
}

function write(storage: KV | null, n: number): void {
  try {
    storage?.setItem(START_FAILURES_KEY, String(n));
  } catch {
    // Storage blocked: safe mode by count can't work there; `?safe=1` still does.
  }
}

/** Right before the plugins load: counts this start as failed until `markStarted`. */
export function markPluginStart(storage: KV | null): number {
  const n = startFailures(storage) + 1;
  write(storage, n);
  return n;
}

/** The page started fine with its plugins (or the user turned them back on). */
export function markStarted(storage: KV | null): void {
  write(storage, 0);
}

/** The user changed which plugins run: earlier failed starts no longer say anything. */
export function pluginsChanged(storage: KV | null): void {
  write(storage, 0);
}

/**
 * One start with plugins: `begin` before they load, `error` for an uncaught page error, `finish`
 * once they loaded, `leave` when the page goes away (pagehide). `share(keepalive)` sends the count
 * to the server after it changed.
 */
export class PluginStartWatch {
  private readonly storage: KV | null;
  private readonly share: (keepalive: boolean) => void;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private counted = false;
  private finished = false;
  private errored = false;
  private good = false;

  constructor(
    storage: KV | null,
    share: (keepalive: boolean) => void,
    setTimer: (fn: () => void, ms: number) => unknown = (fn, ms) => setTimeout(fn, ms)
  ) {
    this.storage = storage;
    this.share = share;
    this.setTimer = setTimer;
  }

  begin(): void {
    markPluginStart(this.storage);
    this.counted = true;
  }

  /** An uncaught error; only counts while the plugins are still loading. */
  error(): void {
    if (!this.finished) this.errored = true;
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.setTimer(() => {
      if (!this.counted) return;
      this.good = true;
      this.counted = false;
      markStarted(this.storage);
      this.share(false);
    }, STARTED_AFTER_MS);
  }

  leave(): void {
    // Gone while the plugins were still loading (a plugin that reloads the page from
    // `activate`, or an error): that start stays counted. A person rarely leaves that fast.
    if (!this.counted || this.good || this.errored || !this.finished) return;
    // A quick close or reload after loading: this start was never a failure.
    this.counted = false;
    write(this.storage, Math.max(0, startFailures(this.storage) - 1));
    this.share(true);
  }
}

/** The address to load for "turn plugins back on" (`?safe=1` removed). */
export function withoutSafe(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('safe');
  return u.pathname + u.search + u.hash;
}
