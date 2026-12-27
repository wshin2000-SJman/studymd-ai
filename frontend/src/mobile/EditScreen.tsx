/**
 * Phone edit screen for one Markdown note.
 *
 * Save and safety rules are the desktop App's (CLAUDE.md "알아둔 함정"), with the same utils:
 * - the loaded text goes through `toEditorText` (no `\r` in the editor: opening never marks the
 *   note modified, and leaving without typing sends no PUT);
 * - saves run in the phone-wide SaveQueue with `base_hash` and `root_id`; 409 opens the conflict
 *   sheet ("Reload" = `reloadKeepingText` with a history snapshot first, "Keep both" =
 *   `keepBothKeepingText`), the editor is locked (`editLocked`) while they run; 412/403 never
 *   force; 404 offers "Save as a new note";
 * - unsaved text goes to the DraftJournal every 2 s (refresh every 10 s), at once after a
 *   failed save, and with `flushNow` when the app is hidden or closed;
 * - the relaunch guard keeps unsaved text when the token stops working.
 * The desktop App keeps all this inside its component (React state mixed with its sidebar,
 * chat and plugins), so the minimum is repeated here instead of changing the desktop code.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/useT.ts';
import { getLang } from '../i18n/index.ts';
import {
  createNote,
  getErrorBody,
  getErrorStatus,
  getNote,
  getNoteMeta,
  saveNote,
  setRelaunchGuard,
  snapshotNote,
} from '../api/client.ts';
import type { NoteContent, NotesFolderStatus } from '../types.ts';
import { MarkdownEditor, type MarkdownEditorHandle } from '../components/MarkdownEditor.tsx';
import { DraftRecoveryModal } from '../components/DraftRecoveryModal.tsx';
import { DRAFT_INTERVAL_MS, findRecoverable, saveAsNewNote, type Draft } from '../utils/drafts.ts';
import {
  copyNoteName,
  KeepBothError,
  keepBothKeepingText,
  notesFolderProblem,
  reloadKeepingText,
  toEditorText,
} from '../utils/noteSafety.ts';
import type { SaveResult } from '../utils/saveQueue.ts';
import { adoptLandedSave, loadIfStillIdle, type UnansweredSave } from '../utils/noteSwitch.ts';
import { retriesAfterSaveFailure, tooBigToSave } from '../utils/saveLimit.ts';
import {
  askAgainWhenOpened,
  draftStores,
  phoneJournal,
  phoneSaveQueue,
  postponedDrafts,
  readNoteForDraft,
  recoveryQueue,
  removeDraft,
} from './noteStore.ts';
import RecoveryPrompt from './RecoveryPrompt.tsx';
import type { Screen } from './nav.ts';
import { cycleHeading, toggleBold, toggleList, type Edit, type Sel } from './editToolbar.ts';

/** Autosave this long after typing stops. */
export const AUTOSAVE_MS = 1000;

type Load = { kind: 'loading' } | { kind: 'ready' } | { kind: 'missing' } | { kind: 'error'; message: string };
type ConflictChoice = 'reload' | 'keep';
type Status = 'idle' | 'saving' | 'saved' | 'unsaved';

interface Props {
  path: string;
  /** Installs the "leave" check the back button runs (null removes it). `next`: open that instead. */
  setLeaveGuard: (guard: ((next?: Screen) => boolean) | null) => void;
  /** Leaves the screen (after the text is safe), then opens `next` if given. */
  onLeave: (next?: Screen) => void;
  /** The note now lives at another path (saved as a new note after it vanished). */
  onReplacePath: (path: string) => void;
  notify: (text: string) => void;
}

export default function EditScreen({ path, setLeaveGuard, onLeave, onReplacePath, notify }: Props) {
  const m = useT();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [editorKey, setEditorKey] = useState(0);
  const [content, setContent] = useState('');
  const [status, setStatus] = useState<Status>('idle');
  const [errors, setErrors] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const [stuck, setStuck] = useState(false);
  const [readOnly, setReadOnlyState] = useState(false);
  const [editLocked, setEditLockedState] = useState(false);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const [goneBusy, setGoneBusy] = useState(false);

  const editorRef = useRef<MarkdownEditorHandle>(null);
  const aliveRef = useRef(true);
  const contentRef = useRef('');
  /** Text last confirmed on disk. */
  const lastSavedRef = useRef('');
  const baseHashRef = useRef<string | undefined>(undefined);
  const baseMtimeRef = useRef<number | undefined>(undefined);
  const rootIdRef = useRef<string | undefined>(undefined);
  const loadedRef = useRef(false);
  const readOnlyRef = useRef(false);
  const editLockedRef = useRef(false);
  /** Autosave paused after a conflict, 412/403 or a missing file, until a manual save. */
  const blockedRef = useRef(false);
  const conflictResolveRef = useRef<((c: ConflictChoice) => void) | null>(null);
  /** A save of `body` got no answer: it may have landed. Checked before the next save. */
  const unansweredRef = useRef<UnansweredSave | null>(null);
  const autoTimer = useRef<number | null>(null);
  const draftTimer = useRef<number | null>(null);
  const errorsRef = useRef(0);
  errorsRef.current = errors;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const setReadOnly = useCallback((on: boolean) => {
    readOnlyRef.current = on;
    setReadOnlyState(on);
  }, []);
  const setEditLocked = useCallback((on: boolean) => {
    editLockedRef.current = on;
    setEditLockedState(on);
  }, []);

  const hasUnsavedEdits = useCallback(() => loadedRef.current && contentRef.current !== lastSavedRef.current, []);
  const currentDraft = useCallback((): Omit<Draft, 'savedAt' | 'textHash'> | null => {
    const rootId = rootIdRef.current;
    if (!loadedRef.current || !rootId) return null;
    return { rootId, path, text: contentRef.current, baseHash: baseHashRef.current };
  }, [path]);
  const journalNow = useCallback(
    (force = false) => {
      if (!hasUnsavedEdits()) return;
      const d = currentDraft();
      if (d) void phoneJournal.write(d, { force });
    },
    [currentDraft, hasUnsavedEdits]
  );
  const clearAutoSave = useCallback(() => {
    if (autoTimer.current !== null) window.clearTimeout(autoTimer.current);
    autoTimer.current = null;
  }, []);

  /** Shows `data` as the saved state (a load or a reload: a new editor, undo starts over). */
  const showLoaded = useCallback(
    (data: NoteContent) => {
      const text = toEditorText(data.content);
      lastSavedRef.current = text;
      contentRef.current = text;
      baseHashRef.current = data.hash;
      baseMtimeRef.current = typeof data.mtime === 'number' ? data.mtime : undefined;
      rootIdRef.current = data.root_id;
      loadedRef.current = true;
      blockedRef.current = false;
      unansweredRef.current = null;
      setReadOnly(data.read_only === true);
      setContent(text);
      setEditorKey((k) => k + 1);
      setErrors(0);
      setStatus('idle');
      setLoad({ kind: 'ready' });
    },
    [setReadOnly]
  );

  const reloadFromDisk = useCallback(async (): Promise<boolean> => {
    try {
      const data = await getNote(path);
      if (!aliveRef.current) return false;
      showLoaded(data);
      return true;
    } catch (err) {
      notifyRef.current(m.loadNoteFailed((err as Error).message));
      return false;
    }
  }, [m, path, showLoaded]);

  // Load once.
  useEffect(() => {
    let alive = true;
    askAgainWhenOpened(path);
    getNote(path)
      .then(async (data) => {
        if (!alive) return;
        showLoaded(data);
        // Kept unsaved text for this note? (after the load, so the prompt compares with it)
        if (!data.root_id) return;
        await phoneJournal.idle();
        const found = await findRecoverable({
          rootId: data.root_id,
          stores: draftStores,
          readNote: readNoteForDraft,
          remove: removeDraft,
          onlyPath: path,
          skip: (key) => postponedDrafts.has(key),
        }).catch(() => []);
        if (alive) recoveryQueue.add(found);
      })
      .catch((err) => {
        if (!alive) return;
        setLoad(getErrorStatus(err) === 404 ? { kind: 'missing' } : { kind: 'error', message: (err as Error).message });
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  const onChange = useCallback(
    (next: string) => {
      if (next === contentRef.current) return; // the editor echoing a load
      if (readOnlyRef.current || editLockedRef.current) return;
      contentRef.current = next;
      setContent(next);
      setStatus(next === lastSavedRef.current ? 'saved' : 'unsaved');
    },
    []
  );

  const askConflict = useCallback(
    () =>
      new Promise<ConflictChoice>((resolve) => {
        conflictResolveRef.current = resolve;
        setConflictOpen(true);
      }),
    []
  );

  const keepBoth = useCallback(async (): Promise<SaveResult> => {
    const lang = getLang();
    const rootId = rootIdRef.current;
    let copied = '';
    try {
      const { path: copyPath } = await keepBothKeepingText({
        current: () => contentRef.current,
        create: async (n, text) => {
          const made = await createNote(copyNoteName(path, lang, n), text, rootId);
          copied = text;
          return made;
        },
        update: async (copy, text, baseHash) => {
          const saved = await saveNote(copy, text, { baseHash, rootId });
          copied = text;
          return saved;
        },
        isTaken: (err) => getErrorStatus(err) === 409,
        reload: async () => {
          if (!aliveRef.current) return false;
          if (rootId) await removeDraft(rootId, path, [copied]); // the text is in the copy now
          return reloadFromDisk();
        },
      });
      notifyRef.current(m.keptBothToast(copyPath));
      return 'saved';
    } catch (err) {
      if (err instanceof KeepBothError) {
        setMessage(err.kind === 'kept_changing' && err.copyPath ? m.keepBothKeptChanging(err.copyPath) : m.keepBothNoFreeName);
      } else {
        setMessage(m.keepBothFailed((err as Error).message || m.unknownError));
      }
      return 'failed';
    }
  }, [m, path, reloadFromDisk]);

  /** 409: asks Reload / Keep both; whatever is thrown away is kept first. */
  const handleConflict = useCallback(async (): Promise<SaveResult> => {
    blockedRef.current = true;
    const choice = await askConflict();
    if (!aliveRef.current) return 'failed';
    setEditLocked(true);
    try {
      if (choice === 'keep') return await keepBoth();
      let kept = lastSavedRef.current;
      const result = await reloadKeepingText({
        current: () => contentRef.current,
        saved: () => lastSavedRef.current,
        snapshot: async (text) => {
          await snapshotNote(path, text, rootIdRef.current);
          kept = text;
        },
        reload: async () => {
          const rootId = rootIdRef.current;
          if (rootId) await removeDraft(rootId, path, [kept]); // the text is in history now
          return reloadFromDisk();
        },
      });
      if (result === 'failed') setMessage(m.editNotSaved);
      return result;
    } catch (err) {
      setMessage(m.snapshotBeforeReloadFailed((err as Error).message || m.unknownError));
      return 'failed';
    } finally {
      setEditLocked(false);
    }
  }, [askConflict, keepBoth, m, path, reloadFromDisk, setEditLocked]);

  /** A file the shell asked to open while the conflict sheet was up: opened after the answer. */
  const waitingNextRef = useRef<Screen | null>(null);
  const requestLeaveRef = useRef<((next?: Screen) => boolean) | null>(null);
  const resolveConflict = useCallback((choice: ConflictChoice) => {
    setConflictOpen(false);
    const resolve = conflictResolveRef.current;
    conflictResolveRef.current = null;
    resolve?.(choice);
    const waiting = waitingNextRef.current;
    if (waiting) {
      waitingNextRef.current = null;
      // The answered save finishes first (it keeps or reloads the text), then leave + open.
      void phoneSaveQueue.idle().then(() => {
        if (aliveRef.current) requestLeaveRef.current?.(waiting);
      });
    }
  }, []);

  /** Saves the editor text (one save at a time, in the phone-wide queue). */
  const save = useCallback(
    async (opts: { manual?: boolean } = {}): Promise<SaveResult> => {
      clearAutoSave();
      if (!loadedRef.current || readOnlyRef.current) return 'skipped';
      let failure: unknown = null;
      let tooBig = false;
      const result = await phoneSaveQueue.enqueue(async (): Promise<SaveResult> => {
        if (!aliveRef.current && !hasUnsavedEdits()) return 'skipped';
        if (conflictResolveRef.current) return 'skipped';
        if (!opts.manual && blockedRef.current) return 'skipped';
        if (opts.manual) blockedRef.current = false;
        // An earlier save got no answer (timeout, WebView frozen mid-request). If it did land,
        // take the file's new hash as our base so this save is not reported as a conflict
        // (desktop App.handleSaveNote does the same). True when it landed.
        const adoptIfLanded = async (): Promise<boolean> => {
          const unanswered = unansweredRef.current;
          if (!unanswered || unanswered.path !== path) return false;
          try {
            const onDisk = await getNote(path);
            const landed = adoptLandedSave(unanswered, path, { ...onDisk, content: toEditorText(onDisk.content) });
            if (!landed) return false;
            baseMtimeRef.current = landed.baseMtime;
            if (landed.baseHash) baseHashRef.current = landed.baseHash;
            lastSavedRef.current = landed.lastSavedBody;
            unansweredRef.current = null;
            return true;
          } catch {
            return false; // keep the check for next time; the save reports its own error
          }
        };
        const adopted = await adoptIfLanded();
        const body = contentRef.current;
        if (body === lastSavedRef.current) {
          if (!adopted) return 'skipped';
          // The unanswered save had all of it: done, like a save.
          const cur = currentDraft();
          if (cur) void phoneJournal.afterSave(cur, body);
          return 'saved';
        }
        // Over the server limit: don't send it at all (it would get 413 every time).
        if (tooBigToSave(body)) {
          tooBig = true;
          return 'failed';
        }
        if (aliveRef.current) setStatus('saving');
        try {
          const put = () =>
            saveNote(path, body, {
              baseMtime: baseMtimeRef.current,
              baseHash: baseHashRef.current,
              rootId: rootIdRef.current,
            });
          let saved;
          try {
            saved = await put();
          } catch (err) {
            // The unanswered save may have landed after our check: not a real conflict.
            if (getErrorStatus(err) !== 409 || !(await adoptIfLanded())) throw err;
            saved = await put();
          }
          if (typeof saved?.mtime === 'number') baseMtimeRef.current = saved.mtime;
          if (typeof saved?.hash === 'string') baseHashRef.current = saved.hash;
          lastSavedRef.current = body;
          if (unansweredRef.current?.path === path) unansweredRef.current = null;
          const cur = currentDraft();
          if (cur) void phoneJournal.afterSave(cur, body);
          return 'saved';
        } catch (err) {
          failure = err;
          // No answer (status 0): the write may still have reached the disk.
          if (getErrorStatus(err) === 0) unansweredRef.current = { path, body };
          return 'failed';
        }
      });
      if (result === 'saved') {
        if (aliveRef.current) {
          setErrors(0);
          setMessage(null);
          setStuck(false);
          setStatus(contentRef.current === lastSavedRef.current ? 'saved' : 'unsaved');
        }
        return result;
      }
      if (result !== 'failed') return result;
      // Keep the text that didn't reach the disk (IndexedDB too, the server may be gone).
      // (Too big: written like the 2 s journal, not forced on every pause of a 5 MB text.)
      journalNow(!tooBig);
      if (!aliveRef.current) return 'failed';
      setStatus('unsaved');
      const code = tooBig ? 413 : getErrorStatus(failure);
      if (!retriesAfterSaveFailure(code)) {
        // 413 (over 5 MB): no timed retries (`errors` stays). The text stays on screen and in
        // the drafts; the next edit tries again (cheap: checked here first).
        setMessage(m.noteTooBigToSave);
        setStuck(true);
        return 'failed';
      }
      const text = (failure as Error).message || m.unknownError;
      if (code === 409) return handleConflict();
      if (code === 412 || code === 403) {
        // 412: the notes folder changed; 403: read-only. Never forced: keep the text, say why.
        blockedRef.current = true;
        if (code === 403) setReadOnly(true);
        setMessage(text);
        return 'failed';
      }
      if (code === 404) {
        blockedRef.current = true;
        setMessage(m.noteFileMissing);
        setGone(true);
        return 'failed';
      }
      const folder = (getErrorBody(failure) as { notes_folder?: NotesFolderStatus } | undefined)?.notes_folder;
      const problem = code === 503 ? notesFolderProblem(folder) : null;
      setMessage(problem ? m.editFolderProblem : m.editSaveFailed(text));
      setErrors((n) => n + 1);
      return 'failed';
    },
    [clearAutoSave, currentDraft, handleConflict, hasUnsavedEdits, journalNow, m, path, setReadOnly]
  );
  const saveRef = useRef(save);
  saveRef.current = save;

  // Autosave 1 s after typing stops (longer waits after failures: 2 s, 4 s ... 30 s).
  useEffect(() => {
    clearAutoSave();
    if (load.kind !== 'ready' || conflictOpen || content === lastSavedRef.current) return;
    const delay = errors === 0 ? AUTOSAVE_MS : Math.min(30000, 2000 * 2 ** Math.min(errors - 1, 4));
    autoTimer.current = window.setTimeout(() => {
      autoTimer.current = null;
      if (blockedRef.current) return;
      void saveRef.current();
    }, delay);
    return clearAutoSave;
  }, [content, errors, conflictOpen, load.kind, clearAutoSave]);

  // Drafts journal: every 2 s while there are unsaved edits (not reset by typing).
  useEffect(() => {
    if (load.kind !== 'ready' || content === lastSavedRef.current || draftTimer.current !== null) return;
    const tick = () => {
      draftTimer.current = window.setTimeout(() => {
        draftTimer.current = null;
        // Conflict "Reload"/"Keep both" keep the text themselves while the editor is locked.
        if (!editLockedRef.current) journalNow();
        if (aliveRef.current && hasUnsavedEdits()) tick();
      }, DRAFT_INTERVAL_MS);
    };
    tick();
  }, [content, load.kind, hasUnsavedEdits, journalNow]);

  // Hidden or closed: keep the text at once (IndexedDB + keepalive), and save.
  useEffect(() => {
    const flush = () => {
      if (!hasUnsavedEdits() || editLockedRef.current) return;
      const d = currentDraft();
      if (d) phoneJournal.flushNow(d);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flush();
        if (hasUnsavedEdits() && !blockedRef.current) void saveRef.current();
        return;
      }
      void recheck();
    };
    // Back in the app: the note may have changed on disk. No unsaved edits: show the new text.
    // With unsaved edits the next save gets 409 and the conflict sheet.
    const recheck = async () => {
      if (!loadedRef.current || conflictResolveRef.current) return;
      if (unansweredRef.current) return; // the next save sorts that out
      await phoneSaveQueue.enqueue(async () => {
        try {
          const meta = await getNoteMeta(path);
          if (!aliveRef.current) return;
          if (rootIdRef.current && meta.root_id !== rootIdRef.current) return;
          if (meta.read_only !== readOnlyRef.current) setReadOnly(meta.read_only);
          if (hasUnsavedEdits() || meta.hash === baseHashRef.current) return;
          const data = await getNote(path);
          if (aliveRef.current && !hasUnsavedEdits()) showLoaded(data);
        } catch {
          // gone or unreadable: the next save says so
        }
      });
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      // Leaving the screen: unsaved text (only after a deliberate "leave anyway") stays journaled.
      flush();
      if (draftTimer.current !== null) window.clearTimeout(draftTimer.current);
      draftTimer.current = null;
    };
  }, [currentDraft, hasUnsavedEdits, path, setReadOnly, showLoaded]);

  // The app was restarted (token gone) with unsaved text: keep it and stay on the page.
  useEffect(() => {
    let kept = false;
    setRelaunchGuard(() => {
      if (kept) return true;
      if (!hasUnsavedEdits()) return false;
      kept = true;
      const d = currentDraft();
      if (d) void phoneJournal.write(d, { force: true });
      setMessage(m.editRelaunchKept);
      return true;
    });
    return () => setRelaunchGuard(null);
  }, [currentDraft, hasUnsavedEdits, m]);

  /**
   * "Leave anyway": the text stays as kept unsaved text, offered again when the note is opened
   * for editing. `next`: a screen to open instead (a file the shell asked to open).
   */
  const leaveKeepingDraft = useCallback(
    async (next?: Screen) => {
      const unsaved = hasUnsavedEdits();
      // No draft source (e.g. the root id is unknown) but unsaved edits: journal the editor text
      // anyway, so it is never dropped silently.
      const d =
        currentDraft() ??
        (unsaved ? { rootId: rootIdRef.current ?? '', path, text: contentRef.current, baseHash: baseHashRef.current } : null);
      const kept = d !== null && unsaved;
      if (kept && d) await phoneJournal.write(d, { force: true });
      await phoneJournal.idle();
      loadedRef.current = false; // nothing more to save from this screen
      if (kept) notifyRef.current(m.editLeftKeptDraft);
      onLeave(next);
    },
    [currentDraft, hasUnsavedEdits, m, onLeave, path]
  );

  // Leaving (back button, back gesture, a file opened from the shell): only once the text is
  // on disk. `next` (shell open): if the text can't be saved now, it is kept as unsaved text
  // and the file opens anyway, so an "open with" from another app is never lost.
  const leavingRef = useRef(false);
  const nextRef = useRef<Screen | undefined>(undefined);
  const requestLeave = useCallback(
    (next?: Screen): boolean => {
      if (next) nextRef.current = next;
      if (leavingRef.current) return true;
      if (next && conflictResolveRef.current) {
        // The conflict sheet is waiting for an answer: keep the open request until it is given.
        nextRef.current = undefined;
        waitingNextRef.current = next;
        return true;
      }
      leavingRef.current = true;
      void (async () => {
        try {
          clearAutoSave();
          if (!hasUnsavedEdits()) {
            // Nothing typed: no save at all (wait for one still running).
            await phoneSaveQueue.idle();
            if (!hasUnsavedEdits() && !conflictResolveRef.current) {
              if (aliveRef.current) onLeave(nextRef.current);
              return;
            }
          }
          const r = await saveRef.current({ manual: true });
          if (!aliveRef.current) return;
          if (!hasUnsavedEdits() && r !== 'failed') {
            onLeave(nextRef.current);
            return;
          }
          if (nextRef.current) {
            await leaveKeepingDraft(nextRef.current);
            return;
          }
          if (r === 'saved') {
            // Saved, but more was typed meanwhile: that is saved soon; ask for another back.
            setMessage(m.editTypedWhileLeaving);
            return;
          }
          // Stay: the conflict sheet, the "file gone" prompt or a message says why.
          setStuck(true);
          if (r === 'skipped' && !conflictResolveRef.current) setMessage(m.editStayNotice);
        } finally {
          leavingRef.current = false;
          nextRef.current = undefined;
        }
      })();
      return true;
    },
    [clearAutoSave, hasUnsavedEdits, leaveKeepingDraft, m, onLeave]
  );

  requestLeaveRef.current = requestLeave;
  useEffect(() => {
    setLeaveGuard(requestLeave);
    return () => setLeaveGuard(null);
  }, [requestLeave, setLeaveGuard]);

  const saveGoneAsNew = useCallback(async () => {
    setGoneBusy(true);
    setEditLocked(true);
    try {
      const rootId = rootIdRef.current;
      const text = contentRef.current;
      const created = await saveAsNewNote({
        path,
        text,
        lang: getLang(),
        create: (name, body) => createNote(name, body, rootId),
        isTaken: (err) => getErrorStatus(err) === 409,
      });
      if (rootId) await removeDraft(rootId, path, [text]);
      setGone(false);
      loadedRef.current = false;
      notify(m.draftSavedAsNew(created.path));
      onReplacePath(created.path);
    } catch (err) {
      notify(m.draftActionFailed((err as Error).message || m.unknownError));
    } finally {
      setEditLocked(false);
      setGoneBusy(false);
    }
  }, [m, notify, onReplacePath, path, setEditLocked]);

  const runTool = useCallback(
    (fn: (text: string, sel: Sel) => Edit) => {
      const ed = editorRef.current;
      const st = ed?.getEditState();
      if (!ed || !st || readOnlyRef.current || editLockedRef.current) return;
      const next = fn(st.text, st.sel);
      ed.applyEdit(next.text, next.sel);
    },
    []
  );

  const onRestored = useCallback(
    (restoredPath: string, created: boolean) => {
      if (created || restoredPath !== path) return;
      // Checked again right before showing: text typed while the note loads stays (audit L6;
      // that text is on the old base, so its next save opens the conflict sheet).
      const untouched = () => aliveRef.current && !hasUnsavedEdits();
      void loadIfStillIdle({
        idle: untouched,
        fetch: async () => {
          try {
            return await getNote(path);
          } catch (err) {
            notifyRef.current(m.loadNoteFailed((err as Error).message));
            return null;
          }
        },
        show: showLoaded,
      });
    },
    [hasUnsavedEdits, m, path, showLoaded]
  );

  const title = (path.split('/').pop() || path).replace(/\.md$/i, '');
  const statusText =
    status === 'saving' ? m.editSaving : status === 'saved' ? m.editSaved : status === 'unsaved' ? m.editUnsaved : '';

  return (
    <div className="mtl-edit" data-testid="edit-screen">
      <header className="mtl-mobile__bar">
        <button type="button" className="mtl-mobile__btn" aria-label={m.mobileBack} onClick={() => requestLeave()} data-testid="edit-back">
          {m.mobileBack}
        </button>
        <h1 className="mtl-mobile__title">{title}</h1>
        <span className="mtl-edit__status" role="status" data-testid="edit-status" data-status={status}>
          {statusText}
        </span>
      </header>
      {readOnly ? <div className="mtl-mobile__notice">{m.readOnlyNotice}</div> : null}
      {message ? (
        <div className="mtl-mobile__notice" role="alert" data-testid="edit-message">
          <p>{message}</p>
          <div className="mtl-sheet__actions">
            <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" onClick={() => void save({ manual: true })} data-testid="edit-retry">
              {m.mobileRetry}
            </button>
            {stuck ? (
              <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" onClick={() => void leaveKeepingDraft()} data-testid="edit-leave-anyway">
                {m.editLeaveKeepDraft}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="mtl-edit__body">
        {load.kind === 'loading' ? (
          <p className="p-4">{m.mobileLoading}</p>
        ) : load.kind === 'missing' ? (
          <p className="p-4">{m.mobileFileMissing}</p>
        ) : load.kind === 'error' ? (
          <p className="p-4">{m.mobileLoadFailed(load.message)}</p>
        ) : (
          <MarkdownEditor
            key={editorKey}
            ref={editorRef}
            value={content}
            onChange={onChange}
            readOnly={readOnly || editLocked}
            dropSpot={false}
          />
        )}
      </div>
      {load.kind === 'ready' && !readOnly ? (
        <div className="mtl-edit__toolbar" role="toolbar" aria-label={m.editToolbar} data-testid="edit-toolbar">
          <button type="button" className="mtl-mobile__btn" aria-label={m.editToolBold} onPointerDown={(e) => e.preventDefault()} onClick={() => runTool(toggleBold)}>
            <b>B</b>
          </button>
          <button type="button" className="mtl-mobile__btn" aria-label={m.editToolList} onPointerDown={(e) => e.preventDefault()} onClick={() => runTool(toggleList)}>
            •≡
          </button>
          <button type="button" className="mtl-mobile__btn" aria-label={m.editToolHeading} onPointerDown={(e) => e.preventDefault()} onClick={() => runTool(cycleHeading)}>
            H
          </button>
          <span className="flex-1" />
          <button type="button" className="mtl-mobile__btn" aria-label={m.editToolUndo} onPointerDown={(e) => e.preventDefault()} onClick={() => editorRef.current?.undo()}>
            ↶
          </button>
          <button type="button" className="mtl-mobile__btn" aria-label={m.editToolRedo} onPointerDown={(e) => e.preventDefault()} onClick={() => editorRef.current?.redo()}>
            ↷
          </button>
        </div>
      ) : null}
      {conflictOpen ? (
        <div className="mtl-sheet__backdrop" data-testid="conflict-sheet">
          <div className="mtl-sheet" role="alertdialog" aria-label={m.conflictTitle}>
            <p className="mtl-sheet__title">{m.conflictTitle}</p>
            <p className="mtl-sheet__body">{m.editConflictBody(title)}</p>
            <div className="mtl-sheet__actions">
              <button type="button" className="mtl-mobile__btn mtl-mobile__btn--wide" onClick={() => resolveConflict('reload')} data-testid="conflict-reload">
                {m.conflictReload}
              </button>
              <button
                type="button"
                className="mtl-mobile__btn mtl-mobile__btn--wide mtl-mobile__btn--primary"
                onClick={() => resolveConflict('keep')}
                data-testid="conflict-keep-both"
              >
                {m.conflictKeepBoth}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {gone ? (
        <DraftRecoveryModal
          mode="gone"
          noteName={title}
          draftText=""
          diskText={null}
          changed={false}
          more={0}
          busy={goneBusy}
          onRestore={() => {}}
          onSaveAsNew={() => void saveGoneAsNew()}
          onDiscard={() => {}}
          onLater={() => setGone(false)}
        />
      ) : null}
      <RecoveryPrompt onRestored={onRestored} notify={notify} />
    </div>
  );
}
