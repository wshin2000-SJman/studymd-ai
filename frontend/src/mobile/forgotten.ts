/** "A note you may have forgotten": one old note per day, the same one all day. */
import type { NoteSummary } from '../types.ts';

export const FORGOTTEN_SHOWN_KEY = 'studymd_mobile_forgotten_shown';
const DAYS = 90;
const DAY_MS = 86_400_000;

type Positions = Record<string, { opened: string; missing_since?: string | null }>;

function dayNumber(date: string): number {
  const [y, m, d] = date.slice(0, 10).split('-').map(Number);
  return Math.floor(Date.UTC(y, (m || 1) - 1, d || 1) / DAY_MS);
}

/** FNV-1a, 32 bit. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function pickForgotten(
  files: NoteSummary[],
  positions: Positions,
  today: string,
  shown: { day: string; path: string } | null
): string | null {
  const t = dayNumber(today);
  if (Number.isNaN(t)) return null;
  const candidates = files
    .filter((f) => {
      const pos = positions[f.path];
      if (pos?.missing_since) return false;
      // Edited recently (e.g. on the desktop) means not forgotten, whatever the last open was.
      // `!(x >= DAYS)` so a date that does not parse (NaN) is never picked.
      if (!f.updated_at || !(t - dayNumber(f.updated_at) >= DAYS)) return false;
      if (pos && !(t - dayNumber(pos.opened) >= DAYS)) return false;
      return true;
    })
    .map((f) => f.path)
    .sort();
  if (candidates.length === 0) return null;
  if (shown && shown.day === today && candidates.includes(shown.path)) return shown.path;
  return candidates[hash(today) % candidates.length];
}
