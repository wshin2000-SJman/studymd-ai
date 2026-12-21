// Last note text kept outside React so the crash screen can still show it.
const KEY = 'studymd.lastNote';
const MAX_MIRROR = 2 * 1024 * 1024;

let memText: string | null = null;
let memPath: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function mirror(): void {
  timer = null;
  try {
    if (memText === null || memText.length > MAX_MIRROR) {
      sessionStorage.removeItem(KEY);
      return;
    }
    sessionStorage.setItem(KEY, JSON.stringify({ path: memPath, text: memText }));
  } catch {
    /* storage full or unavailable */
  }
}

/** Cheap: stores a reference; the sessionStorage copy is written at most once a second. */
export function setLastNote(path: string | null, text: string): void {
  // A fresh/reset App starts empty: don't overwrite a stored non-empty note with it.
  if (path === null && text === '' && memText) return;
  memPath = path;
  memText = text;
  if (timer === null) {
    timer = setTimeout(mirror, 1000);
    (timer as { unref?: () => void }).unref?.();
  }
}

export function getLastNote(): { path: string | null; text: string } | null {
  if (memText !== null) return { path: memPath, text: memText };
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw);
      if (typeof v?.text === 'string') return { path: v.path ?? null, text: v.text };
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Forgets the kept note when it was deleted (`isGone(path)`), so the crash
 * screen never offers text of a note that is already in the trash.
 */
export function forgetLastNote(isGone: (path: string) => boolean): void {
  if (memPath !== null && isGone(memPath)) {
    memPath = null;
    memText = null;
  }
  try {
    const raw = sessionStorage.getItem(KEY);
    if (raw) {
      const v = JSON.parse(raw);
      if (typeof v?.path === 'string' && isGone(v.path)) sessionStorage.removeItem(KEY);
    }
  } catch {
    /* storage unavailable or unreadable */
  }
}
