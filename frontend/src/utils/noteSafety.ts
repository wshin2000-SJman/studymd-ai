/** Pure helpers that keep notes from changing or getting lost (kept framework-free for tests). */
import type { NotesFolderStatus } from '../types';

/**
 * The text the editor works with: no BOM, every line break `\n`. The editor (CodeMirror)
 * reads `\r\n` and a lone `\r` as line breaks too, so giving it anything else would make it
 * differ from the loaded text and mark an untouched note as modified. The server puts the
 * file's own line breaks and BOM back when saving.
 */
export function toEditorText(text: string): string {
  const noBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return noBom.includes('\r') ? noBom.replace(/\r\n?/g, '\n') : noBom;
}

/**
 * Smallest single change that turns `from` into `to` (common prefix/suffix kept). A boundary
 * never falls between `\r` and `\n`: the editor would read the split halves as two line
 * breaks and add a blank line.
 */
export function minimalChange(from: string, to: string): { from: number; to: number; insert: string } {
  let start = 0;
  const maxStart = Math.min(from.length, to.length);
  while (start < maxStart && from.charCodeAt(start) === to.charCodeAt(start)) start += 1;
  let endFrom = from.length;
  let endTo = to.length;
  while (endFrom > start && endTo > start && from.charCodeAt(endFrom - 1) === to.charCodeAt(endTo - 1)) {
    endFrom -= 1;
    endTo -= 1;
  }
  const CR = 13;
  const LF = 10;
  // The common prefix ends with \r and either side goes on with \n: take the \r into the change.
  if (start > 0 && from.charCodeAt(start - 1) === CR && (from.charCodeAt(start) === LF || to.charCodeAt(start) === LF)) {
    start -= 1;
  }
  // The common suffix starts with \n and either side has \r just before it: take the \n in.
  if (
    endFrom < from.length &&
    from.charCodeAt(endFrom) === LF &&
    (from.charCodeAt(endFrom - 1) === CR || to.charCodeAt(endTo - 1) === CR)
  ) {
    endFrom += 1;
    endTo += 1;
  }
  return { from: start, to: endFrom, insert: to.slice(start, endTo) };
}

/**
 * Name of the "Keep both" copy next to `path`: `<name> (내 사본).md`, `(내 사본 2)`, ...
 * (`(my copy)`, `(my copy 2)` in English). `n` counts from 1.
 */
export function copyNoteName(path: string, lang: 'ko' | 'en', n: number): string {
  const stem = path.replace(/\.md$/i, '');
  const label = lang === 'ko' ? '내 사본' : 'my copy';
  return `${stem} (${n <= 1 ? label : `${label} ${n}`}).md`;
}

/**
 * After the window gets focus again: 'reload' quietly when the note changed on disk and has
 * no unsaved edits, 'conflict' when it changed and has edits, otherwise 'none'.
 */
export function diskCheckAction(state: {
  baseHash: string | undefined;
  diskHash: string;
  dirty: boolean;
}): 'none' | 'reload' | 'conflict' {
  if (!state.baseHash || state.diskHash === state.baseHash) return 'none';
  return state.dirty ? 'conflict' : 'reload';
}

/** The notes folder status when it needs the banner (not usable, or a fallback); else null. */
export function notesFolderProblem(status: NotesFolderStatus | undefined | null): NotesFolderStatus | null {
  if (!status || status.status === 'ok') return null;
  return status;
}
