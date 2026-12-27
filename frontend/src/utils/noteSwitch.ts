/** Pure helpers for saving and switching notes (kept framework-free for tests). */

/** A save that got no answer (timeout): it may still have reached the disk. */
export type UnansweredSave = { path: string; body: string };

/**
 * If the unanswered save to `targetPath` did land (the disk holds exactly the
 * text that was sent), returns the file time to use as the new base and the
 * text now known to be saved. Otherwise null (keep the current behaviour).
 */
export function adoptLandedSave(
  unanswered: UnansweredSave | null,
  targetPath: string,
  onDisk: { content: string; mtime?: number; hash?: string }
): { baseMtime: number; lastSavedBody: string; baseHash?: string } | null {
  if (!unanswered || unanswered.path !== targetPath) return null;
  if (onDisk.content !== unanswered.body) return null;
  if (typeof onDisk.mtime !== 'number') return null;
  const landed: { baseMtime: number; lastSavedBody: string; baseHash?: string } = {
    baseMtime: onDisk.mtime,
    lastSavedBody: unanswered.body,
  };
  if (typeof onDisk.hash === 'string') landed.baseHash = onDisk.hash;
  return landed;
}

/** 'ok': saved or nothing to save. 'discard': leave without saving. 'stay': don't leave. */
export type LeaveResult = 'ok' | 'discard' | 'stay';

export type SwitchNoteDeps<T> = {
  /** Saves the open note before leaving (asks the user only when a save really failed). */
  save: () => Promise<LeaveResult>;
  /** Loads the next note; null when it failed or a newer load replaced it. */
  fetch: () => Promise<{ data: T; signal: AbortSignal } | null>;
  /** True while the note that was open at the start is still the open one. */
  isSameNote: () => boolean;
  /** True when the open note has text that is not on disk yet. */
  hasUnsavedEdits: () => boolean;
  /** Current editor text (to notice whether anything new was typed). */
  currentText: () => string;
  /** Shows the loaded note. */
  show: (data: T) => void;
};

/**
 * Leaves the open note for another one without dropping edits: saves, loads
 * the next note, and then keeps saving while the old note got new typing
 * (during the load or during a save) before showing the next note.
 * Returns true when the next note is shown.
 */
export async function switchNote<T>(deps: SwitchNoteDeps<T>): Promise<boolean> {
  const first = await deps.save();
  if (first === 'stay') return false;
  const loaded = await deps.fetch();
  if (!loaded) return false;

  if (first === 'ok') {
    let discarded = false;
    while (!loaded.signal.aborted && deps.isSameNote() && deps.hasUnsavedEdits()) {
      const tried = deps.currentText();
      const result = await deps.save();
      if (result === 'stay') return false;
      if (result === 'discard') {
        discarded = true;
        break;
      }
      // A save that changed nothing with no new typing: stop, don't spin.
      if (deps.hasUnsavedEdits() && deps.currentText() === tried) break;
    }
    // Leaving now would drop text that is not on disk (and the user did not
    // choose to discard it): stay on the old note.
    if (!discarded && !loaded.signal.aborted && deps.isSameNote() && deps.hasUnsavedEdits()) {
      return false;
    }
  }

  if (loaded.signal.aborted) return false;
  deps.show(loaded.data);
  return true;
}

/**
 * Loads and shows a note only while the editor stays "idle" (nothing open at start-up, or the
 * same untouched note for a reload). `idle` is checked before the load and again right before
 * showing: a note the user opened, or text typed while the load was waiting, is never replaced
 * (audit M4, L6). `fetch` gives null when the load failed or a newer one replaced it.
 * Returns true when the loaded note is shown.
 */
export async function loadIfStillIdle<T>(deps: {
  idle: () => boolean;
  fetch: () => Promise<T | null>;
  show: (data: T) => void;
}): Promise<boolean> {
  if (!deps.idle()) return false;
  const data = await deps.fetch();
  if (data === null || !deps.idle()) return false;
  deps.show(data);
  return true;
}

/**
 * The open note is about to be closed for good with no way to save it any more (the notes
 * folder changed): unsaved text is kept as a draft first, and only then closed (audit L7).
 */
export async function keepTextBeforeClosing(deps: {
  hasUnsavedEdits: () => boolean;
  keep: () => Promise<void>;
}): Promise<'clean' | 'kept'> {
  if (!deps.hasUnsavedEdits()) return 'clean';
  await deps.keep();
  return 'kept';
}
