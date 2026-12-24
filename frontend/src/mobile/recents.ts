/**
 * "Recently opened": the server keeps only the day a file was opened, so files opened on the
 * same day are ordered by the time this phone last opened them (path -> ms in localStorage).
 */
export const OPENED_AT_KEY = 'studymd_mobile_opened_at';
/** Keep at most this many paths (the newest). */
export const OPENED_AT_MAX = 300;

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStore(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readOpenedAt(store: Store | null = defaultStore()): Record<string, number> {
  if (!store) return {};
  try {
    const v = JSON.parse(store.getItem(OPENED_AT_KEY) || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, number> = {};
    for (const [k, n] of Object.entries(v)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
    return out;
  } catch {
    return {};
  }
}

/** Notes that `path` was opened now; the oldest entries beyond OPENED_AT_MAX are dropped. */
export function rememberOpened(path: string, now: number = Date.now(), store: Store | null = defaultStore()): void {
  if (!store) return;
  const map = readOpenedAt(store);
  map[path] = now;
  const kept = Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .slice(0, OPENED_AT_MAX);
  try {
    store.setItem(OPENED_AT_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // storage full or off: the order falls back to the day only
  }
}

/** Newest day first; on the same day, the one opened last on this phone first. */
export function sortRecents<T extends { opened: string }>(
  entries: [string, T][],
  openedAt: Record<string, number>
): [string, T][] {
  return [...entries].sort((a, b) => b[1].opened.localeCompare(a[1].opened) || (openedAt[b[0]] ?? 0) - (openedAt[a[0]] ?? 0));
}
