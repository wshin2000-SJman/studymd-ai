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

/** How many times the text may change during a slow server call before we stop and ask again. */
const MAX_CATCH_UP = 5;

/**
 * Conflict "Reload": keeps the editor text as an earlier version first, then reloads. Text
 * typed while the copy was being written is copied again, so every keystroke is kept.
 * A failed copy throws (nothing is reloaded); text that keeps changing gives 'failed'.
 */
export async function reloadKeepingText(deps: {
  current: () => string;
  saved: () => string;
  snapshot: (text: string) => Promise<void>;
  reload: () => Promise<boolean>;
}): Promise<'saved' | 'failed'> {
  let kept: string | null = null;
  for (let i = 0; i <= MAX_CATCH_UP; i++) {
    const text = deps.current();
    if (text === deps.saved() || text === kept) {
      return (await deps.reload()) ? 'saved' : 'failed';
    }
    if (i === MAX_CATCH_UP) break;
    await deps.snapshot(text);
    kept = text;
  }
  return 'failed';
}

/**
 * Why "Keep both" stopped: no free copy name, or the text kept changing (the copy at
 * `copyPath` was made, the editor still holds the newest text).
 */
export class KeepBothError extends Error {
  kind: 'no_free_name' | 'kept_changing';
  copyPath?: string;
  constructor(kind: 'no_free_name' | 'kept_changing', copyPath?: string) {
    super(kind);
    this.name = 'KeepBothError';
    this.kind = kind;
    this.copyPath = copyPath;
  }
}

/**
 * Conflict "Keep both": saves the editor text as a new note (`create(n, text)` with the
 * n-th copy name; `isTaken` says a name exists, so the next one is tried), brings the copy
 * up to date with anything typed meanwhile, then reloads the original. Throws (a
 * `KeepBothError`, or the server's error) when the copy can't be made or kept current; the
 * text then stays on screen.
 */
export async function keepBothKeepingText(deps: {
  current: () => string;
  create: (n: number, text: string) => Promise<{ path: string; hash?: string }>;
  update: (path: string, text: string, baseHash?: string) => Promise<{ hash?: string }>;
  isTaken: (err: unknown) => boolean;
  reload: () => Promise<boolean>;
}): Promise<{ path: string }> {
  let text = deps.current();
  let created: { path: string; hash?: string } | null = null;
  for (let n = 1; n <= 100 && !created; n++) {
    try {
      created = await deps.create(n, text);
    } catch (err) {
      if (!deps.isTaken(err)) throw err;
    }
  }
  if (!created) throw new KeepBothError('no_free_name');
  let hash = created.hash;
  for (let i = 0; i < MAX_CATCH_UP && deps.current() !== text; i++) {
    const now = deps.current();
    hash = (await deps.update(created.path, now, hash)).hash;
    text = now;
  }
  if (deps.current() !== text) throw new KeepBothError('kept_changing', created.path);
  await deps.reload();
  return { path: created.path };
}
