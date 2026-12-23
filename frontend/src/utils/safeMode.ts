/**
 * Plugin safe mode (S-L5). Plugins run inside this page, so a broken one (an endless loop, an
 * overlay over everything) can make the app unusable, and the switch to turn it off is in that
 * same page. So:
 *
 * - Each start that loads plugins first adds one to `studymd_plugin_start_failures` (kept in
 *   localStorage and, through ui-state, on the server, so another port sees it too).
 * - Once the page has run for `STARTED_AFTER_MS` after the plugins loaded, the count goes back to 0.
 * - After `SAFE_AFTER` starts in a row that never got there, the app opens with plugins off and a
 *   banner with "turn them back on". `?safe=1` in the address does the same at once.
 */
export const START_FAILURES_KEY = 'studymd_plugin_start_failures';
export const SAFE_AFTER = 2;
export const STARTED_AFTER_MS = 15_000;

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

/** The address to load for "turn plugins back on" (`?safe=1` removed). */
export function withoutSafe(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('safe');
  return u.pathname + u.search + u.hash;
}
